// Offline support: app shell is cached, media is cached the first time it is
// played, and the API falls back to the last answer when offline.
const SHELL_CACHE = "sapnareel-shell-v11";
const MEDIA_CACHE = "sapnareel-media-v1";
const API_CACHE = "sapnareel-api-v1";
const SHELL = ["/", "/app.js", "/lib.js", "/player.js", "/account.js", "/onetap.js", "/policies.js", "/music.js", "/style.css", "/manifest.webmanifest", "/icons/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  const keep = [SHELL_CACHE, MEDIA_CACHE, API_CACHE];
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (/^\/media\/.+\/video\.(mp4|webm|mov)$/.test(url.pathname)) {
    return; // story videos stream from Google Drive with byte ranges; too big to cache here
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

// Media files never change (unique keys), so cache-first by URL. A full 200 is
// returned even for Range requests, which browsers accept for these small files.
async function mediaCacheFirst(url) {
  const cache = await caches.open(MEDIA_CACHE);
  const hit = await cache.match(url.href);
  if (hit) return hit;
  const res = await fetch(url.href);
  if (res.status === 200) cache.put(url.href, res.clone());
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
