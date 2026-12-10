// Login with the phone's own screen lock (fingerprint, face or PIN), via passkeys (WebAuthn).
// No Gmail, no SMS, no password: a new user gives a name and mobile number, the phone saves a passkey,
// and the user gets a one-time recovery code for a lost or new phone.
//
//   POST /api/auth/passkey/register/start  { name, phone }        -> { id, options }
//   POST /api/auth/passkey/register/finish { id, credential }     -> { user, recovery_code } + cookie
//   POST /api/auth/passkey/login/start     {}                     -> { id, options }
//   POST /api/auth/passkey/login/finish    { id, credential }     -> { user } + cookie
//   POST /api/auth/passkey/add/start|finish (logged in)           -> a passkey for this phone, after a recovery login
//   POST /api/auth/recovery                { phone, code }        -> { user, recovery_code (new) } + cookie
//
// The phone number is the account name, not checked by SMS; a number already in use can only be
// entered with its passkey or its recovery code.

import { json, httpError, isMock, clientIp, rateLimit, readJson, randomHex, sha256Hex, sameText } from "./util.js";

const CHALLENGE_TTL_MS = 5 * 60e3;

let ready;
function tables(env) {
  ready ||= env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS passkeys (
      cred_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, jwk TEXT NOT NULL, alg INTEGER NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys (user_id)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS passkey_challenges (
      id TEXT PRIMARY KEY, challenge TEXT NOT NULL, data TEXT NOT NULL, expires INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS recovery_codes (
      user_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`),
  ]).catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

// ---------- small helpers ----------

const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromB64u(s) {
  const t = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "===".slice((t.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
// The site's own address. Local test mode (wrangler dev rewrites request.url to the live domain) uses the page's Origin.
let testMode = false;
const site = (request) => new URL((testMode && request.headers.get("origin")) || request.url);
const rpId = (request) => site(request).hostname;
const origin = (request) => site(request).origin;

/** Indian mobile numbers: 10 digits starting 6–9, kept as +91XXXXXXXXXX (same form as the SMS login). */
export function cleanMobile(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) throw httpError(400, "Enter a valid 10-digit mobile number.");
  return `+91${d}`;
}

/** A recovery code people can write down: 3 groups of 4, no look-alike letters. */
function newRecoveryCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const s = [...bytes].map((b) => abc[b % abc.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
const codeHash = (env, userId, code) => sha256Hex(`${env.SESSION_SECRET || ""}:${userId}:${String(code).toUpperCase().replace(/[^A-Z0-9]/g, "")}`);

async function saveRecovery(env, userId) {
  const code = newRecoveryCode();
  await env.DB.prepare(
    "INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET code_hash = excluded.code_hash, created_at = excluded.created_at"
  ).bind(userId, await codeHash(env, userId, code), Date.now()).run();
  return code;
}

async function newChallenge(env, data) {
  const id = randomHex(16);
  const challenge = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM passkey_challenges WHERE expires < ?").bind(Date.now()),
    env.DB.prepare("INSERT INTO passkey_challenges (id, challenge, data, expires) VALUES (?, ?, ?, ?)")
      .bind(id, challenge, JSON.stringify(data), Date.now() + CHALLENGE_TTL_MS),
  ]);
  return { id, challenge };
}

async function takeChallenge(env, id) {
  const row = await env.DB.prepare("DELETE FROM passkey_challenges WHERE id = ? RETURNING *").bind(String(id || "")).first();
  if (!row || row.expires < Date.now()) throw httpError(400, "This took too long. Please try again.");
  return { challenge: row.challenge, data: JSON.parse(row.data) };
}

function checkClientData(request, clientDataJSON, type, challenge) {
  const cd = JSON.parse(new TextDecoder().decode(clientDataJSON));
  if (cd.type !== type) throw httpError(400, "Wrong passkey response.");
  if (cd.challenge !== challenge) throw httpError(400, "This passkey answer is for another request. Please try again.");
  if (cd.origin !== origin(request)) throw httpError(400, "This passkey belongs to another website.");
}

async function checkAuthData(request, auth) {
  const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId(request))));
  if (!sameBytes(auth.slice(0, 32), rpHash)) throw httpError(400, "This passkey belongs to another website.");
  const flags = auth[32];
  if (!(flags & 0x01) || !(flags & 0x04)) throw httpError(400, "Please unlock with your fingerprint, face or phone PIN.");
  return { flags, counter: new DataView(auth.buffer, auth.byteOffset + 33, 4).getUint32(0) };
}
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---------- CBOR (only what passkeys use) ----------

function cbor(bytes) {
  let pos = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = (info) => {
    if (info < 24) return info;
    if (info === 24) return bytes[pos++];
    if (info === 25) { const v = view.getUint16(pos); pos += 2; return v; }
    if (info === 26) { const v = view.getUint32(pos); pos += 4; return v; }
    throw new Error("CBOR length too big");
  };
  const item = () => {
    const head = bytes[pos++];
    const major = head >> 5;
    const n = len(head & 31);
    if (major === 0) return n;
    if (major === 1) return -1 - n;
    if (major === 2) { const v = bytes.slice(pos, pos + n); pos += n; return v; }
    if (major === 3) { const v = new TextDecoder().decode(bytes.slice(pos, pos + n)); pos += n; return v; }
    if (major === 4) return Array.from({ length: n }, item);
    if (major === 5) { const m = new Map(); for (let i = 0; i < n; i++) m.set(item(), item()); return m; }
    if (major === 7) return [false, true, null][n - 20];
    throw new Error("Unsupported CBOR");
  };
  const value = item();
  return { value, end: pos };
}

/** COSE public key -> { jwk, alg } for WebCrypto. ES256 (-7) and RS256 (-257). */
function coseToJwk(cose) {
  const alg = cose.get(3);
  if (alg === -7) return { alg, jwk: { kty: "EC", crv: "P-256", x: b64u(cose.get(-2)), y: b64u(cose.get(-3)), ext: true } };
  if (alg === -257) return { alg, jwk: { kty: "RSA", n: b64u(cose.get(-1)), e: b64u(cose.get(-2)), ext: true } };
  throw httpError(400, "This phone's passkey type is not supported.");
}

/** An ES256 signature arrives DER-encoded; WebCrypto wants r||s, 32 bytes each. */
function derToRaw(der) {
  let p = 2;
  const part = () => {
    p++; // 0x02
    const n = der[p++];
    let v = der.slice(p, p + n);
    p += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = part();
  const s = part();
  const raw = new Uint8Array(64);
  raw.set(r);
  raw.set(s, 32);
  return raw;
}

async function verifySignature(alg, jwk, signed, signature) {
  if (alg === -7) {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(signature), signed);
  }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed);
}

// ---------- register ----------

function creationOptions(request, challenge, userId, phone, name, exclude = []) {
  return {
    challenge,
    rp: { id: rpId(request), name: "KahaniTV" },
    user: { id: b64u(new TextEncoder().encode(String(userId))), name: phone, displayName: name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    excludeCredentials: exclude.map((id) => ({ type: "public-key", id })),
    attestation: "none",
    timeout: 120000,
  };
}

/** Reads a new passkey out of the phone's answer: { credId, jwk, alg, counter }. */
async function readNewPasskey(request, credential, challenge) {
  const r = credential?.response || {};
  checkClientData(request, fromB64u(r.clientDataJSON), "webauthn.create", challenge);
  const att = cbor(fromB64u(r.attestationObject)).value;
  const auth = att.get("authData");
  const { flags, counter } = await checkAuthData(request, auth);
  if (!(flags & 0x40)) throw httpError(400, "The phone did not make a passkey. Please try again.");
  const idLen = (auth[53] << 8) | auth[54];
  const credId = b64u(auth.slice(55, 55 + idLen));
  if (credId !== credential.id) throw httpError(400, "Wrong passkey response.");
  const { value: cose } = cbor(auth.slice(55 + idLen));
  return { credId, counter, ...coseToJwk(cose) };
}

async function savePasskey(env, userId, pk) {
  await env.DB.prepare("INSERT INTO passkeys (cred_id, user_id, jwk, alg, counter, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(pk.credId, userId, JSON.stringify(pk.jwk), pk.alg, pk.counter, Date.now()).run();
}

// ---------- routes ----------

/** `login(user, extra, status)` makes the session cookie and answer (from auth.js). */
export async function routePasskey(request, env, path, { login, requireUser }) {
  await tables(env);
  testMode = isMock(env);
  const body = await readJson(request).catch(() => ({}));

  if (path === "/api/auth/passkey/register/start") {
    await rateLimit(env, `pk-reg:${clientIp(request)}`, 20, 3600);
    const name = String(body.name || "").trim().slice(0, 80);
    if (!name) throw httpError(400, "Please enter your name.");
    const phone = cleanMobile(body.phone);
    if (await env.DB.prepare("SELECT 1 FROM users WHERE phone = ?").bind(phone).first()) {
      throw httpError(409, "This number already has an account. Tap “Log in with phone lock”, or use your recovery code.");
    }
    const handle = randomHex(16);
    const { id, challenge } = await newChallenge(env, { kind: "register", name, phone, handle });
    return json({ id, options: creationOptions(request, challenge, handle, phone, name) });
  }

  if (path === "/api/auth/passkey/register/finish") {
    const { challenge, data } = await takeChallenge(env, body.id);
    if (data.kind !== "register") throw httpError(400, "Please try again.");
    const pk = await readNewPasskey(request, body.credential, challenge);
    const now = Date.now();
    const user = await env.DB.prepare(
      "INSERT INTO users (phone, name, pw_hash, pw_changed_at, created_at) VALUES (?, ?, '', ?, ?) ON CONFLICT (phone) DO NOTHING RETURNING *"
    ).bind(data.phone, data.name, now, now).first();
    if (!user) throw httpError(409, "This number already has an account. Log in with phone lock or your recovery code.");
    await savePasskey(env, user.id, pk);
    const code = await saveRecovery(env, user.id);
    return login(user, { created: true, recovery_code: code }, 201);
  }

  if (path === "/api/auth/passkey/login/start") {
    await rateLimit(env, `pk-login:${clientIp(request)}`, 60, 900);
    const { id, challenge } = await newChallenge(env, { kind: "login" });
    return json({ id, options: { challenge, rpId: rpId(request), userVerification: "required", allowCredentials: [], timeout: 120000 } });
  }

  if (path === "/api/auth/passkey/login/finish") {
    const { challenge, data } = await takeChallenge(env, body.id);
    if (data.kind !== "login") throw httpError(400, "Please try again.");
    const cred = body.credential || {};
    const r = cred.response || {};
    const row = await env.DB.prepare("SELECT * FROM passkeys WHERE cred_id = ?").bind(String(cred.id || "")).first();
    if (!row) throw httpError(404, "This phone lock is not linked to any account. Sign up, or use your recovery code.");
    const clientData = fromB64u(r.clientDataJSON);
    checkClientData(request, clientData, "webauthn.get", challenge);
    const auth = fromB64u(r.authenticatorData);
    const { counter } = await checkAuthData(request, auth);
    const signed = new Uint8Array(auth.length + 32);
    signed.set(auth);
    signed.set(new Uint8Array(await crypto.subtle.digest("SHA-256", clientData)), auth.length);
    if (!(await verifySignature(row.alg, JSON.parse(row.jwk), signed, fromB64u(r.signature)))) {
      throw httpError(401, "The phone lock check failed. Please try again.");
    }
    if (counter && row.counter && counter <= row.counter) throw httpError(401, "This passkey looks copied. Use your recovery code.");
    await env.DB.prepare("UPDATE passkeys SET counter = ? WHERE cred_id = ?").bind(counter, row.cred_id).run();
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(row.user_id).first();
    if (!user) throw httpError(404, "This account was deleted.");
    return login(user, {}, 200);
  }

  if (path === "/api/auth/passkey/add/start") {
    const user = await requireUser(env, request);
    const { results } = await env.DB.prepare("SELECT cred_id FROM passkeys WHERE user_id = ?").bind(user.id).all();
    const handle = randomHex(16);
    const { id, challenge } = await newChallenge(env, { kind: "add", user_id: user.id });
    return json({ id, options: creationOptions(request, challenge, handle, user.phone || user.email || `user-${user.id}`, user.name, results.map((x) => x.cred_id)) });
  }

  if (path === "/api/auth/passkey/add/finish") {
    const user = await requireUser(env, request);
    const { challenge, data } = await takeChallenge(env, body.id);
    if (data.kind !== "add" || data.user_id !== user.id) throw httpError(400, "Please try again.");
    await savePasskey(env, user.id, await readNewPasskey(request, body.credential, challenge));
    return json({ ok: true });
  }

  if (path === "/api/auth/recovery") {
    await rateLimit(env, `recovery:${clientIp(request)}`, 10, 3600);
    const phone = cleanMobile(body.phone);
    await rateLimit(env, `recovery-phone:${phone}`, 5, 3600);
    const user = await env.DB.prepare("SELECT * FROM users WHERE phone = ?").bind(phone).first();
    const row = user && (await env.DB.prepare("SELECT code_hash FROM recovery_codes WHERE user_id = ?").bind(user.id).first());
    if (!row || !sameText(row.code_hash, await codeHash(env, user.id, body.code))) {
      throw httpError(401, "That number and recovery code do not match.");
    }
    // A recovery code works once; the user gets a new one now.
    const code = await saveRecovery(env, user.id);
    return login(user, { recovery_code: code, add_passkey: true }, 200);
  }

  if (path === "/api/auth/recovery/new") {
    const user = await requireUser(env, request);
    return json({ recovery_code: await saveRecovery(env, user.id) });
  }

  throw httpError(404, "Not found");
}
