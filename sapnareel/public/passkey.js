// Sign up / log in with name + mobile number, secured by the phone's own lock (passkeys, src/passkey.js).
import { api, app, esc } from "/lib.js";

export const passkeySupported = () => typeof window.PublicKeyCredential === "function" && !!navigator.credentials?.create;

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromB64u(s) {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(t + "===".slice((t.length + 3) % 4)), (c) => c.charCodeAt(0));
}

function creationArgs(o) {
  return {
    publicKey: {
      ...o,
      challenge: fromB64u(o.challenge),
      user: { ...o.user, id: fromB64u(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: fromB64u(c.id) })),
    },
  };
}

const PHONE_ERRORS = {
  NotAllowedError: "Phone lock was cancelled. Tap the button and unlock with your fingerprint, face or PIN.",
  InvalidStateError: "This phone already has a KahaniTV passkey. Tap “Log in with phone lock”.",
  SecurityError: "Phone lock login works only on the KahaniTV website (https).",
  NotSupportedError: "This browser can't use phone lock. Please update Chrome / Safari, or use another way.",
};
function phoneError(err) {
  const out = new Error(PHONE_ERRORS[err?.name] || err?.message || "Phone lock did not work.");
  out.code = err?.name;
  return out;
}

async function create(start, finish, body) {
  const { id, options } = await api(start, { method: "POST", body });
  let cred;
  try {
    cred = await navigator.credentials.create(creationArgs(options));
  } catch (err) {
    throw phoneError(err);
  }
  return api(finish, {
    method: "POST",
    body: {
      id,
      credential: {
        id: cred.id,
        response: { clientDataJSON: b64u(cred.response.clientDataJSON), attestationObject: b64u(cred.response.attestationObject) },
      },
    },
  });
}

/** New account: name + mobile, then the phone's lock. Returns { user, recovery_code }. */
export const signUpWithPasskey = (name, phone) =>
  create("/api/auth/passkey/register/start", "/api/auth/passkey/register/finish", { name, phone });

/** A passkey for this phone on the logged-in account (after a recovery-code login, or a new phone). */
export const addPasskey = () => create("/api/auth/passkey/add/start", "/api/auth/passkey/add/finish", {});

/** Log in: the phone shows its saved KahaniTV accounts; one unlock and you're in. */
export async function logInWithPasskey() {
  const { id, options } = await api("/api/auth/passkey/login/start", { method: "POST", body: {} });
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: { ...options, challenge: fromB64u(options.challenge) } });
  } catch (err) {
    throw phoneError(err);
  }
  return api("/api/auth/passkey/login/finish", {
    method: "POST",
    body: {
      id,
      credential: {
        id: cred.id,
        response: {
          clientDataJSON: b64u(cred.response.clientDataJSON),
          authenticatorData: b64u(cred.response.authenticatorData),
          signature: b64u(cred.response.signature),
        },
      },
    },
  });
}

export const recoverWithCode = (phone, code) => api("/api/auth/recovery", { method: "POST", body: { phone, code } });

/** Shows the recovery code once, with copy / share, then calls done(). */
export function showRecoveryCode(code, done, { addLock = false } = {}) {
  app().innerHTML = `
    <section class="auth recovery">
      <div class="lock-badge" aria-hidden="true">🔐</div>
      <h1>Your recovery code</h1>
      <p class="hint">Phone kho jaaye ya naya phone lo, tab isi code se login hoga. Ise screenshot lekar ya likh kar sambhal kar rakhiye. Yeh dobara nahi dikhega.</p>
      <div class="recovery-code" id="rc">${esc(code)}</div>
      <div class="actions">
        <button class="btn" id="rc-copy">Copy</button>
        ${navigator.share ? `<button class="btn" id="rc-share">Share / save</button>` : ""}
      </div>
      ${addLock ? `<button class="btn btn-primary btn-block" id="rc-lock">Is phone ka lock jodiye (agli baar ek tap me login)</button>` : ""}
      <label class="check"><input type="checkbox" id="rc-ok"> Maine code sambhal liya</label>
      <button class="btn ${addLock ? "" : "btn-primary "}btn-block" id="rc-done" disabled>Continue</button>
      <p class="form-error" id="rc-error" role="alert" hidden></p>
    </section>`;
  const $ = (id) => document.getElementById(id);
  $("rc-copy").onclick = async () => {
    await navigator.clipboard?.writeText(code).catch(() => {});
    $("rc-copy").textContent = "Copied ✓";
  };
  if ($("rc-share")) $("rc-share").onclick = () => navigator.share({ title: "KahaniTV recovery code", text: `KahaniTV recovery code: ${code}` }).catch(() => {});
  $("rc-ok").onchange = () => { $("rc-done").disabled = !$("rc-ok").checked; };
  if ($("rc-lock")) {
    $("rc-lock").onclick = async () => {
      $("rc-lock").disabled = true;
      try {
        await addPasskey();
        $("rc-lock").textContent = "Phone lock jud gaya ✓";
      } catch (err) {
        if (err.code === "InvalidStateError") {
          $("rc-lock").textContent = "Is phone par lock pehle se juda hai ✓";
          return;
        }
        $("rc-error").textContent = err.message;
        $("rc-error").hidden = false;
        $("rc-lock").disabled = false;
      }
    };
  }
  $("rc-done").onclick = done;
}
