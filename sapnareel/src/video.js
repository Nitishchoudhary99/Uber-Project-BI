// Story videos in Google Drive. The story's owner (or an admin) records the story in the browser
// (public/player.js) and uploads the file here in chunks; it goes straight on to Drive.
// Everyone then watches and downloads that file (/media/<id>/video.<ext>, streamed from Drive).
//
//   POST /api/stories/:id/video/start          { type, size } -> { chunk_size }
//   PUT  /api/stories/:id/video/chunk?start=N  raw bytes      -> { done, next } or { done, video_key }

import { json, httpError, readJson } from "./util.js";
import { driveReady, driveStartUpload, driveUploadChunk, driveRemember, driveDeletePrefix, VIDEO_MAX_BYTES } from "./drive.js";

export const CHUNK_SIZE = 8 * 1024 * 1024; // a multiple of 256 KiB, as Drive asks
const TYPES = { "video/mp4": "mp4", "video/webm": "webm" };
const SESSION_TTL_MS = 6 * 3600e3;

export async function startVideo(request, env, id) {
  if (!(await driveReady(env))) throw httpError(503, "Google Drive is not connected yet (admin → Connect Google Drive).");
  const body = await readJson(request);
  const type = String(body.type || "").split(";")[0];
  const size = Number(body.size);
  if (!TYPES[type]) throw httpError(400, "Only MP4 or WebM videos can be saved.");
  if (!Number.isInteger(size) || size < 1) throw httpError(400, "The video is empty.");
  if (size > VIDEO_MAX_BYTES) throw httpError(413, "The video is too big to save.");
  const key = `${id}/video.${TYPES[type]}`;
  const sessionUrl = await driveStartUpload(env, key, type, size);
  await env.DB.prepare(
    `INSERT INTO video_uploads (story_id, video_key, session_url, type, size, next, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT (story_id) DO UPDATE SET video_key = excluded.video_key, session_url = excluded.session_url,
       type = excluded.type, size = excluded.size, next = 0, created_at = excluded.created_at`
  ).bind(id, key, sessionUrl, type, size, Date.now()).run();
  return json({ chunk_size: CHUNK_SIZE });
}

export async function videoChunk(request, env, id, url) {
  const up = await env.DB.prepare("SELECT * FROM video_uploads WHERE story_id = ?").bind(id).first();
  if (!up || up.created_at < Date.now() - SESSION_TTL_MS) throw httpError(409, "This upload has expired. Please start again.");
  const start = Number(url.searchParams.get("start"));
  if (start !== up.next) return json({ done: false, next: up.next }, 409);
  const bytes = new Uint8Array(await request.arrayBuffer());
  const last = start + bytes.byteLength === up.size;
  if (!bytes.byteLength || start + bytes.byteLength > up.size || (!last && bytes.byteLength !== CHUNK_SIZE)) {
    throw httpError(400, "Wrong chunk size.");
  }
  const out = await driveUploadChunk(env, up.session_url, bytes, start, up.size);
  if (!out.done) {
    await env.DB.prepare("UPDATE video_uploads SET next = ? WHERE story_id = ?").bind(out.next, id).run();
    return json({ done: false, next: out.next });
  }
  await driveRemember(env, up.video_key, out.file.id, up.type, up.size);
  const before = await env.DB.prepare("SELECT video_key FROM stories WHERE id = ?").bind(id).first();
  if (before?.video_key && before.video_key !== up.video_key) await driveDeletePrefix(env, before.video_key); // .webm replaced by .mp4
  await env.DB.batch([
    env.DB.prepare("UPDATE stories SET video_key = ?, video_type = ?, video_size = ? WHERE id = ?").bind(up.video_key, up.type, up.size, id),
    env.DB.prepare("DELETE FROM video_uploads WHERE story_id = ?").bind(id),
  ]);
  return json({ done: true, video_key: up.video_key });
}
