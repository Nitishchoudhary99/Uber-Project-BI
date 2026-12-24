// Shared helpers and app state.

export const state = {
  me: null, // logged-in user, see userOut() in src/auth.js
  autopay: null, // the user's autopay (Cashfree / Razorpay subscription), see subOut() in src/autopay.js
  config: { mock: false, payments: "off" },
};

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const mediaUrl = (key) => `/media/${key.split("/").map(encodeURIComponent).join("/")}`;
/** A small copy of a cover for posters and lists (about 25 KB instead of 120 KB); the server falls back to the full one. */
export const thumbUrl = (key) => mediaUrl(/\.webp$/.test(key) ? key.replace(/\.webp$/, "-s.webp") : key);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Shown while a page loads: the logo turning. */
export const LOADING = `<div class="loading" role="status" aria-label="Loading"><img src="/icons/icon.svg" alt="" width="52" height="52"></div>`;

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
