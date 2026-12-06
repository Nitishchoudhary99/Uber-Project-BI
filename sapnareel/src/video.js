// Story videos in Google Drive. The story is recorded as a video in the browser (public/player.js)
// right after it is made, and sent here in chunks; each goes straight on to a
// Drive "resumable upload" session whose URL stays on the server. Everyone then watches and
// downloads the file from /media/<key> (streamed from Drive, src/media.js).
//
//   POST /api/stories/:id/video/start          { type, size } -> { chunk_size }
//   PUT  /api/stories/:id/video/chunk?start=N  raw bytes      -> { done, next } or { done, video_key }

import { json, httpError, readJson } from "./util.js";
import { driveReady, driveStartUpload, driveUploadChunk, driveRemember, driveDeletePrefix, VIDEO_MAX_BYTES } from "./drive.js";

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
