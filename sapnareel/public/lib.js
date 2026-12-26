// Shared helpers and app state.

export const state = {
  me: null, // logged-in user, see userOut() in src/auth.js
  autopay: null, // the user's autopay (Cashfree / Razorpay subscription), see subOut() in src/autopay.js
  config: { mock: false, payments: "off" },
  list: null, // the story list, once this visit has fetched it
};

// Who was here last time and the app's settings, so the next visit draws at once instead of waiting for the
// server. Only what the screens need (first name and pass, no phone or email); the server still decides everything.
const BOOT_KEY = "kahanitv-boot";
export function keepBoot() {
  const m = state.me;
  const me = m && { id: m.id, name: String(m.name || "").split(" ")[0], has_access: m.has_access, is_admin: m.is_admin, trial_used: m.trial_used, access_until: m.access_until };
  try { localStorage.setItem(BOOT_KEY, JSON.stringify({ config: state.config, me })); } catch { /* storage full: fine */ }
}
export function lastBoot() {
  try { return JSON.parse(localStorage.getItem(BOOT_KEY)); } catch { return null; }
}

/** Asks for a GET answer ahead of time; the next api() call for it (within 30 s) uses that answer. */
export function early(path) {
  const all = (window.__early ||= {});
  if (all[path]) return;
  const p = all[path] = fetch(path, { credentials: "same-origin" }).catch(() => null);
  setTimeout(() => { if (all[path] === p) delete all[path]; }, 30e3);
}

/** Readies the start of a video at the server (2 bytes on the phone), so Play does not wait for Google Drive. */
const warmed = new Set();
export function warmVideo(story) {
  if (!story?.video_key || warmed.has(videoUrl(story)) || navigator.connection?.saveData) return;
  warmed.add(videoUrl(story));
  fetch(videoUrl(story), { headers: { range: "bytes=0-1" }, credentials: "same-origin" }).then((r) => r.arrayBuffer()).catch(() => {});
}

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const mediaUrl = (key) => `/media/${key.split("/").map(encodeURIComponent).join("/")}`;
/** An episode's video. A film that is made again keeps its key, so its size is in the address: the browser then never plays the old copy it still holds. */
export const videoUrl = (s) => mediaUrl(s.video_key) + (s.video_size ? `?v=${s.video_size}` : "");
/** A small copy of a cover for posters and lists (about 25 KB instead of 120 KB); the server falls back to the full one. */
export const thumbUrl = (key) => mediaUrl(/\.webp$/.test(key) ? key.replace(/\.webp$/, "-s.webp") : key);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Shown while a page loads: the logo turning. */
export const LOADING = `<div class="loading" role="status" aria-label="Loading"><img src="/icons/icon.svg" alt="" width="52" height="52"></div>`;

/** Marks `box` "busy" (a spinner shows) whenever the video keeps the viewer waiting for more than a moment. */
export function waitSign(v, box) {
  let t = 0;
  const on = () => { clearTimeout(t); t = setTimeout(() => box.classList.add("busy"), 300); };
  const off = () => { clearTimeout(t); box.classList.remove("busy"); };
  for (const e of ["loadstart", "waiting"]) v.addEventListener(e, on);
  for (const e of ["canplay", "playing", "pause", "error", "emptied"]) v.addEventListener(e, off);
}

export const app = () => document.getElementById("app");

/** The page's current player / feed; the router calls destroy() on it before showing another page. */
export const view = { active: null };

/** Sends the visitor to log in / buy a pass first. Returns true when they may continue. */
export function needsAccess() {
  if (!state.me) {
    goAfter("#/login");
    return false;
  }
  if (!state.me.has_access) {
    goAfter("#/plans");
    return false;
  }
  return true;
}

/**
 * Calls the API. When the server says "log in first" or "no active pass", the
 * user is sent to the login or plans page and comes back here afterwards.
 */
export async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  // index.html already asked for a few GET calls while the code loaded: use that answer, once.
  const early = method === "GET" && window.__early?.[path];
  if (early) delete window.__early[path];
  const res = (early && await early) || await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  // A long call (making a story) always answers 200 and sends a failure as { error, status }.
  const failed = !res.ok || (data && typeof data.error === "string" && Number.isInteger(data.status));
  if (failed) {
    const status = res.ok ? data.status : res.status;
    const err = new Error(data.error || `Request failed (${status})`);
    err.status = status;
    err.code = data.code;
    if (data.code === "login") {
      state.me = null;
      goAfter("#/login");
      err.redirected = true;
    } else if (data.code === "plan") {
      goAfter("#/plans");
      err.redirected = true;
    }
    throw err;
  }
  return data;
}

/** Go to `hash` and remember where to return to afterwards. */
export function goAfter(hash) {
  if (!location.hash.startsWith("#/login") && !location.hash.startsWith("#/plans") && !location.hash.startsWith("#/signup")) {
    sessionStorage.setItem("sapnareel-next", location.hash || "#/");
  }
  location.hash = hash;
}

export function returnToNext() {
  const next = sessionStorage.getItem("sapnareel-next") || "#/";
  sessionStorage.removeItem("sapnareel-next");
  location.hash = next;
}

export const rupees = (n) => `₹${Number(n).toLocaleString("en-IN")}`;

export function formatDate(ms) {
  return new Date(ms).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "2 days 4 hours" style time left until `ms`. */
export function timeLeft(ms) {
  const diff = ms - Date.now();
  if (diff <= 0) return "ended";
  const days = Math.floor(diff / 864e5);
  const hours = Math.floor((diff % 864e5) / 36e5);
  if (days > 0) return `${days} day${days > 1 ? "s" : ""}${hours ? ` ${hours} hr` : ""}`;
  const mins = Math.max(1, Math.floor((diff % 36e5) / 6e4));
  return hours ? `${hours} hr ${mins} min` : `${mins} min`;
}

/**
 * Swaps a scene's AI picture (0.5–1.5 MB) for a 720px WebP copy (~60–90 KB) made on this device, so the app loads fast.
 * Returns the new key, or the old one when it is already light or the browser can't make WebP.
 */
export async function lightImage(storyId, idx, key) {
  if (!key || key.endsWith(".webp") || key.endsWith(".svg")) return key;
  try {
    const img = new Image();
    img.src = mediaUrl(key);
    await img.decode();
    const scale = Math.min(1, 720 / img.naturalWidth);
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/webp", 0.74));
    if (!blob || blob.type !== "image/webp") return key;
    const res = await fetch(`/api/stories/${storyId}/scenes/${idx}/image`, {
      method: "PUT", headers: { "content-type": "image/webp" }, body: blob, credentials: "same-origin",
    });
    if (!res.ok) return key;
    return (await res.json()).image_key || key;
  } catch {
    return key;
  }
}
