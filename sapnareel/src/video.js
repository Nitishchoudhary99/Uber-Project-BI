// Story videos in Google Drive. The story is recorded as a video in the browser (public/player.js)
// right after it is made, and sent here in chunks; each goes straight on to a
// Drive "resumable upload" session whose URL stays on the server. Everyone then watches and
// downloads the file from /media/<key> (streamed from Drive, src/media.js).
//
//   POST /api/stories/:id/video/start          { type, size } -> { chunk_size }
//   PUT  /api/stories/:id/video/chunk?start=N  raw bytes      -> { done, next } or { done, video_key }

import { json, httpError, readJson, keyRange } from "./util.js";
import { driveReady, driveStartUpload, driveUploadChunk, driveRemember, driveDeletePrefix, driveCheckUpload, driveRoom, VIDEO_MAX_BYTES } from "./drive.js";
import { levelKey } from "./hls.js";

export const CHUNK_SIZE = 8 * 1024 * 1024; // a multiple of 256 KiB, as Drive asks
export const VIDEO_TYPES = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
const SESSION_TTL_MS = 6 * 3600e3;

/**
 * Starts an upload for `uploadId` (the story id) to `keyBase`.<ext>.
 * Returns { key, type, chunk_size }.
 */
export async function beginUpload(env, uploadId, keyBase, rawType, size, maxBytes = VIDEO_MAX_BYTES) {
  if (!(await driveReady(env))) throw httpError(503, "Google Drive is not connected yet (admin → Setup → Connect Google Drive).");
  const type = String(rawType || "").split(";")[0].trim().toLowerCase();
  if (!VIDEO_TYPES[type]) throw httpError(400, "Only MP4, WebM or MOV videos can be saved.");
  if (!Number.isInteger(size) || size < 1) throw httpError(400, "The video is empty.");
  if (size > maxBytes) throw httpError(413, `The video is too big (max ${Math.round(maxBytes / 1048576)} MB).`);
  const key = `${keyBase}.${VIDEO_TYPES[type]}`;
  const sessionUrl = await driveStartUpload(env, key, type, size);
  await env.DB.prepare(
    `INSERT INTO video_uploads (story_id, video_key, session_url, type, size, next, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT (story_id) DO UPDATE SET video_key = excluded.video_key, session_url = excluded.session_url,
       type = excluded.type, size = excluded.size, next = 0, created_at = excluded.created_at`
  ).bind(uploadId, key, sessionUrl, type, size, Date.now()).run();
  return { key, type, chunk_size: CHUNK_SIZE };
}

/** One chunk. Returns { done: false, next } or, after the last one, { done: true, key, type, size }. */
export async function takeChunk(request, env, uploadId, url) {
  const up = await env.DB.prepare("SELECT * FROM video_uploads WHERE story_id = ?").bind(uploadId).first();
  if (!up || up.created_at < Date.now() - SESSION_TTL_MS) throw httpError(409, "This upload has expired. Please start again.");
  const start = Number(url.searchParams.get("start"));
  if (start !== up.next) return { done: false, next: up.next, status: 409 };
  const bytes = new Uint8Array(await request.arrayBuffer());
  const last = start + bytes.byteLength === up.size;
  if (!bytes.byteLength || start + bytes.byteLength > up.size || (!last && bytes.byteLength !== CHUNK_SIZE)) {
    throw httpError(400, "Wrong chunk size.");
  }
  const out = await driveUploadChunk(env, up.session_url, bytes, start, up.size);
  if (!out.done) {
    await env.DB.prepare("UPDATE video_uploads SET next = ? WHERE story_id = ?").bind(out.next, uploadId).run();
    return { done: false, next: out.next };
  }
  await driveRemember(env, up.video_key, out.file.id, up.type, up.size);
  await env.DB.prepare("DELETE FROM video_uploads WHERE story_id = ?").bind(uploadId).run();
  return { done: true, key: up.video_key, type: up.type, size: up.size };
}

// ---------- Story videos ----------

export async function startVideo(request, env, id) {
  const body = await readJson(request);
  const { chunk_size } = await beginUpload(env, id, `${id}/video`, body.type, Number(body.size));
  return json({ chunk_size });
}

export async function videoChunk(request, env, id, url) {
  const out = await takeChunk(request, env, id, url);
  if (!out.done) return json({ done: false, next: out.next }, out.status || 200);
  const before = await env.DB.prepare("SELECT video_key FROM stories WHERE id = ?").bind(id).first();
  if (before?.video_key && before.video_key !== out.key) await driveDeletePrefix(env, before.video_key); // .webm replaced by .mp4
  await env.DB.prepare("UPDATE stories SET video_key = ?, video_type = ?, video_size = ? WHERE id = ?")
    .bind(out.key, out.type, out.size, id).run();
  return json({ done: true, video_key: out.key });
}

// ---------- Videos made in the studio (studio/film.mjs), pulled into Drive by the server ----------
// The studio lists them in the video_imports table (story id -> public URL on GitHub); the admin page calls
// POST /api/admin/drive/import-video { story_id } again and again, and each call moves one 8 MB piece.

const IMPORT_HOSTS = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com"];

// The studio puts each video in the video_parts table, 512 KiB per row (url "d1:"), or gives a GitHub URL.
const PART = 512 * 1024;

async function importBytes(env, storyId, url, from, to) {
  if (url === "d1:") {
    const { results } = await env.DB.prepare(
      "SELECT data FROM video_parts WHERE story_id = ? AND n >= ? AND n <= ? ORDER BY n").bind(storyId, Math.floor(from / PART), Math.floor(to / PART)).all();
    const all = new Uint8Array(results.reduce((a, r) => a + r.data.length, 0));
    let at = 0;
    for (const r of results) { all.set(r.data, at); at += r.data.length; }
    return all.slice(from % PART, from % PART + (to - from + 1));
  }
  if (!IMPORT_HOSTS.includes(new URL(url).hostname)) throw httpError(400, "That video address is not allowed.");
  const part = await fetch(url, { headers: { range: `bytes=${from}-${to}` } });
  if (part.status !== 206) throw httpError(502, `Could not read the video (${part.status}).`);
  return new Uint8Array(await part.arrayBuffer());
}

async function importSize(env, storyId, url) {
  if (url === "d1:") {
    const r = await env.DB.prepare("SELECT SUM(length(data)) AS n FROM video_parts WHERE story_id = ?").bind(storyId).first();
    return r?.n || 0;
  }
  if (!IMPORT_HOSTS.includes(new URL(url).hostname)) throw httpError(400, "That video address is not allowed.");
  const probe = await fetch(url, { headers: { range: "bytes=0-0" } });
  await probe.body?.cancel();
  return Number((probe.headers.get("content-range") || "").split("/")[1]);
}

export async function importVideoStep(env, storyId) {
  const row = await env.DB.prepare("SELECT url FROM video_imports WHERE story_id = ?").bind(String(storyId || "")).first();
  if (!row) throw httpError(404, "Nothing to import for this story.");
  let up = await env.DB.prepare("SELECT * FROM video_uploads WHERE story_id = ?").bind(storyId).first();
  if (!up || up.created_at < Date.now() - SESSION_TTL_MS) {
    const size = await importSize(env, storyId, row.url);
    if (!size) throw httpError(502, "Could not read the video.");
    await beginUpload(env, storyId, `${storyId}/video`, "video/mp4", size);
    up = await env.DB.prepare("SELECT * FROM video_uploads WHERE story_id = ?").bind(storyId).first();
  }
  // D1 hands a BLOB back as an array of numbers (8 bytes each in memory), so pieces from D1 stay at 2 MiB.
  const step = row.url === "d1:" ? 4 * PART : CHUNK_SIZE;
  const end = Math.min(up.size, up.next + step) - 1;
  const bytes = await importBytes(env, storyId, row.url, up.next, end);
  // The parts changed under us (a re-import, a missing part): start a fresh Drive session with the real size.
  const restart = () => env.DB.prepare("DELETE FROM video_uploads WHERE story_id = ?").bind(storyId).run();
  if (bytes.byteLength !== end - up.next + 1 || (row.url === "d1:" && await importSize(env, storyId, row.url) !== up.size)) {
    await restart();
    throw httpError(409, "The video parts changed; the upload starts again on the next step.");
  }
  let out;
  try { out = await driveUploadChunk(env, up.session_url, bytes, up.next, up.size); }
  catch (e) { await restart(); throw e; }
  if (!out.done) {
    await env.DB.prepare("UPDATE video_uploads SET next = ? WHERE story_id = ?").bind(out.next, storyId).run();
    return { done: false, percent: Math.round((out.next / up.size) * 100) };
  }
  await driveRemember(env, up.video_key, out.file.id, up.type, up.size);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM video_uploads WHERE story_id = ?").bind(storyId),
    env.DB.prepare("DELETE FROM video_imports WHERE story_id = ?").bind(storyId),
    env.DB.prepare("DELETE FROM video_parts WHERE story_id = ?").bind(storyId),
    env.DB.prepare("UPDATE stories SET video_key = ?, video_type = ?, video_size = ? WHERE id = ?").bind(up.video_key, up.type, up.size, storyId),
  ]);
  return { done: true, percent: 100 };
}

// ---------- Studio videos straight to Drive ----------
// The studio (app_import.py) asks for a Drive upload session, sends the file to Google itself, then reports
// the new file here. No video byte passes through the Worker (no CPU limit hits) or the database.

/** The Drive name of a film the studio sends: the film itself, or a lighter copy of the film with size light.of. */
function uploadKey(id, light) {
  if (!light) return `${id}/video.mp4`;
  const level = Number(light.level);
  const of = Number(light.of);
  if (![720, 480].includes(level) || !Number.isInteger(of) || of < 1) throw httpError(400, "Wrong lighter copy.");
  return levelKey(id, level, of);
}

/** Lighter copies of a film that was made again are of no use. */
async function dropOldCopies(env, id, size) {
  const { results } = await env.DB.prepare("SELECT key FROM drive_files WHERE key >= ? AND key < ? AND key LIKE ?").bind(...keyRange(`${id}/v`), `${id}/v%-%.mp4`).all();
  for (const { key } of results) if (!key.endsWith(`-${size}.mp4`)) await driveDeletePrefix(env, key);
}

/** Every film with its size and the lighter copies it has, and how full Google Drive is. */
export async function films(env) {
  const [{ results: rows }, { results: copies }, drive] = await Promise.all([
    env.DB.prepare("SELECT id, title, series_id, episode, video_size AS size FROM stories WHERE video_key = id || '/video.mp4' AND video_size > 0 ORDER BY episode").all(),
    env.DB.prepare("SELECT key, size FROM drive_files WHERE key LIKE '%/v720-%' OR key LIKE '%/v480-%'").all(),
    driveRoom(env),
  ]);
  const have = new Map(copies.map((c) => [c.key, c.size]));
  return { drive, films: rows.map((r) => ({ ...r, light: Object.fromEntries([720, 480].filter((l) => have.has(levelKey(r.id, l, r.size))).map((l) => [l, have.get(levelKey(r.id, l, r.size))])) })) };
}

export async function directUploadStart(env, storyId, size, light) {
  const story = await env.DB.prepare("SELECT id FROM stories WHERE id = ?").bind(String(storyId || "")).first();
  if (!story) throw httpError(404, "No such story.");
  if (!Number.isInteger(size) || size < 1 || size > VIDEO_MAX_BYTES) throw httpError(400, "Wrong video size.");
  if (!(await driveReady(env))) throw httpError(503, "Google Drive is not connected yet.");
  return { session_url: await driveStartUpload(env, uploadKey(story.id, light), "video/mp4", size) };
}

export async function directUploadDone(env, storyId, fileId, size, light) {
  const story = await env.DB.prepare("SELECT id, video_key FROM stories WHERE id = ?").bind(String(storyId || "")).first();
  if (!story) throw httpError(404, "No such story.");
  const info = await driveCheckUpload(env, String(fileId || ""), size);
  if (!info) throw httpError(400, "That Drive file does not match.");
  const key = uploadKey(story.id, light);
  if (light) {
    await driveRemember(env, key, info.id, "video/mp4", size);
    return { done: true, key };
  }
  if (story.video_key && story.video_key !== key) await driveDeletePrefix(env, story.video_key);
  await driveRemember(env, key, info.id, "video/mp4", size);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM video_uploads WHERE story_id = ?").bind(story.id),
    env.DB.prepare("DELETE FROM video_imports WHERE story_id = ?").bind(story.id),
    env.DB.prepare("DELETE FROM video_parts WHERE story_id = ?").bind(story.id),
    env.DB.prepare("UPDATE stories SET video_key = ?, video_type = ?, video_size = ? WHERE id = ?").bind(key, "video/mp4", size, story.id),
  ]);
  await dropOldCopies(env, story.id, size).catch(() => null); // the new film's own copies came before it
  return { done: true, video_key: key };
}
