// Small helpers shared by the API modules.

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export const isMock = (env) => env.MOCK_AI === "1" || env.MOCK_AI === "true";

export const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

const enc = new TextEncoder();

export function toHex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(bytes = 16) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(String(text))));
}

export async function hmacBase64(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(String(text))));
  return btoa(String.fromCharCode(...sig));
}

export async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(String(text))));
}

/** Constant-time string comparison. */
export function sameText(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "local";
}

/** Fixed-window rate limit stored in D1. Throws 429 when `max` is exceeded within `windowSec`. */
export async function rateLimit(env, key, max, windowSec) {
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN reset_at < ? THEN 1 ELSE n + 1 END,
       reset_at = CASE WHEN reset_at < ? THEN excluded.reset_at ELSE reset_at END
     RETURNING n, reset_at`
  ).bind(key, now + windowSec, now, now).first();
  if (row && row.n > max) {
    const mins = Math.max(1, Math.ceil((row.reset_at - now) / 60));
    throw httpError(429, `Too many attempts. Please try again in ${mins} minute${mins > 1 ? "s" : ""}.`);
  }
  // Old rows are cleaned up now and then.
  if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM rate_limits WHERE reset_at < ?").bind(now).run();
}

export async function readJson(request) {
  const type = request.headers.get("content-type") || "";
  // Only JSON bodies are accepted, so a plain HTML form on another site cannot post here.
  if (!type.includes("application/json")) throw httpError(415, "Send JSON");
  return request.json().catch(() => {
    throw httpError(400, "Bad JSON");
  });
}

/** The first and last key that can start with `prefix`, for "key >= ? AND key < ?". The database finds those rows by the key's
 *  index; substr(key, ...) or LIKE reads the whole table each time, and D1 counts every row read. */
export function keyRange(prefix) {
  return [prefix, `${prefix}\u{10ffff}`];
}
