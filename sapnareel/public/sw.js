// Offline support: app shell is cached, media is cached the first time it is
// played, and the API falls back to the last answer when offline.
const SHELL_CACHE = "sapnareel-shell-v40";
const MEDIA_CACHE = "sapnareel-media-v1";
const API_CACHE = "sapnareel-api-v1";
const OFFLINE_CACHE = "kahanitv-offline-v1"; // episodes saved for offline watching (public/offline.js)
const SHELL = ["/", "/app.js", "/lib.js", "/fx3d.js", "/player.js", "/watch.js", "/stream.js", "/vendor/hls.light.min.mjs", "/make.js", "/series.js", "/voice.js", "/voice-worker.js", "/account.js", "/icons.js", "/offline.js", "/downloads.js", "/passkey.js", "/onetap.js", "/policies.js", "/music.js", "/style.css", "/manifest.webmanifest", "/icons/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png"];

// The app moved to kahanitv.docbrisk.com. On the old address this worker clears its caches,
// sends open tabs (and the installed app) to the new address and removes itself.
const NEW_ORIGIN = "https://kahanitv.docbrisk.com";
const MOVED = self.location.hostname === "sapnareel.docbrisk.com";

self.addEventListener("install", (event) => {
  if (MOVED) return self.skipWaiting();
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  if (MOVED) {
    event.waitUntil((async () => {
      await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
      await self.clients.claim();
      for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
        const u = new URL(c.url);
        c.navigate(NEW_ORIGIN + u.pathname + u.search + u.hash).catch(() => {});
      }
      await self.registration.unregister();
    })());
    return;
  }
  const keep = [SHELL_CACHE, MEDIA_CACHE, API_CACHE, OFFLINE_CACHE, "kahanitv-voice-v1"]; // the AI voice files (about 125 MB) are kept
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.includes(k)).map((k) => caches.delete(k))))
      // Streamed pieces that the worker before this one may have kept.
      .then(() => caches.open(MEDIA_CACHE)).then(async (c) => { for (const r of await c.keys()) if (new URL(r.url).pathname.includes("/hls/")) await c.delete(r); })
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (MOVED || req.method !== "GET") return; // old address: let the server redirect
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (/^\/vendor\/(ort|piper)\//.test(url.pathname)) {
    return; // the voice engine's big files: voice-worker.js keeps them in its own cache
  } else if (/^\/media\/.+\/video\.(mp4|webm|mov)$/.test(url.pathname)) {
    // Downloaded episodes play from the offline copy; the rest stream from the server in byte ranges.
    event.respondWith(offlineVideo(req, url));
  } else if (/^\/media\/[^/]+\/hls\//.test(url.pathname)) {
    return; // streamed pieces (stream.js): the browser's own cache keeps them for a while, never this one
  } else if (url.pathname.startsWith("/media/")) {
    event.respondWith(mediaCacheFirst(url));
  } else if (/^\/api\/(auth|billing|admin)\//.test(url.pathname)) {
    return; // account and payment calls always go to the network, never cached
  } else if (url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirst(req, API_CACHE));
  } else {
    event.respondWith(staleWhileRevalidate(req));
  }
});

/** A saved episode, cut to the byte range the player asks for (seeking works offline). */
async function offlineVideo(req, url) {
  const hit = await caches.open(OFFLINE_CACHE).then((c) => c.match(url.pathname)).catch(() => null);
  if (!hit) return fetch(req);
  const blob = await hit.blob();
  const size = blob.size;
  // The film was made again since the download: play the new one, and the saved one only without internet or a pass.
  const now = Number(url.searchParams.get("v"));
  if (now && now !== size) {
    const res = await fetch(req).catch(() => null);
    if (res?.ok) return res;
  }
  const type = hit.headers.get("content-type") || "video/mp4";
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") || "");
  if (!m) return new Response(blob, { headers: { "content-type": type, "content-length": String(size), "accept-ranges": "bytes" } });
  let start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  let end = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: { "content-type": type, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" },
  });
}

// Media files never change (unique keys), so cache-first by URL. A full 200 is
// returned even for Range requests, which browsers accept for these small files.
async function mediaCacheFirst(url) {
  const cache = await caches.open(MEDIA_CACHE);
  const hit = await cache.match(url.href);
  if (hit) return hit;
  const res = await fetch(url.href);
  if (res.status === 200 && !res.redirected) cache.put(url.href, res.clone()); // a redirect is a stand-in (media.js)
  return res;
}

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw err;
  }
}

// Every page is the same app shell ("/"). Browsers refuse a redirected response for a page load
// (/index.html answers with a redirect to /), so such a response is copied before it is used.
const plain = (res) => (res && res.redirected ? new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers }) : res);

async function staleWhileRevalidate(req) {
  const cache = await caches.open(SHELL_CACHE);
  const key = req.mode === "navigate" ? "/" : req;
  const hit = plain(await cache.match(key));
  const update = fetch(req.mode === "navigate" ? "/" : req)
    .then((res) => {
      if (res.ok) cache.put(key, plain(res).clone());
      return plain(res);
    })
    .catch(() => hit);
  return hit || update;
}
