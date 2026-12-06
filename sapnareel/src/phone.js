// Phone + OTP login through Firebase Authentication.
//
// The page sends the OTP with Firebase's web SDK (Google sends the SMS, no DLT setup needed) and
// gets a Firebase ID token once the code is right. The token is a JWT signed by Google; this file
// checks it against Google's public keys and returns the verified phone number. Our own session
// cookie is then set as for an email login (see auth.js).
//
// Settings (public values from Firebase console -> Project settings -> Your apps -> Web app):
//   FIREBASE_API_KEY, FIREBASE_PROJECT_ID, optional FIREBASE_AUTH_DOMAIN (default <project>.firebaseapp.com)
// Test mode (MOCK_AI=1 without FIREBASE_PROJECT_ID): any number, OTP 123456, tokens signed by a
// key made here, so the same checks run.

import { httpError, isMock } from "./util.js";

const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const MOCK_PROJECT = "sapnareel-test";
export const MOCK_OTP = "123456";
const ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

/** What the page needs to start Firebase, or null when phone login is off. */
export function firebaseConfig(env) {
  if (env.FIREBASE_API_KEY && env.FIREBASE_PROJECT_ID) {
    return {
      apiKey: env.FIREBASE_API_KEY,
      authDomain: env.FIREBASE_AUTH_DOMAIN || `${env.FIREBASE_PROJECT_ID}.firebaseapp.com`,
      projectId: env.FIREBASE_PROJECT_ID,
    };
  }
  return isMock(env) ? { mock: true, projectId: MOCK_PROJECT } : null;
}

/** "+919876543210" style, or throws. Numbers without a country code are taken as Indian. */
export function cleanPhone(raw) {
  let digits = String(raw || "").replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.length === 10) digits = `91${digits}`;
  else if (digits.length === 11 && digits.startsWith("0")) digits = `91${digits.slice(1)}`;
  if (!/^\d{11,15}$/.test(digits)) throw httpError(400, "Enter a valid mobile number.");
  return `+${digits}`;
}

/** Checks a Firebase ID token; returns { phone, uid }. */
export async function verifyFirebaseToken(env, token) {
  const cfg = firebaseConfig(env);
  if (!cfg) throw httpError(503, "Phone login is not set up yet.");
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw httpError(400, "The login code could not be checked. Please try again.");
  let header;
  let claims;
  try {
    header = JSON.parse(b64urlText(parts[0]));
    claims = JSON.parse(b64urlText(parts[1]));
  } catch {
    throw httpError(400, "The login code could not be checked. Please try again.");
  }
  if (header.alg !== "RS256" || !header.kid) throw httpError(401, "This login is not valid.");

  const jwk = (await publicKeys(env, cfg))[header.kid];
  if (!jwk) throw httpError(401, "This login is not valid. Please try again.");
  const key = await crypto.subtle.importKey("jwk", jwk, ALG, false, ["verify"]);
  const ok = await crypto.subtle.verify(ALG, key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw httpError(401, "This login is not valid.");

  const now = Math.floor(Date.now() / 1000);
  const skew = 300;
  if (
    claims.aud !== cfg.projectId ||
    claims.iss !== `https://securetoken.google.com/${cfg.projectId}` ||
    typeof claims.sub !== "string" || !claims.sub ||
    !(claims.exp > now) ||
    !(claims.iat <= now + skew) ||
    !(claims.auth_time <= now + skew)
  ) {
    throw httpError(401, "This login has expired. Please ask for a new OTP.");
  }
  if (claims.firebase?.sign_in_provider !== "phone" || !claims.phone_number) {
    throw httpError(401, "Please log in with your mobile number.");
  }
  return { phone: cleanPhone(claims.phone_number), uid: claims.sub };
}

// ---------- Google's public keys (cached as long as Google says) ----------

let keyCache = { until: 0, keys: null };

async function publicKeys(env, cfg) {
  if (cfg.mock) return { [MOCK_KID]: (await mockKeys()).publicJwk };
  if (keyCache.keys && keyCache.until > Date.now()) return keyCache.keys;
  let res;
  try {
    res = await fetch(JWKS_URL);
  } catch {
    throw httpError(502, "Could not reach Google to check the login. Please try again.");
  }
  if (!res.ok) throw httpError(502, "Could not check the login right now. Please try again.");
  const data = await res.json();
  const keys = Object.fromEntries((data.keys || []).map((k) => [k.kid, k]));
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1]) || 3600;
  keyCache = { until: Date.now() + maxAge * 1000, keys };
  return keys;
}

// ---------- Test mode ----------

const MOCK_KID = "sapnareel-test-key";
let mockKeyPair = null;

async function mockKeys() {
  if (!mockKeyPair) {
    mockKeyPair = (async () => {
      const pair = await crypto.subtle.generateKey(
        { ...ALG, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      return { privateKey: pair.privateKey, publicJwk: { ...publicJwk, kid: MOCK_KID, alg: "RS256", use: "sig" } };
    })();
  }
  return mockKeyPair;
}

/** Test mode only: a Firebase-like ID token for `phone`, as if the OTP was right. */
export async function mockIdToken(env, phone) {
  const now = Math.floor(Date.now() / 1000);
  const uid = `test-${phone.replace(/\D/g, "")}`;
  const header = { alg: "RS256", kid: MOCK_KID, typ: "JWT" };
  const claims = {
    iss: `https://securetoken.google.com/${MOCK_PROJECT}`, aud: MOCK_PROJECT, auth_time: now, user_id: uid, sub: uid,
    iat: now, exp: now + 3600, phone_number: phone, firebase: { identities: { phone: [phone] }, sign_in_provider: "phone" },
  };
  const data = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const sig = await crypto.subtle.sign(ALG, (await mockKeys()).privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
}

// ---------- base64url ----------

function b64urlBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
const b64urlText = (s) => new TextDecoder().decode(b64urlBytes(s));
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
