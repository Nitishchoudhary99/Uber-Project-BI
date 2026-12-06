// Two free ways to log in without a password:
//
// 1. "Continue with Google" (OpenID Connect), with the same Google OAuth client as Drive / the ERP
//    (GDRIVE_CLIENT_ID + GDRIVE_CLIENT_SECRET, or GOOGLE_*). Add this redirect URI to that client:
//      https://<your-app>/api/auth/google/callback
//      GET /api/auth/google?signup=1   -> Google -> /api/auth/google/callback -> #/signed-in/<ok|new>
//
//    Google One Tap: the page shows Google's "Continue as …" prompt (accounts.google.com/gsi/client) and
//    sends its ID token here; we check its signature against Google's public keys.
//      POST /api/auth/google/one-tap { credential }   (needs https://<your-app> under Authorized JavaScript origins)
//
// 2. Email OTP: a 6-digit code by email through Resend (RESEND_API_KEY + MAIL_FROM, free tier).
//      POST /api/auth/otp/send   { email }
//      POST /api/auth/otp/verify { email, code, name? }  (a new email is signed up at once)
//    Test mode (MOCK_AI=1) without Resend: no email is sent and the code is 123456.
//
// Both log in to the account with that email, or make one.

import { json, httpError, isMock, randomHex, hmacHex, sameText, clientIp, rateLimit, readJson } from "./util.js";
import { cleanEmail, sessionSecret, loginCookie, userOut, escapeHtml } from "./auth.js";

const STATE_COOKIE = "sr_gstate";
const STATE_TTL_MS = 10 * 60e3;
const OTP_TTL_MS = 10 * 60e3;
const OTP_RESEND_MS = 30e3;
const OTP_MAX_TRIES = 5;
const MOCK_CODE = "123456";

const googleId = (env) => env.GDRIVE_CLIENT_ID || env.GOOGLE_CLIENT_ID;
const googleSecret = (env) => env.GDRIVE_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET;

export const googleLoginReady = (env) => !!(googleId(env) && googleSecret(env) && (env.SESSION_SECRET || isMock(env)));
export const emailOtpReady = (env) => !!(env.RESEND_API_KEY && env.MAIL_FROM) || isMock(env);

// Google endpoints; in test mode GOOGLE_TEST_BASE can point them at a fake server.
function google(env) {
  const base = isMock(env) && env.GOOGLE_TEST_BASE ? env.GOOGLE_TEST_BASE : null;
  return {
    auth: base ? `${base}/auth` : "https://accounts.google.com/o/oauth2/v2/auth",
    token: base ? `${base}/token` : "https://oauth2.googleapis.com/token",
    certs: base ? `${base}/certs` : "https://www.googleapis.com/oauth2/v3/certs",
  };
}

export async function routeLogin(request, env, path) {
  const m = request.method;
  if (m === "GET" && path === "/api/auth/google") return googleStart(request, env);
  if (m === "GET" && path === "/api/auth/google/callback") return googleCallback(request, env);
  if (m === "POST" && path === "/api/auth/google/one-tap") return googleOneTap(request, env);
  if (m === "POST" && path === "/api/auth/otp/send") return otpSend(request, env);
  if (m === "POST" && path === "/api/auth/otp/verify") return otpVerify(request, env);
  throw httpError(404, "Not found");
}

// ---------- Users ----------

/** The account with this email, or a new one called `name`. */
async function userForEmail(env, email, name) {
  const found = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (found) return { user: found, created: false };
  const now = Date.now();
  const made = await env.DB.prepare(
    "INSERT INTO users (email, name, pw_hash, pw_changed_at, created_at) VALUES (?, ?, '', ?, ?) ON CONFLICT (email) DO NOTHING RETURNING *"
  ).bind(email, String(name || nameFromEmail(email)).trim().slice(0, 80), now, now).first();
  // Two logins at the same moment: the other one made the account.
  return made ? { user: made, created: true } : { user: await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first(), created: false };
}

/** "ravi.kumar99@x.com" -> "Ravi Kumar": a starting name, changeable on the account page. */
function nameFromEmail(email) {
  const words = email.split("@")[0].replace(/[0-9]+/g, " ").split(/[._\-+\s]+/).filter(Boolean).slice(0, 2);
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Friend";
}

// ---------- Google ----------

const redirectUri = (request) => `${new URL(request.url).origin}/api/auth/google/callback`;
const secure = (request) => (new URL(request.url).protocol === "https:" ? "; Secure" : "");

async function googleStart(request, env) {
  if (!googleLoginReady(env)) throw httpError(503, "Google login is not set up yet.");
  await rateLimit(env, `google:${clientIp(request)}`, 30, 900);
  // The state is signed and also tied to this browser by a short cookie, so nobody can log
  // someone else in to their own account by sending them a link.
  const nonce = randomHex(16);
  const payload = `${Date.now() + STATE_TTL_MS}.${nonce}`;
  const state = `${payload}.${await hmacHex(sessionSecret(env), `google-state:${payload}`)}`;
  const q = new URLSearchParams({
    client_id: googleId(env),
    redirect_uri: redirectUri(request),
    response_type: "code",
    scope: "openid email profile",
    prompt: "select_account",
    state,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: `${google(env).auth}?${q}`,
      "set-cookie": `${STATE_COOKIE}=${nonce}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${secure(request)}`,
    },
  });
}

async function googleCallback(request, env) {
  const url = new URL(request.url);
  const clearState = `${STATE_COOKIE}=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0${secure(request)}`;
  const go = (hash, cookies = []) => {
    const headers = new Headers({ location: `${url.origin}/${hash}` });
    for (const c of [clearState, ...cookies]) headers.append("set-cookie", c);
    return new Response(null, { status: 302, headers });
  };
  const fail = (msg) => go(`#/login/${encodeURIComponent(msg)}`);

  const err = url.searchParams.get("error");
  if (err) return fail(err === "access_denied" ? "Google login was cancelled." : `Google said: ${err}`);
  if (!googleLoginReady(env)) return fail("Google login is not set up yet.");

  const [exp, nonce, sig] = String(url.searchParams.get("state") || "").split(".");
  const cookieNonce = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${STATE_COOKIE}=([0-9a-f]+)`))?.[1];
  if (
    !sig || !nonce || !cookieNonce || !sameText(nonce, cookieNonce) ||
    !sameText(await hmacHex(sessionSecret(env), `google-state:${exp}.${nonce}`), sig) ||
    Number(exp) < Date.now()
  ) {
    return fail("The Google login took too long. Please try again.");
  }

  let tok;
  try {
    const res = await fetch(google(env).token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: googleId(env),
        client_secret: googleSecret(env),
        grant_type: "authorization_code",
        code: String(url.searchParams.get("code") || ""),
        redirect_uri: redirectUri(request),
      }),
    });
    tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.id_token) {
      console.error("Google token error:", res.status, tok.error, tok.error_description);
      return fail("Google login failed. Please try again.");
    }
  } catch {
    return fail("Could not reach Google. Please try again.");
  }

  // The ID token came straight from Google's token endpoint over HTTPS, so its claims can be
  // read without checking the signature (OpenID Connect Core 3.1.3.7); the fields are still checked.
  let claims;
  try {
    const part = tok.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part + "===".slice((part.length + 3) % 4)), (c) => c.charCodeAt(0))));
  } catch {
    return fail("Google login failed. Please try again.");
  }
  const issOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  if (!issOk || claims.aud !== googleId(env) || !(claims.exp * 1000 > Date.now())) return fail("Google login failed. Please try again.");
  if (!claims.email || !(claims.email_verified === true || claims.email_verified === "true")) {
    return fail("Your Google account has no verified email. Please use another way to log in.");
  }

  const { user, created } = await userForEmail(env, cleanEmail(claims.email), claims.name);
  return go(`#/signed-in/${created ? "new" : "ok"}`, [await loginCookie(env, request, user)]);
}

// ---------- Google One Tap ----------

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
let googleKeys = { until: 0, keys: null };

async function googleCerts(env) {
  if (googleKeys.keys && googleKeys.until > Date.now()) return googleKeys.keys;
  const res = await fetch(google(env).certs).catch(() => null);
  if (!res || !res.ok) throw httpError(502, "Could not reach Google. Please try again.");
  const keys = Object.fromEntries(((await res.json()).keys || []).map((k) => [k.kid, k]));
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1]) || 3600;
  googleKeys = { until: Date.now() + maxAge * 1000, keys };
  return keys;
}

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

/** Checks a Google ID token (signature, audience, issuer, expiry); returns its claims. */
async function verifyGoogleIdToken(env, token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw httpError(400, "Google login failed. Please try again.");
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
  } catch {
    throw httpError(400, "Google login failed. Please try again.");
  }
  if (header.alg !== "RS256") throw httpError(401, "Google login failed.");
  let jwk = (await googleCerts(env))[header.kid];
  if (!jwk) {
    googleKeys = { until: 0, keys: null }; // Google may have just rotated its keys
    jwk = (await googleCerts(env))[header.kid];
  }
  if (!jwk) throw httpError(401, "Google login failed. Please try again.");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, RS256, false, ["verify"]);
  const ok = await crypto.subtle.verify(RS256, key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw httpError(401, "Google login failed.");
  const now = Date.now() / 1000;
  const issOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  if (!issOk || claims.aud !== googleId(env) || !(claims.exp > now) || (claims.nbf && claims.nbf > now + 300)) {
    throw httpError(401, "Google login failed or expired. Please try again.");
  }
  return claims;
}

async function googleOneTap(request, env) {
  if (!googleLoginReady(env)) throw httpError(503, "Google login is not set up yet.");
  await rateLimit(env, `google:${clientIp(request)}`, 30, 900);
  const body = await readJson(request);
  const claims = await verifyGoogleIdToken(env, body.credential);
  if (!claims.email || !(claims.email_verified === true || claims.email_verified === "true")) {
    throw httpError(400, "Your Google account has no verified email. Please use another way to log in.");
  }
  const { user, created } = await userForEmail(env, cleanEmail(claims.email), claims.name);
  return json({ user: userOut(env, user), created }, created ? 201 : 200, { "set-cookie": await loginCookie(env, request, user) });
}

// ---------- Email OTP ----------

const codeHash = (env, email, code) => hmacHex(sessionSecret(env), `email-otp:${email}:${code}`);

function newCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1e6;
  return String(n).padStart(6, "0");
}

async function otpSend(request, env) {
  if (!emailOtpReady(env)) throw httpError(503, "Email login is not set up yet.");
  const body = await readJson(request);
  const email = cleanEmail(body.email);
  await rateLimit(env, `otp-ip:${clientIp(request)}`, 15, 3600);

  const old = await env.DB.prepare("SELECT sent_at FROM email_otps WHERE email = ?").bind(email).first();
  if (old && Date.now() - old.sent_at < OTP_RESEND_MS) {
    throw httpError(429, "Please wait 30 seconds before asking for a new code.");
  }
  await rateLimit(env, `otp-email:${email}`, 5, 3600);

  const mock = isMock(env) && !(env.RESEND_API_KEY && env.MAIL_FROM);
  const code = mock ? MOCK_CODE : newCode();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO email_otps (email, code_hash, expires_at, tries, sent_at) VALUES (?, ?, ?, 0, ?)
     ON CONFLICT (email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, tries = 0, sent_at = excluded.sent_at`
  ).bind(email, await codeHash(env, email, code), now + OTP_TTL_MS, now).run();

  if (!mock) {
    let res;
    try {
      res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: env.MAIL_FROM,
          to: email,
          subject: `${code} is your Kahaanivaala login code`,
          text: `Your Kahaanivaala login code is ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email.`,
          html: `<p>Your Kahaanivaala login code is</p>
<p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:8px 0">${escapeHtml(code)}</p>
<p style="color:#666;font-size:13px">It works for 10 minutes. If you did not ask for it, ignore this email.</p>`,
        }),
      });
    } catch {
      res = null;
    }
    if (!res || !res.ok) {
      if (res) console.error("Resend error:", res.status, (await res.text().catch(() => "")).slice(0, 300));
      await env.DB.prepare("DELETE FROM email_otps WHERE email = ?").bind(email).run();
      throw httpError(502, "Could not send the email right now. Please try again in a minute.");
    }
  }
  return json({ ok: true, ...(mock ? { test_code: MOCK_CODE } : {}) });
}

async function otpVerify(request, env) {
  const body = await readJson(request);
  const email = cleanEmail(body.email);
  const code = String(body.code || "").replace(/\D/g, "");
  if (code.length !== 6) throw httpError(400, "Enter the 6-digit code.");
  await rateLimit(env, `otp-verify:${clientIp(request)}`, 40, 900);

  const row = await env.DB.prepare("SELECT * FROM email_otps WHERE email = ?").bind(email).first();
  if (!row || row.expires_at < Date.now()) throw httpError(400, "This code has expired. Tap “Resend code”.");
  if (row.tries >= OTP_MAX_TRIES) {
    await env.DB.prepare("DELETE FROM email_otps WHERE email = ?").bind(email).run();
    throw httpError(429, "Too many wrong tries. Please ask for a new code.");
  }
  if (!sameText(await codeHash(env, email, code), row.code_hash)) {
    await env.DB.prepare("UPDATE email_otps SET tries = tries + 1 WHERE email = ?").bind(email).run();
    throw httpError(400, "That code is not right. Check the email and try again.");
  }

  const name = String(body.name || "").trim();

  // Used once: delete it, and only the request that deleted it goes on.
  const used = await env.DB.prepare("DELETE FROM email_otps WHERE email = ? AND code_hash = ? RETURNING email").bind(email, row.code_hash).first();
  if (!used) throw httpError(400, "This code was already used. Please ask for a new one.");
  const { user, created } = await userForEmail(env, email, name);
  return json({ user: userOut(env, user), created }, created ? 201 : 200, { "set-cookie": await loginCookie(env, request, user) });
}
