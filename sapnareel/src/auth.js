// Accounts: Google, email OTP (login.js), phone + OTP (Firebase, phone.js) or email + password, with a signed session cookie.
// Same approach as SmartTrader: PBKDF2 password hashes, an HMAC-signed
// stateless session, D1 rate limits, and password reset mails through Resend.
//
//   POST /api/auth/phone   { id_token, name? }  Firebase ID token after the OTP (a new number is signed up at once)
//   POST /api/auth/profile { name }             change your name
//   POST /api/auth/phone/test-token { phone, code }  test mode only (OTP 123456)
//   GET  /api/auth/google, POST /api/auth/otp/send|verify   Google login and email OTP: see login.js
//   POST /api/auth/signup  { name, email, password }
//   POST /api/auth/login   { email, password }
//   POST /api/auth/logout
//   GET  /api/auth/me
//   POST /api/auth/forgot  { email }            (needs RESEND_API_KEY + MAIL_FROM)
//   POST /api/auth/reset   { token, password }

import { json, httpError, isMock, randomHex, hmacHex, sha256Hex, sameText, clientIp, rateLimit, readJson, toHex } from "./util.js";
import { verifyFirebaseToken, mockIdToken, cleanPhone, firebaseConfig, MOCK_OTP } from "./phone.js";

const COOKIE = "sr_session";
const SESSION_DAYS = 30;
const RESET_MINUTES = 60;
// PBKDF2 cost. The free Workers plan allows ~10 ms of CPU per request, and
// 100k iterations take ~17 ms, so the default is lower. On the paid plan set
// PBKDF2_ITERATIONS=100000; older hashes are upgraded at the next login.
const DEFAULT_ITERATIONS = 30000;
const MAX_ITERATIONS = 100000; // Workers' PBKDF2 limit

const enc = new TextEncoder();
const iterationsFor = (env) => Math.min(MAX_ITERATIONS, Math.max(10000, Number(env.PBKDF2_ITERATIONS) || DEFAULT_ITERATIONS));

// ---------- Passwords ----------

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(String(password)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations }, key, 256);
  return toHex(bits);
}

async function hashPassword(env, password) {
  const iterations = iterationsFor(env);
  const salt = randomHex(16);
  return `pbkdf2$${iterations}$${salt}$${await pbkdf2(password, salt, iterations)}`;
}

async function checkPassword(stored, password) {
  const [scheme, iter, salt, hash] = String(stored || "").split("$");
  if (scheme !== "pbkdf2" || !salt || !hash) return false;
  return sameText(await pbkdf2(password, salt, Number(iter)), hash);
}

function passwordProblem(pw) {
  if (typeof pw !== "string" || pw.length < 8) return "Password must be at least 8 characters.";
  if (pw.length > 200) return "Password is too long.";
  return null;
}

export function cleanEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, "Enter a valid email address.");
  return email;
}

// ---------- Sessions ----------

export function sessionSecret(env) {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (isMock(env)) return "local-mock-only-secret";
  throw httpError(500, "SESSION_SECRET is not set. Run: npx wrangler secret put SESSION_SECRET");
}

const b64url = (s) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlDecode = (s) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));

async function issueSession(env, user) {
  const body = b64url(JSON.stringify({ u: user.id, v: user.pw_changed_at, e: Date.now() + SESSION_DAYS * 864e5 }));
  return `${body}.${await hmacHex(sessionSecret(env), body)}`;
}

const secureFlag = (request) => (new URL(request.url).protocol === "https:" ? "; Secure" : "");
const sessionCookie = (token, request) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secureFlag(request)}`;
/** Set-Cookie value that logs `user` in. */
export const loginCookie = async (env, request, user) => sessionCookie(await issueSession(env, user), request);
const clearCookie = (request) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag(request)}`;

/** The logged-in user row, or null. A password change ends older sessions. */
export async function currentUser(env, request) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m || !m[1].includes(".")) return null;
  const [body, sig] = m[1].split(".");
  if (!sameText(sig, await hmacHex(sessionSecret(env), body))) return null;
  let p;
  try {
    p = JSON.parse(b64urlDecode(body));
  } catch {
    return null;
  }
  if (!p || p.e < Date.now()) return null;
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(p.u).first();
  return user && user.pw_changed_at === p.v ? user : null;
}

const listOf = (v) => String(v || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);

/** Admins: ADMIN_EMAILS (emails) or ADMIN_PHONES (mobile numbers, last 10 digits compared). */
export const isAdmin = (env, user) =>
  !!user &&
  ((!!user.email && listOf(env.ADMIN_EMAILS).includes(user.email)) ||
    (!!user.phone && listOf(env.ADMIN_PHONES).some((p) => last10(p).length === 10 && last10(p) === last10(user.phone))));

export const hasAccess = (env, user) => !!user && (isAdmin(env, user) || user.access_until > Date.now());

export async function requireUser(env, request) {
  const user = await currentUser(env, request);
  if (!user) throw httpError(401, "Please log in first.", "login");
  return user;
}

/** Logged in and with an active pass (or an admin). */
export async function requireAccess(env, request) {
  const user = await requireUser(env, request);
  if (!hasAccess(env, user)) throw httpError(402, "Your pass is not active. Choose a plan to continue.", "plan");
  return user;
}

export function userOut(env, user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email || null,
    phone: user.phone || null,
    access_until: user.access_until || 0,
    trial_used: !!user.trial_used,
    is_admin: isAdmin(env, user),
    has_access: hasAccess(env, user),
  };
}

// ---------- Routes ----------

export async function routeAuth(request, env, path) {
  const { method } = request;
  if (method === "GET" && path === "/api/auth/me") {
    return json({ user: userOut(env, await currentUser(env, request)) });
  }
  if (method !== "POST") throw httpError(404, "Not found");

  if (path.startsWith("/api/auth/passkey/") || path.startsWith("/api/auth/recovery")) {
    const { routePasskey } = await import("./passkey.js");
    return routePasskey(request, env, path, {
      requireUser,
      login: async (user, extra, status) =>
        json({ user: userOut(env, user), ...extra }, status, { "set-cookie": sessionCookie(await issueSession(env, user), request) }),
    });
  }
  if (path === "/api/auth/phone") return phoneLogin(request, env);
  if (path === "/api/auth/phone/test-token") return phoneTestToken(request, env);
  if (path === "/api/auth/signup") return signup(request, env);
  if (path === "/api/auth/login") return login(request, env);
  if (path === "/api/auth/profile") return profile(request, env);
  if (path === "/api/auth/logout") return json({ ok: true }, 200, { "set-cookie": clearCookie(request) });
  if (path === "/api/auth/forgot") return forgot(request, env);
  if (path === "/api/auth/reset") return reset(request, env);
  throw httpError(404, "Not found");
}

// Phone + OTP: the page proves the number with a Firebase ID token.
async function phoneLogin(request, env) {
  const body = await readJson(request);
  await rateLimit(env, `phone:${clientIp(request)}`, 30, 900);
  const { phone } = await verifyFirebaseToken(env, body.id_token);
  let user = await env.DB.prepare("SELECT * FROM users WHERE phone = ?").bind(phone).first();
  if (!user) {
    // No extra step: a new number gets a simple name, changeable on the account page.
    const name = String(body.name || "").trim().slice(0, 80) || `User ${phone.slice(-4)}`;
    const now = Date.now();
    user = await env.DB.prepare(
      "INSERT INTO users (phone, name, pw_hash, pw_changed_at, created_at) VALUES (?, ?, '', ?, ?) ON CONFLICT (phone) DO NOTHING RETURNING *"
    ).bind(phone, name, now, now).first();
    // Two tabs at once: the other one made the account.
    user = user || (await env.DB.prepare("SELECT * FROM users WHERE phone = ?").bind(phone).first());
    return json({ user: userOut(env, user), created: true }, 201, { "set-cookie": sessionCookie(await issueSession(env, user), request) });
  }
  return json({ user: userOut(env, user) }, 200, { "set-cookie": sessionCookie(await issueSession(env, user), request) });
}

async function phoneTestToken(request, env) {
  if (!firebaseConfig(env)?.mock) throw httpError(404, "Not found");
  const body = await readJson(request);
  const phone = cleanPhone(body.phone);
  if (String(body.code || "").trim() !== MOCK_OTP) throw httpError(400, `Wrong OTP. In test mode the OTP is ${MOCK_OTP}.`);
  return json({ id_token: await mockIdToken(env, phone) });
}

async function profile(request, env) {
  const user = await requireUser(env, request);
  const body = await readJson(request);
  const name = String(body.name || "").trim().slice(0, 80);
  if (!name) throw httpError(400, "Please enter your name.");
  const updated = await env.DB.prepare("UPDATE users SET name = ? WHERE id = ? RETURNING *").bind(name, user.id).first();
  return json({ user: userOut(env, updated) });
}

async function signup(request, env) {
  const body = await readJson(request);
  await rateLimit(env, `signup:${clientIp(request)}`, 10, 3600);
  const email = cleanEmail(body.email);
  const name = String(body.name || "").trim().slice(0, 80) || email.split("@")[0];
  const problem = passwordProblem(body.password);
  if (problem) throw httpError(400, problem);

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) throw httpError(409, "An account with this email already exists. Please log in.");

  const now = Date.now();
  const user = await env.DB.prepare(
    "INSERT INTO users (email, name, pw_hash, pw_changed_at, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *"
  ).bind(email, name, await hashPassword(env, body.password), now, now).first();
  return json({ user: userOut(env, user) }, 201, { "set-cookie": sessionCookie(await issueSession(env, user), request) });
}

async function login(request, env) {
  const body = await readJson(request);
  const email = cleanEmail(body.email);
  const ip = clientIp(request);
  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  const ok = user ? await checkPassword(user.pw_hash, body.password) : (await pbkdf2("x", "no-such-user", iterationsFor(env)), false);
  if (!ok) {
    // Only failed attempts are counted.
    await rateLimit(env, `login-ip:${ip}`, 30, 900);
    await rateLimit(env, `login-email:${email}`, 10, 900);
    throw httpError(401, "Wrong email or password.");
  }
  // Upgrade an older, weaker hash now that we know the password.
  const iter = Number(String(user.pw_hash).split("$")[1]);
  if (iter < iterationsFor(env)) {
    await env.DB.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").bind(await hashPassword(env, body.password), user.id).run();
  }
  return json({ user: userOut(env, user) }, 200, { "set-cookie": sessionCookie(await issueSession(env, user), request) });
}

async function forgot(request, env) {
  const body = await readJson(request);
  const email = cleanEmail(body.email);
  await rateLimit(env, `forgot:${clientIp(request)}`, 5, 3600);
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    throw httpError(503, "Password reset by email is not set up yet. Please contact support.");
  }
  const user = await env.DB.prepare("SELECT id, name FROM users WHERE email = ?").bind(email).first();
  // Same answer whether or not the account exists, so emails cannot be probed.
  if (user) {
    await rateLimit(env, `forgot-email:${email}`, 3, 3600);
    const token = randomHex(24);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?").bind(user.id, Date.now()),
      env.DB.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .bind(await sha256Hex(token), user.id, Date.now() + RESET_MINUTES * 60e3),
    ]);
    const link = `${new URL(request.url).origin}/#/reset/${token}`;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: email,
        subject: "Reset your KahaniTV password",
        html: `<p>Hi ${escapeHtml(user.name)},</p>
<p>Click the link below to set a new password. It works once, for ${RESET_MINUTES} minutes.</p>
<p><a href="${link}">${link}</a></p>
<p style="color:#666;font-size:13px">If you did not ask for this, ignore this email.</p>`,
      }),
    });
    if (!res.ok) throw httpError(502, "Could not send the email right now. Please try again later.");
  }
  return json({ ok: true });
}

async function reset(request, env) {
  const body = await readJson(request);
  const problem = passwordProblem(body.password);
  if (problem) throw httpError(400, problem);
  const tokenHash = await sha256Hex(String(body.token || ""));
  // Delete first: the link works exactly once, even for two clicks at the same time.
  const row = await env.DB.prepare("DELETE FROM password_resets WHERE token_hash = ? RETURNING user_id, expires_at")
    .bind(tokenHash).first();
  if (!row || row.expires_at < Date.now()) throw httpError(400, "This reset link has expired. Please ask for a new one.");
  const now = Date.now();
  const user = await env.DB.prepare("UPDATE users SET pw_hash = ?, pw_changed_at = ? WHERE id = ? RETURNING *")
    .bind(await hashPassword(env, body.password), now, row.user_id).first();
  return json({ user: userOut(env, user) }, 200, { "set-cookie": sessionCookie(await issueSession(env, user), request) });
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
