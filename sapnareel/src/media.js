// Story pictures and narration audio.
//
// Stored in R2 when the MEDIA bucket is bound (best for many stories), otherwise in the D1
// table `media` (no R2 needed: D1's free 5 GB is plenty to start; one file may be up to ~2 MB,
// a Flux picture is about 100-300 KB). Switching to R2 later only affects new stories.

import { httpError } from "./util.js";

const encoder = new TextEncoder();

/** Saves one file. `data` is bytes or a string. */
export async function putMedia(env, key, data, type) {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  if (env.MEDIA) {
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
    return;
  }
  await env.DB.prepare(
    `INSERT INTO media (key, type, data, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET type = excluded.type, data = excluded.data, created_at = excluded.created_at`
  ).bind(key, type, bytes, Date.now()).run();
}

/** Deletes every file whose key starts with `prefix` (e.g. "<story id>/"). */
export async function deleteMediaPrefix(env, prefix) {
  if (env.MEDIA) {
    let cursor;
    do {
      const page = await env.MEDIA.list({ prefix, cursor });
      if (page.objects.length) await env.MEDIA.delete(page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  // Also clear D1, in case the story was made before R2 was bound.
  await env.DB.prepare("DELETE FROM media WHERE substr(key, 1, ?) = ?").bind(prefix.length, prefix).run();
}

/** GET /media/<key>, with byte ranges (audio seeking). */
export async function serveMedia(request, env, key) {
  if (!key || key.includes("..")) throw httpError(400, "Bad key");
  if (env.MEDIA) {
    const res = await serveFromR2(request, env, key);
    if (res) return res;
  }
  const row = await env.DB.prepare("SELECT type, data FROM media WHERE key = ?").bind(key).first();
  if (!row) throw httpError(404, "Media not found");
  const bytes = new Uint8Array(row.data); // D1 returns a BLOB as an array of numbers
  const headers = new Headers({
    "content-type": row.type,
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=31536000, immutable",
  });
  const range = parseRange(request.headers.get("range"), bytes.length);
  if (range === "invalid") {
    headers.set("content-range", `bytes */${bytes.length}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    headers.set("content-range", `bytes ${range.start}-${range.end}/${bytes.length}`);
    return new Response(bytes.slice(range.start, range.end + 1), { status: 206, headers });
  }
  return new Response(bytes, { status: 200, headers });
}

async function serveFromR2(request, env, key) {
  const obj = await env.MEDIA.get(key, { range: request.headers });
  if (!obj) return null;
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  let status = 200;
  if (request.headers.has("range") && obj.range) {
    const r = obj.range;
    const start = r.suffix != null ? obj.size - r.suffix : (r.offset ?? 0);
    const length = r.suffix != null ? r.suffix : (r.length ?? obj.size - start);
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    status = 206;
  }
  return new Response(obj.body, { status, headers });
}

/** "bytes=a-b" / "bytes=a-" / "bytes=-n" -> { start, end }, null (no/ignored range) or "invalid". */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start;
  let end;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}
