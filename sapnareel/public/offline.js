// Downloads: episodes saved inside the app to watch offline (like OTT apps), never as a file.
// The video goes into the browser's Cache Storage; sw.js plays it from there, with seeking.
// A small list in localStorage remembers what was saved. Saved episodes are kept for 30 days.
import { mediaUrl, videoUrl } from "/lib.js";

export const OFFLINE_CACHE = "kahanitv-offline-v1";
const LIST_KEY = "kahanitv-downloads";
const KEEP_MS = 30 * 864e5;
const CHUNK = 4 * 1024 * 1024;

export const supported = () => "caches" in window && "serviceWorker" in navigator;

export function downloads() {
  try {
    return JSON.parse(localStorage.getItem(LIST_KEY)) || [];
  } catch {
    return [];
  }
}
const saveList = (list) => localStorage.setItem(LIST_KEY, JSON.stringify(list));
export const isDownloaded = (id) => downloads().some((d) => d.id === id);

const active = new Map(); // story id -> { progress, listeners, abort }

/** Saves one episode's video (and its cover and details) for offline watching. */
export async function download(story, onProgress = () => {}) {
  if (isDownloaded(story.id)) return onProgress(1);
  if (active.has(story.id)) {
    active.get(story.id).listeners.add(onProgress);
    return active.get(story.id).done;
  }
  const job = { listeners: new Set([onProgress]), abort: new AbortController() };
  active.set(story.id, job);
  const tell = (p) => job.listeners.forEach((f) => f(p));
  job.done = (async () => {
    navigator.storage?.persist?.().catch(() => {});
    const url = mediaUrl(story.video_key); // its name in the offline cache (public/sw.js looks it up without the ?v=)
    // The server sends the video in parts (byte ranges); they are joined here into one file.
    const parts = [];
    let pos = 0;
    let total = story.video_size || 0;
    tell(0);
    while (!total || pos < total) {
      const res = await fetch(videoUrl(story), { headers: { range: `bytes=${pos}-${pos + CHUNK - 1}` }, credentials: "same-origin", signal: job.abort.signal });
      if (res.status !== 206 && res.status !== 200) throw new Error(res.status === 401 || res.status === 402 ? "This episode needs Premium." : "Download failed. Check the internet and try again.");
      const buf = await res.arrayBuffer();
      if (res.status === 200) { parts.length = 0; parts.push(buf); total = buf.byteLength; break; }
      const m = /\/(\d+)$/.exec(res.headers.get("content-range") || "");
      if (m) total = Number(m[1]);
      if (!buf.byteLength) throw new Error("Download failed. Try again.");
      parts.push(buf);
      pos += buf.byteLength;
      tell(total ? Math.min(0.99, pos / total) : 0);
    }
    const blob = new Blob(parts, { type: story.video_type || "video/mp4" });
    const cache = await caches.open(OFFLINE_CACHE);
    await cache.put(url, new Response(blob, { headers: { "content-type": blob.type, "content-length": String(blob.size) } }));
    // The cover and the episode's details, so the player opens without internet.
    await Promise.all([
      story.cover_key ? fetch(mediaUrl(story.cover_key)).catch(() => null) : null,
      fetch(`/api/stories/${story.id}`, { credentials: "same-origin" }).catch(() => null),
    ]);
    saveList([{
      id: story.id, series_id: story.series_id, series_title: story.series_title, title: story.title,
      episode: story.episode, cover_key: story.cover_key, video_key: story.video_key, size: blob.size, saved_at: Date.now(),
    }, ...downloads().filter((d) => d.id !== story.id)]);
    tell(1);
  })().finally(() => active.delete(story.id));
  return job.done;
}

export const downloading = (id) => active.has(id);
export function cancelDownload(id) {
  active.get(id)?.abort.abort();
}

export async function removeDownload(id) {
  const d = downloads().find((x) => x.id === id);
  if (d) await (await caches.open(OFFLINE_CACHE)).delete(mediaUrl(d.video_key));
  saveList(downloads().filter((x) => x.id !== id));
}

/** Old downloads (30 days) are removed when the app opens. */
export async function cleanDownloads() {
  if (!supported()) return;
  const old = downloads().filter((d) => Date.now() - d.saved_at > KEEP_MS);
  for (const d of old) await removeDownload(d.id);
}

export const fmtSize = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
