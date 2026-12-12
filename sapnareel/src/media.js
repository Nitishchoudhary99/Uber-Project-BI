// Story pictures and narration audio. New files go to the first of:
//   1. R2, when the MEDIA bucket is bound;
//   2. Google Drive, when an admin connected it (src/drive.js);
//   3. the D1 table `media` (D1's free 5 GB; one file may be up to ~2 MB, a picture is ~100-300 KB).
// Reading finds a file wherever it was saved, so switching later only affects new stories.
// Story videos (src/video.js) live only in Drive and are streamed from there.
// Files from Drive and D1 are kept in Cloudflare's edge cache (on a custom domain), so each is
// read from storage about once per region.

import { httpError } from "./util.js";
import { driveReady, drivePut, driveGet, driveDeletePrefix, driveStream } from "./drive.js";

const encoder = new TextEncoder();

/** Saves one file. `data` is bytes or a string. */
export async function putMedia(env, key, data, type) {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  if (env.MEDIA) {
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
    return;
  }
  if (await driveReady(env)) {
    try {
      await drivePut(env, key, bytes, type);
      return;
    } catch (err) {
      console.error("Drive upload failed, saving in D1 instead:", err.message);
    }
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
  // Also clear Drive and D1, wherever the story's files were saved.
  await driveDeletePrefix(env, prefix);
  await env.DB.prepare("DELETE FROM media WHERE substr(key, 1, ?) = ?").bind(prefix.length, prefix).run();
}

/** GET /media/<key>, with byte ranges (audio seeking). */
export async function serveMedia(request, env, key, ctx) {
  if (!key || key.includes("..")) throw httpError(400, "Bad key");
  if (env.MEDIA) {
    const res = await serveFromR2(request, env, key);
    if (res) return res;
  }
  // Story videos are big: streamed from Drive as asked (byte ranges passed through), not buffered.
  if (/\/video\.(mp4|webm|mov)$/.test(key)) {
    const fast = new URL(request.url).searchParams.has("download") ? null : await videoFromEdge(request, env, key, ctx).catch(() => null);
    if (fast) return fast;
    const res = await driveStream(env, key, request.headers.get("range"));
    if (!res) throw httpError(404, "Video not found");
    if (new URL(request.url).searchParams.has("download")) {
      res.headers.set("content-disposition", `attachment; filename="kahanitv-${key.split("/")[0]}.${key.split(".").pop()}"`);
    }
    return res;
  }
  // Edge cache, keyed by the plain URL (no Range), holds full 200 responses.
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(new URL(request.url).toString(), { method: "GET" });
  let full = cache ? await cache.match(cacheKey) : null;
  if (!full) {
    full = await driveGet(env, key).catch((err) => {
      console.error("Drive read failed:", err.message);
      return null;
    });
    if (!full) {
      const row = await env.DB.prepare("SELECT type, data FROM media WHERE key = ?").bind(key).first();
      // A small poster picture (<name>-s.webp) that was never made: send the full picture instead.
      // Not cached anywhere, so the small one is used as soon as it exists.
      if (!row && /-s\.webp$/.test(key)) {
        const full = new URL(request.url);
        full.pathname = full.pathname.replace(/-s\.webp$/, ".webp");
        return new Response(null, { status: 302, headers: { location: full.pathname, "cache-control": "no-store" } });
      }
      if (!row) throw httpError(404, "Media not found");
      full = new Response(new Uint8Array(row.data), { // D1 returns a BLOB as an array of numbers
        headers: { "content-type": row.type, "cache-control": "public, max-age=31536000, immutable" },
      });
    }
    if (cache) {
      const copy = full.clone();
      const put = cache.put(cacheKey, copy).catch(() => null);
      if (ctx?.waitUntil) ctx.waitUntil(put);
    }
  }
  const range = request.headers.get("range");
  const headers = new Headers({
    "content-type": full.headers.get("content-type") || "application/octet-stream",
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=31536000, immutable",
  });
  if (!range) return new Response(full.body, { status: 200, headers });
  const bytes = new Uint8Array(await full.arrayBuffer());
  const r = parseRange(range, bytes.length);
  if (r === "invalid") {
    headers.set("content-range", `bytes */${bytes.length}`);
    return new Response(null, { status: 416, headers });
  }
  if (!r) return new Response(bytes, { status: 200, headers });
  headers.set("content-range", `bytes ${r.start}-${r.end}/${bytes.length}`);
  return new Response(bytes.slice(r.start, r.end + 1), { status: 206, headers });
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

// Videos in fixed 1 MiB blocks, kept in Cloudflare's edge cache: Drive is read once per block, and every
// later play or seek near that spot starts at edge speed. Each answer holds at most one block (a shorter 206 is
// normal for players; they ask again for the rest).
const BLOCK = 1 << 20;
async function videoFromEdge(request, env, key, ctx) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache) return null;
  const row = await env.DB.prepare("SELECT type, size FROM drive_files WHERE key = ?").bind(key).first();
  if (!row?.size) return null;
  const size = row.size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") || "bytes=0-");
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  if (start >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  const n = Math.floor(start / BLOCK);
  const bStart = n * BLOCK;
  const bEnd = Math.min(size, bStart + BLOCK) - 1;
  let end = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), bEnd) : bEnd;
  const blockKey = new Request(`https://edge.kahanitv/vblock/${encodeURIComponent(key)}/${size}/${n}`);
  let block = await cache.match(blockKey);
  let bytes;
  if (block) bytes = new Uint8Array(await block.arrayBuffer());
  else {
    const res = await driveStream(env, key, `bytes=${bStart}-${bEnd}`);
    if (!res || res.status !== 206) return null;
    bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== bEnd - bStart + 1) return null;
    const put = cache.put(blockKey, new Response(bytes, { headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=2592000" } })).catch(() => null);
    if (ctx?.waitUntil) ctx.waitUntil(put);
  }
  // Read ahead: the next two blocks go into the cache in the background, so playing on and seeking stay smooth.
  if (ctx?.waitUntil) {
    for (const k of [n + 1, n + 2]) {
      const s0 = k * BLOCK;
      if (s0 >= size) break;
      const kKey = new Request(`https://edge.kahanitv/vblock/${encodeURIComponent(key)}/${size}/${k}`);
      ctx.waitUntil((async () => {
        if (await cache.match(kKey)) return;
        const r = await driveStream(env, key, `bytes=${s0}-${Math.min(size, s0 + BLOCK) - 1}`);
        if (r?.status === 206) await cache.put(kKey, new Response(await r.arrayBuffer(), { headers: { "cache-control": "public, max-age=2592000" } }));
      })().catch(() => null));
    }
  }
  return new Response(bytes.subarray(start - bStart, end - bStart + 1), {
    status: 206,
    headers: {
      "content-type": row.type || "video/mp4",
      "accept-ranges": "bytes",
      "content-range": `bytes ${start}-${end}/${size}`,
      "content-length": String(end - start + 1),
      "cache-control": "public, max-age=86400",
    },
  });
}
