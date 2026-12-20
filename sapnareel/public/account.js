// Login / signup / password reset, plans + autopay checkout (Cashfree or Razorpay), account and admin pages.
import { state, api, app, esc, rupees, formatDate, timeLeft, goAfter, returnToNext, lightImage } from "/lib.js";
import { passkeySupported, signUpWithPasskey, logInWithPasskey, recoverWithCode, showRecoveryCode } from "/passkey.js";
import { ico } from "/icons.js";

export async function refreshMe({ autopay = true } = {}) {
  try {
    state.me = (await api("/api/auth/me")).user;
    if (!state.me) state.autopay = null;
  } catch {
    /* offline: keep what we had */
  }
  renderAccountArea();
  updateBanner();
  // The autopay status only feeds the banner, so the page is drawn without waiting for it.
  if (autopay && state.me) {
    api("/api/billing/autopay").then((a) => { state.autopay = a.subscription; updateBanner(); }).catch(() => {});
  }
}

export function renderAccountArea() {
  // Making stories is for the KahaniTV team only; its buttons show just for admins.
  document.body.classList.toggle("is-admin", !!state.me?.is_admin);
  const link = document.getElementById("account-link");
  if (state.me) {
    link.textContent = state.me.name.split(" ")[0];
    link.href = "#/account";
    link.title = state.me.phone || state.me.email || "";
  } else {
    link.textContent = "Log in";
    link.href = "#/login";
    link.title = "";
  }
}

/** Top banner: test mode, pass ending soon, or trial over. */
export function updateBanner() {
  const banner = document.getElementById("banner");
  const parts = [];
  if (state.config.mock) parts.push("Test mode: AI and payments are fake.");
  const me = state.me;
  const auto = state.autopay;
  if (me && auto && ["pending", "halted"].includes(auto.status)) {
    parts.push(`Autopay could not debit ₹${auto.price}. It will be tried again. Please keep enough balance in your UPI / bank account.`);
  } else if (me && !me.is_admin && !(auto && auto.on)) {
    const left = me.access_until - Date.now();
    if (left > 0 && left < 2 * 864e5) {
      parts.push(`Your pass ends in ${timeLeft(me.access_until)}. <a href="#/plans">Turn on autopay</a> to keep watching.`);
    } else if (left <= 0 && me.trial_used) {
      parts.push(`Your pass has ended. <a href="#/plans">Get a pass (₹19 / 3 days, ₹49 / 15 days)</a>`);
    }
  }
  banner.hidden = parts.length === 0;
  banner.innerHTML = parts.join(" · ");
}

// ---------- Login / signup ----------

/**
 * Login / signup. mode: "login" | "signup" (Google + email code), "login-phone" | "signup-phone"
 * (SMS OTP), "login-email" | "signup-email" (password). `message` comes from #/login/<message>.
 */
export function authView(mode, message) {
  if (state.me) return returnToNext();
  const cfg = state.config;
  const quick = cfg.google_login || cfg.email_otp;
  if (!mode.includes("-") && passkeySupported()) return lockView(mode, message);
  if (mode.endsWith("-more")) mode = mode.replace("-more", "");
  if (mode.endsWith("-phone") && cfg.firebase) return phoneView(mode.replace("-phone", ""));
  if (!mode.includes("-")) {
    if (quick) return quickView(mode, message);
    if (cfg.firebase) return phoneView(mode);
  }
  return passwordView(mode.replace(/-.*/, ""));
}

const GOOGLE_G = `<svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

/** Name + mobile number, secured by the phone's own lock; recovery code for a lost / new phone. */
function lockView(mode, message) {
  const cfg = state.config;
  const signup = mode === "signup";
  app().innerHTML = `
    <section class="auth auth-lock">
      <div class="auth-head">
        <div class="mark">${ico("lock", 26)}</div>
        <h1>${signup ? "Create your account" : "Welcome back"}</h1>
        <p class="hint">Sign in with your phone's fingerprint, face or PIN. No password, no OTP.</p>
      </div>
      ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ""}
      <button class="btn btn-play btn-block btn-lg" id="pk-login">Sign in with phone lock</button>
      ${cfg.google_login || cfg.email_otp ? `<a class="btn btn-ghost btn-block btn-lg" href="#/${mode}-more">${ico("mail", 20)} Continue with email or Google</a>` : ""}
      <div class="or"><span>New to KahaniTV?</span></div>
      <form id="pk-form" novalidate>
        <div class="field"><label for="pk-name">Your name</label><input id="pk-name" autocomplete="name" placeholder="Name" maxlength="80" required></div>
        <div class="field"><label for="pk-phone">Mobile number</label>
          <div class="phone-input"><span>+91</span><input id="pk-phone" type="tel" inputmode="numeric" autocomplete="tel-national" placeholder="98765 43210" maxlength="14" required></div></div>
        <button class="btn btn-block" type="submit" id="pk-signup">Create account</button>
      </form>
      <p class="form-error" id="pk-error" role="alert" hidden></p>
      <details class="recover">
        <summary>Lost your phone? Sign in with a recovery code</summary>
        <form id="rc-form" novalidate>
          <div class="field"><label for="rc-phone">Mobile number</label><input id="rc-phone" type="tel" inputmode="numeric" placeholder="98765 43210" required></div>
          <div class="field"><label for="rc-code">Recovery code</label><input id="rc-code" autocapitalize="characters" placeholder="ABCD-EFGH-JKLM" required></div>
          <button class="btn btn-block" type="submit">Log in with recovery code</button>
        </form>
      </details>
    </section>`;
  const $ = (id) => document.getElementById(id);
  const fail = (err) => {
    if (err.redirected) return;
    $("pk-error").textContent = err.message;
    $("pk-error").hidden = false;
  };
  // The page may have moved on (recovery code screen) by the time a button is reset.
  const busy = (btn, on, text) => { if (!btn?.isConnected) return; btn.disabled = on; if (text) btn.textContent = text; };
  $("pk-login").onclick = async () => {
    $("pk-error").hidden = true;
    busy($("pk-login"), true, "Unlock your phone…");
    try {
      const out = await logInWithPasskey();
      loggedIn(out.user, false);
    } catch (err) {
      fail(err);
    } finally {
      busy(document.getElementById("pk-login"), false, "Sign in with phone lock");
    }
  };
  $("pk-form").onsubmit = async (e) => {
    e.preventDefault();
    $("pk-error").hidden = true;
    const name = $("pk-name").value.trim();
    const phone = $("pk-phone").value.replace(/\D/g, "");
    if (!name) return fail(new Error("Please enter your name."));
    if (!/^[6-9]\d{9}$/.test(phone.slice(-10))) return fail(new Error("Enter a valid 10-digit mobile number."));
    busy($("pk-signup"), true, "Unlock your phone…");
    try {
      const out = await signUpWithPasskey(name, phone);
      state.me = out.user;
      showRecoveryCode(out.recovery_code, () => loggedIn(out.user, true));
    } catch (err) {
      fail(err);
    } finally {
      busy(document.getElementById("pk-signup"), false, "Create account");
    }
  };
  $("rc-form").onsubmit = async (e) => {
    e.preventDefault();
    $("pk-error").hidden = true;
    try {
      const out = await recoverWithCode($("rc-phone").value, $("rc-code").value);
      state.me = out.user;
      showRecoveryCode(out.recovery_code, () => loggedIn(out.user, false), { addLock: true });
    } catch (err) {
      fail(err);
    }
  };
}

/** Google button + email code: both free, no password. */
function quickView(mode, message) {
  const cfg = state.config;
  const signup = mode === "signup";
  const test = !!cfg.mock;
  const others = [
    cfg.firebase ? `<a href="#/${mode}-phone">Mobile number + OTP</a>` : "",
    `<a href="#/${mode}-email">Email + password</a>`,
  ].filter(Boolean).join(" · ");
  app().innerHTML = `
    <section class="auth">
      <div class="auth-head">
        <div class="mark">${ico("mail", 26)}</div>
        <h1>${signup ? "Start watching" : "Welcome back"}</h1>
        <p class="hint">${signup && cfg.payments !== "off" ? "Passes from ₹19 for 3 days or ₹49 for 15 days. No auto-debit." : "Sign in with Google, or get a code by email."}</p>
      </div>
      ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ""}
      ${cfg.google_login ? `<a class="btn btn-google btn-block" href="/api/auth/google" id="google-btn">${GOOGLE_G}<span>Continue with Google</span></a>` : ""}
      ${cfg.google_login && cfg.email_otp ? `<div class="or"><span>or</span></div>` : ""}
      ${cfg.email_otp ? `
      <form id="mail-form" novalidate>
        <div class="field"><label for="mail">Email</label><input id="mail" type="email" autocomplete="email" inputmode="email" placeholder="you@example.com" required></div>
        <p class="form-error" id="mail-error" role="alert" hidden></p>
        <button class="btn btn-block" type="submit" id="send-code">Email me a sign-in code</button>
        ${test ? `<p class="hint small">Test mode: no email is sent; the code is 123456.</p>` : ""}
      </form>
      <form id="code-form" novalidate hidden>
        <div class="field">
          <label for="code">Code sent to <strong id="code-to"></strong></label>
          <input id="code" class="otp-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="••••••" required>
          <div class="hint small">Not in your inbox? Check Spam / Promotions.</div>
        </div>
        <p class="form-error" id="code-error" role="alert" hidden></p>
        <button class="btn btn-play btn-block" type="submit" id="verify-code">Verify &amp; continue</button>
        <p class="auth-switch"><a href="#" id="change-mail">Change email</a> · <button type="button" class="link-btn" id="resend-code" disabled>Resend code</button></p>
      </form>
` : ""}
      <p class="auth-switch" id="other-ways">Other ways: ${others}</p>
    </section>`;
  if (cfg.email_otp) bindEmailCode();
  else document.getElementById("google-btn")?.focus();
}

function bindEmailCode() {
  const $ = (id) => document.getElementById(id);
  const showError = (id, msg) => {
    $(id).textContent = msg;
    $(id).hidden = !msg;
  };
  let email = "";
  let code = "";
  let timer = null;

  const startTimer = () => {
    let left = 30;
    const tick = () => {
      $("resend-code").disabled = left > 0;
      $("resend-code").textContent = left > 0 ? `Resend code (${left}s)` : "Resend code";
      if (left-- <= 0) clearInterval(timer);
    };
    clearInterval(timer);
    tick();
    timer = setInterval(tick, 1000);
  };

  const send = async () => {
    showError("mail-error", "");
    showError("code-error", "");
    const value = $("mail").value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return showError("mail-error", "Enter a valid email address.");
    email = value;
    $("send-code").disabled = true;
    $("send-code").textContent = "Sending…";
    try {
      await api("/api/auth/otp/send", { method: "POST", body: { email } });
      $("code-to").textContent = email;
      $("mail-form").hidden = true;
      $("code-form").hidden = false;
      $("code").value = "";
      $("code").focus();
      startTimer();
    } catch (err) {
      showError($("mail-form").hidden ? "code-error" : "mail-error", err.message);
    } finally {
      $("send-code").disabled = false;
      $("send-code").textContent = "Email me a login code";
    }
  };

  const verify = async () => {
    const out = await api("/api/auth/otp/verify", { method: "POST", body: { email, code } });
    clearInterval(timer);
    loggedIn(out.user, !!out.created);
  };

  $("mail-form").addEventListener("submit", (e) => {
    e.preventDefault();
    send();
  });
  $("resend-code").addEventListener("click", () => send());
  $("change-mail").addEventListener("click", (e) => {
    e.preventDefault();
    clearInterval(timer);
    $("code-form").hidden = true;
    $("mail-form").hidden = false;
    $("mail").focus();
  });
  $("code").addEventListener("input", () => {
    $("code").value = $("code").value.replace(/\D/g, "").slice(0, 6);
    if ($("code").value.length === 6) $("code-form").requestSubmit();
  });
  $("code-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    code = $("code").value.trim();
    if (!/^\d{6}$/.test(code)) return showError("code-error", "Enter the 6-digit code.");
    showError("code-error", "");
    $("verify-code").disabled = true;
    $("verify-code").textContent = "Checking…";
    try {
      await verify();
    } catch (err) {
      showError("code-error", err.message);
    } finally {
      $("verify-code").disabled = false;
      $("verify-code").textContent = "Verify & continue";
    }
  });
  $("mail").focus();
}

/** #/signed-in/<new|ok>: back from Google. The page has just loaded, so state.me is fresh. */
export function signedInView(kind) {
  if (!state.me) {
    location.hash = "#/login";
    return;
  }
  loggedIn(state.me, kind === "new");
}

function passwordView(mode) {
  const signup = mode === "signup";
  app().innerHTML = `
    <section class="auth">
      <h1>${signup ? "Create your account" : "Welcome back"}</h1>
      <p class="hint">${signup ? "Passes from ₹19 for 3 days or ₹49 for 15 days. No auto-debit." : "Log in to watch the stories."}</p>
      <form id="auth-form" novalidate>
        ${signup ? `<div class="field"><label for="name">Name</label><input id="name" autocomplete="name" maxlength="80" required></div>` : ""}
        <div class="field"><label for="email">Email</label><input id="email" type="email" autocomplete="email" required></div>
        <div class="field">
          <label for="password">Password</label>
          <input id="password" type="password" autocomplete="${signup ? "new-password" : "current-password"}" minlength="8" required>
          ${signup ? `<div class="hint">At least 8 characters.</div>` : ""}
        </div>
        <p class="form-error" id="auth-error" role="alert" hidden></p>
        <button class="btn btn-primary btn-block" type="submit">${signup ? "Create account" : "Log in"}</button>
      </form>
      <p class="auth-switch">
        ${signup
          ? `Already have an account? <a href="#/login-email">Log in</a>`
          : `New here? <a href="#/signup-email">Create an account</a> · <a href="#/forgot">Forgot password?</a>`}
        ${state.config.google_login || state.config.email_otp || state.config.firebase ? `<br><a href="#/${signup ? "signup" : "login"}">Log in without a password</a>` : ""}
      </p>
    </section>`;
  const form = document.getElementById("auth-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector("button");
    const errorEl = document.getElementById("auth-error");
    errorEl.hidden = true;
    btn.disabled = true;
    try {
      const body = { email: document.getElementById("email").value, password: document.getElementById("password").value };
      if (signup) body.name = document.getElementById("name").value;
      const out = await api(`/api/auth/${signup ? "signup" : "login"}`, { method: "POST", body });
      loggedIn(out.user, signup);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  form.querySelector("input").focus();
}

function loggedIn(user, isNew) {
  state.me = user;
  renderAccountArea();
  updateBanner();
  // New accounts go straight to the plans; others back to where they were.
  if (isNew && !state.me.has_access) location.hash = "#/";
  else returnToNext();
}

// ---------- Phone + OTP (Firebase) ----------

const FIREBASE_ERRORS = {
  "auth/invalid-phone-number": "That mobile number doesn't look right.",
  "auth/missing-phone-number": "Enter your mobile number.",
  "auth/too-many-requests": "Too many tries from this device. Please wait a while and try again.",
  "auth/quota-exceeded": "OTP limit reached for today. Please try again later or use email.",
  "auth/invalid-verification-code": "That OTP is not right. Check the SMS and try again.",
  "auth/code-expired": "This OTP has expired. Tap “Resend OTP”.",
  "auth/captcha-check-failed": "The security check failed. Please reload the page and try again.",
  "auth/network-request-failed": "No internet connection. Please try again.",
  "auth/operation-not-allowed": "Phone login is switched off in Firebase (Authentication → Sign-in method → Phone).",
  "auth/unauthorized-domain": "This website is not added in Firebase (Authentication → Settings → Authorized domains).",
  "auth/billing-not-enabled": "SMS needs the Firebase Blaze plan. Please use email for now.",
};
const firebaseMessage = (err) => FIREBASE_ERRORS[err?.code] || err?.message || "Something went wrong. Please try again.";

let firebase = null; // { auth, lib } once loaded

async function loadFirebase() {
  if (!firebase) {
    const [{ initializeApp }, lib] = await Promise.all([import("/vendor/firebase-app.js"), import("/vendor/firebase-auth.js")]);
    const cfg = state.config.firebase;
    const auth = lib.getAuth(initializeApp({ apiKey: cfg.apiKey, authDomain: cfg.authDomain, projectId: cfg.projectId }));
    auth.useDeviceLanguage();
    firebase = { auth, lib };
  }
  return firebase;
}

function phoneView(mode) {
  const signup = mode === "signup";
  const test = !!state.config.firebase.mock;
  app().innerHTML = `
    <section class="auth">
      <h1>${signup ? "Start watching" : "Welcome back"}</h1>
      <p class="hint">${signup ? "Passes from ₹19 for 3 days or ₹49 for 15 days. No auto-debit." : "Log in with your mobile number."}</p>
      <form id="phone-form" novalidate>
        <div class="field">
          <label for="phone">Mobile number</label>
          <div class="phone-input"><span>+91</span><input id="phone" type="tel" inputmode="numeric" autocomplete="tel-national" maxlength="14" placeholder="98765 43210" required></div>
        </div>
        <p class="form-error" id="phone-error" role="alert" hidden></p>
        <button class="btn btn-primary btn-block" type="submit" id="send-otp">Send OTP</button>
        ${test ? `<p class="hint small">Test mode: no SMS is sent; the OTP is 123456.</p>` : `<p class="hint small">We'll send a 6-digit OTP by SMS.</p>`}
      </form>
      <form id="otp-form" novalidate hidden>
        <div class="field">
          <label for="otp">OTP sent to <strong id="otp-to"></strong></label>
          <input id="otp" class="otp-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="••••••" required>
        </div>
        <p class="form-error" id="otp-error" role="alert" hidden></p>
        <button class="btn btn-primary btn-block" type="submit" id="verify-otp">Verify &amp; continue</button>
        <p class="auth-switch"><a href="#" id="change-number">Change number</a> · <button type="button" class="link-btn" id="resend" disabled>Resend OTP</button></p>
      </form>
      <div id="recaptcha"></div>
      <p class="auth-switch" id="email-link">${state.config.google_login || state.config.email_otp
        ? `<a href="#/${signup ? "signup" : "login"}">Use Google or email instead</a>`
        : `<a href="#/${signup ? "signup" : "login"}-email">Use email and password instead</a>`}</p>
    </section>`;

  const $ = (id) => document.getElementById(id);
  const showError = (id, msg) => {
    $(id).textContent = msg;
    $(id).hidden = !msg;
  };
  let phone = "";
  let confirmation = null; // Firebase ConfirmationResult
  let verifier = null;
  let idToken = "";
  let resendTimer = null;

  const startResendTimer = () => {
    let left = 30;
    $("resend").disabled = true;
    $("resend").textContent = `Resend OTP (${left}s)`;
    clearInterval(resendTimer);
    resendTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(resendTimer);
        $("resend").disabled = false;
        $("resend").textContent = "Resend OTP";
      } else {
        $("resend").textContent = `Resend OTP (${left}s)`;
      }
    }, 1000);
  };

  const sendOtp = async () => {
    showError("phone-error", "");
    showError("otp-error", "");
    const digits = $("phone").value.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
    if (!/^[6-9]\d{9}$/.test(digits)) {
      showError("phone-error", "Enter your 10-digit mobile number.");
      return false;
    }
    phone = `+91${digits}`;
    $("send-otp").disabled = true;
    $("send-otp").textContent = "Sending OTP…";
    try {
      if (!test) {
        const { auth, lib } = await loadFirebase();
        if (!verifier) verifier = new lib.RecaptchaVerifier(auth, "recaptcha", { size: "invisible" });
        confirmation = await lib.signInWithPhoneNumber(auth, phone, verifier);
      }
      $("otp-to").textContent = `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
      $("phone-form").hidden = true;
      $("otp-form").hidden = false;
      $("otp").value = "";
      $("otp").focus();
      startResendTimer();
      return true;
    } catch (err) {
      showError($("phone-form").hidden ? "otp-error" : "phone-error", firebaseMessage(err));
      // A used or failed reCAPTCHA can't be reused.
      try {
        verifier?.clear();
      } catch {}
      verifier = null;
      $("recaptcha").innerHTML = "";
      return false;
    } finally {
      $("send-otp").disabled = false;
      $("send-otp").textContent = "Send OTP";
    }
  };

  const finish = async () => {
    const out = await api("/api/auth/phone", { method: "POST", body: { id_token: idToken } });
    if (!test && firebase) firebase.lib.signOut(firebase.auth).catch(() => {}); // our own cookie keeps the login
    clearInterval(resendTimer);
    loggedIn(out.user, !!out.created);
  };

  $("phone-form").addEventListener("submit", (e) => {
    e.preventDefault();
    sendOtp();
  });
  $("resend").addEventListener("click", () => sendOtp());
  $("change-number").addEventListener("click", (e) => {
    e.preventDefault();
    clearInterval(resendTimer);
    $("otp-form").hidden = true;
    $("phone-form").hidden = false;
    $("phone").focus();
  });
  $("otp").addEventListener("input", () => {
    $("otp").value = $("otp").value.replace(/\D/g, "").slice(0, 6);
    if ($("otp").value.length === 6) $("otp-form").requestSubmit();
  });
  $("otp-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = $("otp").value.trim();
    if (!/^\d{6}$/.test(code)) return showError("otp-error", "Enter the 6-digit OTP.");
    showError("otp-error", "");
    $("verify-otp").disabled = true;
    $("verify-otp").textContent = "Checking…";
    try {
      if (test) {
        idToken = (await api("/api/auth/phone/test-token", { method: "POST", body: { phone, code } })).id_token;
      } else {
        const cred = await confirmation.confirm(code);
        idToken = await cred.user.getIdToken();
      }
      await finish();
    } catch (err) {
      showError("otp-error", err.code ? firebaseMessage(err) : err.message);
    } finally {
      $("verify-otp").disabled = false;
      $("verify-otp").textContent = "Verify & continue";
    }
  });
  $("phone").focus();
}

export function forgotView() {
  app().innerHTML = `
    <section class="auth">
      <h1>Reset your password</h1>
      <p class="hint">We'll email you a link to set a new password.</p>
      <form id="forgot-form">
        <div class="field"><label for="email">Email</label><input id="email" type="email" autocomplete="email" required></div>
        <p class="form-error" id="forgot-msg" role="status" hidden></p>
        <button class="btn btn-primary btn-block" type="submit">Send reset link</button>
      </form>
      <p class="auth-switch"><a href="#/login">Back to log in</a></p>
    </section>`;
  const form = document.getElementById("forgot-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("forgot-msg");
    try {
      await api("/api/auth/forgot", { method: "POST", body: { email: document.getElementById("email").value } });
      msg.className = "form-ok";
      msg.textContent = "If an account exists for this email, a reset link is on its way. Check your inbox (and spam).";
    } catch (err) {
      msg.className = "form-error";
      msg.textContent = err.message;
    }
    msg.hidden = false;
  });
}

export function resetView(token) {
  app().innerHTML = `
    <section class="auth">
      <h1>Set a new password</h1>
      <form id="reset-form">
        <div class="field"><label for="password">New password</label><input id="password" type="password" autocomplete="new-password" minlength="8" required></div>
        <p class="form-error" id="reset-error" role="alert" hidden></p>
        <button class="btn btn-primary btn-block" type="submit">Save password</button>
      </form>
    </section>`;
  const form = document.getElementById("reset-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const out = await api("/api/auth/reset", { method: "POST", body: { token, password: document.getElementById("password").value } });
      state.me = out.user;
      renderAccountArea();
      location.hash = "#/";
    } catch (err) {
      const el = document.getElementById("reset-error");
      el.textContent = err.message;
      el.hidden = false;
    }
  });
}

export async function logout() {
  await api("/api/auth/logout", { method: "POST", body: {} }).catch(() => {});
  state.me = null;
  state.autopay = null;
  renderAccountArea();
  updateBanner();
  location.hash = "#/";
}

// ---------- Plans + payment ----------

const GATEWAY = { cashfree: "Cashfree", razorpay: "Razorpay", mock: "test mode" };

export async function plansView(note) {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  const auto = await api("/api/billing/autopay");
  if (auto.user) state.me = auto.user;
  state.autopay = auto.subscription;
  const me = state.me;
  const statusLine = !me
    ? ""
    : me.is_admin
      ? `<p class="pass-status ok">You are an admin: full access, no payment needed.</p>`
      : me.has_access
        ? `<p class="pass-status ok">Your pass is active until <strong>${formatDate(me.access_until)}</strong> (${timeLeft(me.access_until)} left).</p>`
        : me.trial_used
          ? `<p class="pass-status">Your pass has ended. Turn on autopay to keep watching.</p>`
          : "";
  app().innerHTML = `
    <section class="plans plans-single">
      <h1>${auto.mode === "off" ? "KahaniTV Premium" : auto.trial_eligible ? "Start for ₹1" : "KahaniTV autopay"}</h1>
      <p class="hint">Every episode of every series, new episodes as they come, and downloads.</p>
      ${statusLine}
      <div class="plan-grid">
        ${auto.mode === "off" ? `<article class="plan plan-locked">
          <div class="mark">${ico("lock", 26)}</div>
          <h2>Coming soon</h2>
          <p>Premium is being set up. Until then, the first ${state.config.free_episodes || 2} episodes of every series are free.</p>
          <a class="btn btn-play btn-block" href="#/">${ico("play", 18)} Start watching</a>
        </article>` : passCards(auto) + autopayCard(auto)}
      </div>
      <p class="pay-status" id="pay-status" role="status"></p>
      ${auto.mode === "off" ? "" : `<p class="hint small">Secure payment by ${GATEWAY[auto.mode] || "our payment partner"}: UPI Autopay${auto.mode === "cashfree" ? " or cards" : ", cards or e-mandate"}. ${rupees(auto.price)} is debited automatically every ${auto.days} days until you cancel (one tap on your account page). Days you have paid for stay active after cancelling. <a href="#/terms">Terms</a> · <a href="#/refund">Refunds</a></p>`}
    </section>`;
  app().querySelector("[data-autopay]")?.addEventListener("click", (e) => startAutopay(e.currentTarget));
  app().querySelectorAll("[data-pass]").forEach((b) => b.addEventListener("click", (e) => startPass(e.currentTarget)));
  // Back from Cashfree's checkout page (it returns through /api/billing/cashfree/return).
  const statusEl = document.getElementById("pay-status");
  if (note === "paid") {
    statusEl.className = "pay-status ok";
    statusEl.textContent = me && me.has_access ? `Payment done! Your pass is active until ${formatDate(me.access_until)}.` : "Payment received. Your pass will switch on within a few minutes.";
    history.replaceState(null, "", "#/plans");
    if (me && me.has_access) setTimeout(returnToNext, 2500);
  } else if (note === "done") {
    statusEl.className = "pay-status ok";
    statusEl.textContent = me && me.has_access
      ? `Autopay is on! Your pass is active until ${formatDate(me.access_until)}.`
      : "Autopay is on! Your pass will switch on within a few minutes.";
    history.replaceState(null, "", "#/plans");
    if (me && me.has_access) setTimeout(returnToNext, 2500);
  } else if (note === "back" && !(auto.subscription && auto.subscription.on)) {
    statusEl.className = "pay-status error";
    statusEl.textContent = "Autopay was not set up. If money was deducted, it will show here within a few minutes; otherwise please try again.";
    history.replaceState(null, "", "#/plans");
  }
}

const PASSES = [
  { plan: "p3", price: 1900, days: 3, tag: "Try it" },
  { plan: "p15", price: 4900, days: 15, tag: "Best value" },
];

function passCards(auto) {
  if (auto.mode === "off") return "";
  return PASSES.map((p) => `
    <article class="plan${p.plan === "p15" ? " best" : ""}">
      <span class="tag">${p.tag} · no autopay</span>
      <h2>${rupees(p.price)}</h2>
      <p class="per">${p.days} days, pay once</p>
      <ul><li>Every episode of every series</li><li>No auto-debit, renew when you like</li><li>UPI, cards or netbanking</li></ul>
      <button class="btn btn-play btn-block" data-pass="${p.plan}">Buy ${p.days}-day pass</button>
    </article>`).join("");
}

async function startPass(button) {
  const statusEl = document.getElementById("pay-status");
  const body = { plan: button.dataset.pass };
  const phone = document.getElementById("pay-phone")?.value?.trim() || localStorage.getItem("pay-phone");
  if (phone) body.phone = phone;
  const email = document.getElementById("pay-email")?.value?.trim() || localStorage.getItem("pay-email");
  if (email) body.email = email;
  button.disabled = true;
  statusEl.className = "pay-status";
  statusEl.textContent = "Starting payment…";
  try {
    const o = await api("/api/billing/pass/start", { method: "POST", body });
    let result;
    if (o.mode === "cashfree") {
      statusEl.textContent = "Opening Cashfree…";
      await loadScript("https://sdk.cashfree.com/js/v3/cashfree.js", "Cashfree");
      const cashfree = window.Cashfree({ mode: o.cf_env === "sandbox" ? "sandbox" : "production" });
      const r = await cashfree.checkout({ paymentSessionId: o.session_id, redirectTarget: "_self" });
      if (r && r.error) throw new Error(r.error.message || "Cashfree could not open. Please try again.");
      return;
    }
    if (o.mode === "mock") {
      if (!confirm(`Test mode: pretend to pay for ${o.description}?`)) { statusEl.textContent = "Payment cancelled."; return; }
      result = await api("/api/billing/pass/mock-pay", { method: "POST", body: { ref: o.ref } });
    } else {
      await loadScript("https://checkout.razorpay.com/v1/checkout.js", "Razorpay");
      const resp = await new Promise((resolve) => {
        const rz = new window.Razorpay({ key: o.key_id, order_id: o.order_id, amount: o.amount, currency: "INR",
          name: o.name, description: o.description, prefill: o.prefill, theme: { color: "#e0237f" },
          handler: (r) => resolve(r), modal: { ondismiss: () => resolve(null) } });
        rz.open();
      });
      if (!resp) { statusEl.textContent = "Payment cancelled."; return; }
      statusEl.textContent = "Confirming payment…";
      result = await api("/api/billing/pass/verify", { method: "POST", body: { ...resp, ref: o.ref } });
    }
    state.me = result.user;
    renderAccountArea();
    updateBanner();
    statusEl.className = "pay-status ok";
    statusEl.textContent = `Payment done! Your pass is active until ${formatDate(state.me.access_until)}.`;
    setTimeout(returnToNext, 2200);
  } catch (err) {
    if (err.redirected) return;
    statusEl.className = "pay-status error";
    statusEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

function autopayCard(auto) {
  if (auto.mode === "off") return "";
  const sub = auto.subscription;
  if (sub && sub.on) {
    return `
      <article class="plan best">
        <span class="tag">Autopay is on</span>
        <h2>${rupees(auto.price)}</h2>
        <p class="per">every ${auto.days} days, automatically</p>
        <ul>
          <li>${sub.charge_at ? `Next debit on <strong>${formatDate(sub.charge_at)}</strong>` : "Next debit is scheduled"}</li>
          <li>Cancel any time; paid days stay</li>
        </ul>
        <a class="btn btn-block" href="#/account">Manage autopay</a>
      </article>`;
  }
  const trial = auto.trial_eligible;
  return `
    <article class="plan best">
      <span class="tag">Autopay · cancel any time</span>
      <h2>${trial ? `${rupees(auto.trial_price)}<small> today</small>` : rupees(auto.price)}</h2>
      <p class="per">${trial ? `then ${rupees(auto.price)} every ${auto.days} days` : `every ${auto.days} days, automatically`}</p>
      <ul>
        ${trial
          ? `<li>Full access for 24 hours for ${rupees(auto.trial_price)}</li><li>Then ${rupees(auto.price)} is debited automatically when the trial ends</li>`
          : state.me && state.me.has_access && !state.me.is_admin
            ? `<li>First ${rupees(auto.price)} when your current pass ends</li>`
            : `<li>First ${rupees(auto.price)} today, full access right away</li>`}
        <li>Unlimited watching, new stories every day</li>
        <li>${auto.mode === "cashfree" ? "UPI Autopay (GPay, PhonePe, Paytm…) or cards" : "UPI Autopay, cards or e-mandate"}</li>
        <li>Cancel any time in one tap</li>
      </ul>
      ${auto.needs && auto.needs.phone ? `<div class="field"><label for="pay-phone">Mobile number (for UPI Autopay)</label>
        <input id="pay-phone" type="tel" inputmode="numeric" autocomplete="tel-national" maxlength="14" pattern="[+0-9 ]{10,14}" placeholder="10-digit mobile" value="${esc(localStorage.getItem("pay-phone") || "")}"></div>` : ""}
      ${auto.needs && auto.needs.email ? `<div class="field"><label for="pay-email">Email (for receipts)</label>
        <input id="pay-email" type="email" autocomplete="email" value="${esc(localStorage.getItem("pay-email") || "")}"></div>` : ""}
      <button class="btn btn-primary btn-block" data-autopay>${trial ? `Start ₹1 trial` : `Turn on autopay · ${rupees(auto.price)}/${auto.days} days`}</button>
    </article>`;
}

async function startAutopay(button) {
  const statusEl = document.getElementById("pay-status");
  if (!state.me) return goAfter("#/signup");
  const body = {};
  for (const k of ["phone", "email"]) {
    const input = document.getElementById(`pay-${k}`);
    if (!input) continue;
    body[k] = input.value.trim();
    if (!body[k] || !input.checkValidity()) {
      statusEl.className = "pay-status error";
      statusEl.textContent = k === "phone" ? "Enter your 10-digit mobile number." : "Enter your email.";
      input.focus();
      return;
    }
    localStorage.setItem(`pay-${k}`, body[k]);
  }
  button.disabled = true;
  statusEl.className = "pay-status";
  statusEl.textContent = "Setting up autopay…";
  try {
    const sub = await api("/api/billing/autopay/start", { method: "POST", body });
    let result;
    if (sub.mode === "cashfree") {
      // Cashfree's page takes over; it comes back to /api/billing/cashfree/return, then #/plans/done.
      statusEl.textContent = "Opening Cashfree…";
      await loadScript("https://sdk.cashfree.com/js/v3/cashfree.js", "Cashfree");
      const cashfree = window.Cashfree({ mode: sub.cf_env === "sandbox" ? "sandbox" : "production" });
      const r = await cashfree.subscriptionsCheckout({ subsSessionId: sub.session_id, redirectTarget: "_self" });
      if (r && r.error) throw new Error(r.error.message || "Cashfree could not open. Please try again.");
      return;
    }
    if (sub.mode === "mock") {
      if (!confirm(`Test mode: pretend to approve autopay (${sub.description})?`)) {
        statusEl.textContent = "Autopay cancelled.";
        return;
      }
      result = await api("/api/billing/autopay/mock-auth", { method: "POST", body: { ref: sub.ref } });
    } else {
      await loadScript("https://checkout.razorpay.com/v1/checkout.js", "Razorpay");
      const resp = await new Promise((resolve) => {
        const rz = new window.Razorpay({
          key: sub.key_id,
          subscription_id: sub.subscription_id,
          name: sub.name,
          description: sub.description,
          prefill: sub.prefill,
          readonly: { contact: !!sub.prefill?.contact, name: !!sub.prefill?.name },
          notes: sub.notes,
          theme: { color: "#e0237f" },
          handler: (r) => resolve(r),
          modal: { ondismiss: () => resolve(null) },
        });
        rz.on("payment.failed", (r) => {
          statusEl.className = "pay-status error";
          statusEl.textContent = `Autopay setup failed: ${r.error?.description || "please try again"}.`;
        });
        rz.open();
      });
      if (!resp) {
        statusEl.textContent = "Autopay setup cancelled.";
        return;
      }
      statusEl.textContent = "Confirming autopay…";
      result = await api("/api/billing/autopay/verify", { method: "POST", body: { ...resp, ref: sub.ref } });
    }
    state.me = result.user;
    state.autopay = result.subscription;
    renderAccountArea();
    updateBanner();
    statusEl.className = "pay-status ok";
    statusEl.textContent = state.me.has_access
      ? `Autopay is on! Your pass is active until ${formatDate(state.me.access_until)}.`
      : "Autopay is on! Your pass will switch on within a few minutes.";
    setTimeout(returnToNext, 2200);
  } catch (err) {
    if (err.redirected) return;
    statusEl.className = "pay-status error";
    statusEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

function loadScript(src, global) {
  if (window[global]) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Could not load ${global}. Check your internet connection.`));
    document.head.appendChild(s);
  });
}

// ---------- Account ----------

export async function accountView() {
  if (!state.me) return goAfter("#/login");
  app().innerHTML = `<p class="hint">Loading…</p>`;
  await refreshMe({ autopay: false }); // read below
  const me = state.me;
  if (!me) return goAfter("#/login");
  const [payments, autoInfo] = await Promise.all([
    api("/api/billing/history").catch(() => []),
    api("/api/billing/autopay").catch(() => ({ mode: "off" })),
  ]);
  const sub = autoInfo.subscription;
  state.autopay = sub;
  updateBanner();
  const passText = me.is_admin
    ? "Admin: full access"
    : me.has_access
      ? `Active until ${formatDate(me.access_until)} (${timeLeft(me.access_until)} left)`
      : me.trial_used ? "Ended" : "No pass yet";
  app().innerHTML = `
    <section class="account">
      <h1>Your account</h1>
      <div class="account-card">
        <div><span class="hint">Name</span><strong>${esc(me.name)} <button type="button" class="link-btn small" id="edit-name">Edit</button></strong></div>
        <div><span class="hint">${me.phone ? "Mobile" : "Email"}</span><strong>${esc(me.phone || me.email)}</strong></div>
        <div><span class="hint">Pass</span><strong class="${me.has_access ? "ok" : ""}">${passText}</strong></div>
      </div>
      ${autoInfo.mode === "off" ? "" : `
      <h2>Autopay</h2>
      <div class="account-card">
        <div><span class="hint">Status</span><strong class="${sub && sub.on ? "ok" : ""}">${autopayText(sub)}</strong></div>
        ${sub && sub.on && sub.charge_at ? `<div><span class="hint">Next debit</span><strong>${rupees(sub.price)} on ${formatDate(sub.charge_at)}</strong></div>` : ""}
      </div>
      <div class="actions">
        ${sub && (sub.on || ["halted", "paused"].includes(sub.status))
          ? `<button class="btn" id="cancel-autopay">Cancel autopay</button>
             ${autoInfo.mode === "mock" ? `<button class="btn btn-ghost" id="mock-charge">Simulate next debit (test mode)</button>` : ""}`
          : `<a class="btn btn-primary" href="#/plans">Turn on autopay</a>`}
      </div>`}
      <div class="actions">
        ${me.is_admin ? `<a class="btn" href="#/admin">Admin dashboard</a>` : ""}
        <button class="btn btn-ghost" id="logout">Log out</button>
      </div>
      <h2>Payments</h2>
      ${payments.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Plan</th><th>Amount</th><th>Status</th><th>Payment ID</th></tr></thead>
          <tbody>${payments.map((p) => `
            <tr><td>${formatDate(p.paid_at || p.created_at)}</td><td>${esc(p.label)}</td><td>${rupees(p.amount)}</td>
            <td>${esc(p.status)}</td><td class="mono">${esc(p.payment_id || "—")}</td></tr>`).join("")}
          </tbody></table></div>` : `<p class="hint">No payments yet.</p>`}
    </section>`;
  document.getElementById("logout").addEventListener("click", logout);
  document.getElementById("edit-name").addEventListener("click", async () => {
    const name = prompt("Your name", me.name);
    if (!name || !name.trim() || name.trim() === me.name) return;
    try {
      state.me = (await api("/api/auth/profile", { method: "POST", body: { name } })).user;
      renderAccountArea();
      accountView();
    } catch (err) {
      alert(err.message);
    }
  });
  document.getElementById("cancel-autopay")?.addEventListener("click", async (e) => {
    if (!confirm("Cancel autopay? No more automatic debits. The days you already paid for stay active.")) return;
    e.currentTarget.disabled = true;
    try {
      await api("/api/billing/autopay/cancel", { method: "POST", body: {} });
      accountView();
    } catch (err) {
      alert(err.message);
      e.currentTarget.disabled = false;
    }
  });
  document.getElementById("mock-charge")?.addEventListener("click", async () => {
    await api("/api/billing/autopay/mock-charge", { method: "POST", body: {} });
    accountView();
  });
}

function autopayText(sub) {
  if (!sub) return "Off";
  const map = {
    authenticated: sub.trial ? "On · trial running" : "On · starts soon",
    active: "On",
    pending: "Debit failed, trying again",
    halted: "Stopped: debits kept failing",
    paused: "Paused",
    cancelled: "Cancelled",
    completed: "Completed",
    expired: "Expired",
  };
  return map[sub.status] || sub.status;
}

export async function adminView(message) {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let s;
  let drive;
  try {
    [s, drive] = await Promise.all([api("/api/admin/stats"), api("/api/admin/drive").catch(() => null)]);
  } catch (err) {
    if (!err.redirected) app().innerHTML = `<div class="empty"><h1>Admins only</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  const tile = (label, value) => `<div class="tile"><span class="hint">${label}</span><strong>${value}</strong></div>`;
  app().innerHTML = `
    <section class="account">
      <h1>Admin dashboard</h1>
      <p><a href="#/setup">Setup checklist</a> — what is set up and what is still missing ·
        <a href="#/admin/quality"><b>Quality Check</b></a> — AI script editor, sound &amp; picture checks</p>
      <div class="tiles">
        ${tile("Users", s.users)}
        ${tile("Active passes", s.active_passes)}
        ${tile("Revenue (24h)", `${rupees(s.revenue_24h)} · ${s.paid_24h} paid`)}
        ${tile("Revenue (all time)", `${rupees(s.revenue)} · ${s.paid_count} paid`)}
        ${tile("Autopay on", s.autopay_on)}
        ${tile("Stories", s.stories)}
      </div>
      ${driveSection(drive, message)}
      <h2>Recent payments</h2>
      ${s.recent.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>User</th><th>Plan</th><th>Amount</th><th>Status</th><th>Payment ID</th></tr></thead>
          <tbody>${s.recent.map((p) => `
            <tr><td>${formatDate(p.paid_at || p.created_at)}</td><td>${esc(p.email)}</td><td>${esc(p.label)}</td>
            <td>${rupees(p.amount)}</td><td>${esc(p.status)}</td><td class="mono">${esc(p.payment_id || "—")}</td></tr>`).join("")}
          </tbody></table></div>` : `<p class="hint">No payments yet.</p>`}
    </section>`;
  bindDrive();
}

function driveSection(d, message) {
  if (!d) return "";
  let note = "";
  if (message) {
    let text = message;
    try {
      text = decodeURIComponent(message);
    } catch {}
    const ok = text === "connected" || text.startsWith("Backup saved") || text.startsWith("Moved ");
    note = `<p class="pay-status ${ok ? "ok" : "error"}">${text === "connected" ? "Google Drive is connected ✓" : esc(text)}</p>`;
  }
  const size = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
  if (!d.configured) {
    return `<h2>Google Drive</h2>${note}
      <p class="hint">Save story videos, pictures and daily database backups in your Google Drive. Add the secrets
      <code>GDRIVE_CLIENT_ID</code> and <code>GDRIVE_CLIENT_SECRET</code> first (the same Google client as SmartTrader ERP; see README → Google Drive).</p>`;
  }
  if (!d.connected) {
    return `<h2>Google Drive</h2>${note}
      <p class="hint">Not connected. New story pictures are saved in the database for now.</p>
      <div class="actions"><a class="btn btn-primary" href="/api/admin/drive/connect">Connect Google Drive</a></div>`;
  }
  return `<h2>Google Drive</h2>${note}
    <div class="account-card">
      <div><span class="hint">Account</span><strong class="ok">${esc(d.email || "Connected")}</strong></div>
      <div><span class="hint">Story files in Drive</span><strong>${d.media_files} · ${size(d.media_bytes)}</strong></div>
      <div><span class="hint">Last backup</span><strong>${d.last_backup ? formatDate(d.last_backup) : "Not yet"}</strong></div>
      ${d.not_in_drive ? `<div><span class="hint">Older files not in Drive yet</span><strong id="drive-left">${d.not_in_drive}</strong></div>` : ""}
      <div><span class="hint">Stories without a video</span><strong>${d.stories_without_video || 0}</strong></div>
    </div>
    ${d.last_error ? `<p class="pay-status error">${esc(d.last_error)}</p>` : ""}
    <p class="pay-status" id="drive-status" role="status"></p>
    <div class="actions">
      ${d.folder_url ? `<a class="btn" href="${esc(d.folder_url)}" target="_blank" rel="noopener">Open folder in Drive</a>` : ""}
      ${d.not_in_drive ? `<button class="btn btn-primary" id="drive-move">Move ${d.not_in_drive} older files to Drive</button>` : ""}
      ${d.stories_without_video ? `<button class="btn btn-primary" id="drive-videos">Make ${d.stories_without_video} missing videos</button>` : ""}
      <button class="btn btn-primary" id="import-videos" hidden>Import studio videos</button>
      <button class="btn" id="light-images">Make pictures light (faster app)</button>
      <button class="btn${d.not_in_drive || d.stories_without_video ? "" : " btn-primary"}" id="drive-backup">Back up now</button>
      <button class="btn btn-ghost" id="drive-disconnect">Disconnect</button>
    </div>
    <div id="drive-preview"></div>`;
}

function bindDrive() {
  const statusEl = document.getElementById("drive-status");
  const imp = document.getElementById("import-videos");
  if (imp) {
    api("/api/admin/drive/imports").then(({ imports }) => {
      if (!imports.length) return;
      imp.hidden = false;
      imp.textContent = `Import ${imports.length} studio videos`;
      imp.onclick = async () => {
        imp.disabled = true;
        statusEl.className = "pay-status";
        let n = 0;
        try {
          for (const it of imports) {
            // The server moves one 8 MB piece per call into Google Drive.
            for (let tries = 0; ;) {
              try {
                const r = await api("/api/admin/drive/import-video", { method: "POST", body: { story_id: it.story_id } });
                statusEl.textContent = `${n + 1}/${imports.length} “${it.title}” — ${r.percent}%`;
                if (r.done) break;
              } catch (err) {
                if (++tries > 3) throw err;
              }
            }
            n++;
          }
          statusEl.textContent = `Done: ${n} videos are in the app.`;
        } catch (err) {
          statusEl.className = "pay-status error";
          statusEl.textContent = `${err.message} (${n} done; tap again to continue)`;
          imp.disabled = false;
        }
      };
    }).catch(() => {});
  }
  document.getElementById("light-images")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    statusEl.className = "pay-status";
    try {
      const { images } = await api("/api/admin/heavy-images");
      let n = 0;
      for (const im of images) {
        const k = await lightImage(im.story_id, im.idx, im.image_key);
        if (k !== im.image_key) n++;
        statusEl.textContent = `Made ${n} of ${images.length} pictures light…`;
      }
      statusEl.textContent = images.length ? `Done: ${n} of ${images.length} pictures are now light.` : "All pictures are already light.";
    } catch (err) {
      statusEl.className = "pay-status error";
      statusEl.textContent = err.message;
    }
    btn.disabled = false;
  });
  document.getElementById("drive-move")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    statusEl.className = "pay-status";
    let moved = 0;
    try {
      // The server moves a few files per call; keep calling until none are left.
      for (;;) {
        const r = await api("/api/admin/drive/move", { method: "POST", body: {} });
        moved += r.moved;
        statusEl.textContent = `Moved ${moved} files to Google Drive… ${r.left} left`;
        if (!r.left || !r.moved) break;
      }
      location.hash = `#/admin/${encodeURIComponent(`Moved ${moved} files to Google Drive`)}`;
    } catch (err) {
      statusEl.className = "pay-status error";
      statusEl.textContent = `${err.message} (moved ${moved} so far; you can try again)`;
      btn.disabled = false;
    }
  });
  document.getElementById("drive-videos")?.addEventListener("click", async (e) => {
    // Each story is recorded here (it plays while recording) and saved to Drive, one after another.
    const btn = e.currentTarget;
    btn.disabled = true;
    statusEl.className = "pay-status";
    let done = 0;
    let failed = 0;
    try {
      const { stories } = await api("/api/admin/drive/videos-missing");
      for (const [i, item] of stories.entries()) {
        const label = `Video ${i + 1} of ${stories.length} — “${item.title}”`;
        try {
          const story = await api(`/api/stories/${item.id}`);
          const { saveVideoToDrive } = await import("/player.js");
          await saveVideoToDrive(story, (msg) => { statusEl.textContent = `${label}: ${msg}`; }, document.getElementById("drive-preview"));
          done++;
        } catch (err) {
          failed++;
          console.error(item.id, err);
        }
      }
      location.hash = `#/admin/${encodeURIComponent(`Moved ${done} videos to Google Drive${failed ? ` (${failed} failed)` : ""}`)}`;
    } catch (err) {
      statusEl.className = "pay-status error";
      statusEl.textContent = err.message;
      btn.disabled = false;
    }
  });
  document.getElementById("drive-backup")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    statusEl.className = "pay-status";
    statusEl.textContent = "Backing up…";
    try {
      const r = await api("/api/admin/drive/backup", { method: "POST", body: {} });
      location.hash = `#/admin/${encodeURIComponent(`Backup saved: ${r.file}`)}`;
    } catch (err) {
      statusEl.className = "pay-status error";
      statusEl.textContent = err.message;
      btn.disabled = false;
    }
  });
  document.getElementById("drive-disconnect")?.addEventListener("click", async () => {
    if (!confirm("Disconnect Google Drive? Files already in Drive stay there; new pictures are saved in the database.")) return;
    await api("/api/admin/drive/disconnect", { method: "POST", body: {} });
    location.hash = "#/admin";
  });
}


// ---------- Setup (#/setup): checklist + keys entered right here ----------

const SETUP_STEPS = [
  {
    group: "google",
    title: "1. Google — login with Google + Google Drive",
    how: (o) => `Google Cloud console → your ERP project → <b>APIs &amp; Services → Credentials</b> → the ERP's
      <i>OAuth 2.0 Client ID</i>. Under <b>Authorized redirect URIs</b> add both:
      ${copyRow(`${o}/api/auth/google/callback`)}${copyRow(`${o}/api/admin/drive/callback`)}
      Under <b>Authorized JavaScript origins</b> add (for one-tap sign-up): ${copyRow(o)}
      Save, then copy that client's <b>Client ID</b> and <b>Client secret</b> below.
      On the <b>OAuth consent screen</b> (Audience) the status must be <b>In production</b>.`,
  },
  {
    group: "cashfree",
    title: "2. Cashfree — ₹1 trial + ₹299 autopay (UPI Autopay)",
    how: (o) => `Cashfree dashboard → <b>Payment Gateway → Developers → API Keys</b>: copy the <b>App ID</b> and
      <b>Secret key</b> below (test keys = sandbox, live keys = real money). Subscriptions must be activated on your
      account (raise it from Cashfree's Support form if the Check says so). Under <b>Developers → Whitelisting</b> add
      the domain ${copyRow(location.hostname)} Then <b>Developers → Webhooks → Add</b> (Subscriptions):
      ${copyRow(`${o}/api/billing/cashfree/webhook`)} events: <b>all subscription events</b>.
      Press <b>Check</b>; when it says OK, press <b>Switch payments on</b>.`,
    check: "cashfree",
  },
  {
    group: "razorpay",
    title: "Razorpay (not needed when Cashfree is used)",
    how: (o) => `Razorpay Dashboard → <b>Account &amp; Settings → API Keys → Generate</b>; paste both keys below.
      Subscriptions must be enabled on your account (the check below tells you).
      Then <b>Webhooks → Add new webhook</b>: URL ${copyRow(`${o}/api/billing/webhook`)}
      secret: press <b>Make a webhook secret</b> below and paste it there; events: all <b>subscription.*</b>.`,
    check: "razorpay",
  },
  {
    group: "email",
    title: "3. Email login codes (Resend, free)",
    how: () => `resend.com → <b>Domains → Add domain</b> <code>docbrisk.com</code> → add the DNS records it shows in
      Cloudflare DNS → Verify. Then <b>API Keys → Create</b> (Full access) and paste it below.`,
    check: "resend",
  },
  {
    group: "business",
    title: "4. Business details (Contact / Terms pages; the payment gateway checks them)",
    how: () => "",
  },
  {
    group: "ai",
    title: "5. AI keys — Quality Check agent and studio voices",
    how: () => `Paste any keys you have; each is saved encrypted and can be changed any time.
      <b>Claude</b> (console.anthropic.com → API keys) runs the Quality Check script editor on
      <a href="#/admin/quality">#/admin/quality</a>; without it, <b>Gemini</b> (aistudio.google.com → Get API key) does.
      OpenAI and ElevenLabs are optional, for the studio. Press <b>Check</b> to try them.`,
    check: "ai",
  },
  {
    group: "sms",
    title: "6. Mobile number OTP — optional (SMS is paid)",
    how: () => `Firebase console → your project → Authentication → Phone → Enable; Authorized domains: add
      <code>${esc(location.hostname)}</code>; Project settings → Web app → copy apiKey and projectId.`,
  },
];

function copyRow(text) {
  return `<span class="copy-row"><code>${esc(text)}</code><button type="button" class="btn btn-sm" data-copy="${esc(text)}">Copy</button></span>`;
}

export async function setupView() {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let s;
  let cfg = null;
  let drive = null;
  try {
    s = await api("/api/setup");
    if (state.me?.is_admin) {
      [cfg, drive] = await Promise.all([api("/api/admin/settings"), api("/api/admin/drive").catch(() => null)]);
    }
  } catch (err) {
    if (!err.redirected) app().innerHTML = `<div class="empty"><h1>Setup</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  const origin = location.origin;
  const groups = [...new Set(s.items.map((i) => i.group))];
  const row = (i) => `
    <li class="check ${i.done ? "ok" : i.optional ? "opt" : "todo"}">
      <span class="mark" aria-hidden="true">${i.done ? "✓" : i.optional ? "–" : "✗"}</span>
      <div>
        <strong>${esc(i.label)}</strong>${i.optional && !i.done ? ` <span class="hint small">(optional)</span>` : ""}
        ${i.done ? "" : `<div class="hint small">Missing: ${i.missing.map((m) => `<code>${esc(m)}</code>`).join(", ")}</div>`}
      </div>
    </li>`;
  const field = (f) => `
    <div class="field">
      <label for="cfg-${f.name}">${esc(f.label)}</label>
      ${f.source === "cloudflare"
        ? `<input id="cfg-${f.name}" value="${f.secret ? `set in Cloudflare ${esc(f.hint || "")}` : esc(f.value)}" disabled>`
        : `<input id="cfg-${f.name}" name="${f.name}" ${f.secret ? `type="password" autocomplete="off" placeholder="${f.set ? `saved ${esc(f.hint || "")} — type to replace` : ""}"` : `value="${esc(f.value)}"`}
             spellcheck="false" autocapitalize="off">`}
    </div>`;
  const paused = cfg.fields.find((f) => f.name === "PAYMENTS_PAUSED");
  const payToggle = () => !paused ? "" : paused.source === "cloudflare"
    ? `<p class="pay-status">Payments are paused by <code>PAYMENTS_PAUSED</code> in Cloudflare. When Cashfree is ready
        (Check says OK): Cloudflare dashboard → Workers &amp; Pages → sapnareel → Settings → Variables and Secrets →
        delete <code>PAYMENTS_PAUSED</code>, come back here and press <b>Switch payments on</b>.</p>`
    : `<p class="pay-switch">Payments: <strong class="${paused.set ? "" : "ok"}">${paused.set ? "paused (Premium shows “coming soon”)" : "ON"}</strong>
        <button type="button" class="btn btn-sm ${paused.set ? "btn-primary" : ""}" data-pay-toggle="${paused.set ? "" : "1"}">${paused.set ? "Switch payments on" : "Pause payments"}</button></p>`;
  const stepCard = (step) => {
    const fields = cfg.fields.filter((f) => f.group === step.group);
    const how = step.how(origin);
    return `
      <form class="setup-step" data-group="${step.group}">
        <h3>${step.title} ${fields.every((f) => f.set) ? `<span class="pill ok">done</span>` : ""}</h3>
        ${how ? `<p class="hint small">${how}</p>` : ""}
        ${fields.map(field).join("")}
        ${step.group === "cashfree" ? payToggle() : ""}
        ${step.group === "razorpay" && !fields.find((f) => f.name === "RAZORPAY_WEBHOOK_SECRET").source?.startsWith("cloud")
          ? `<p><button type="button" class="btn btn-sm" data-webhook>Make a webhook secret</button> <span class="hint small" data-webhook-out></span></p>` : ""}
        <p class="pay-status" role="status" data-out></p>
        <div class="actions">
          <button class="btn btn-primary" type="submit">Save</button>
          ${step.check ? `<button class="btn" type="button" data-check="${step.check}">Check</button>` : ""}
          ${step.group === "google" && drive?.configured && !drive.connected ? `<a class="btn" href="/api/admin/drive/connect">Connect Google Drive</a>` : ""}
          ${step.group === "google" && drive?.connected ? `<span class="pill ok">Drive connected: ${esc(drive.email || "")}</span>` : ""}
        </div>
      </form>`;
  };

  app().innerHTML = `
    <section class="account setup">
      <h1>Setup</h1>
      <p class="hint">${s.ready ? "Everything needed is in place. 🎉" : "Fill the steps below. Keys are saved encrypted in your own database and never shown again."}</p>
      ${groups.map((g) => `<h2>${esc(g)}</h2><ul class="checklist">${s.items.filter((i) => i.group === g).map(row).join("")}</ul>`).join("")}
      ${cfg ? `<h2>Enter keys</h2>${cfg.can_save ? SETUP_STEPS.map(stepCard).join("") : `<p class="pay-status error">SESSION_SECRET is missing in Cloudflare, so keys can't be saved safely.</p>`}`
        : `<p class="pay-status">Log in as the admin (ADMIN_EMAILS) to enter keys here.</p>`}
      <p><a class="btn" href="#/admin">Admin dashboard</a></p>
    </section>`;

  const root = app();
  root.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = "Copied";
    } catch {
      b.textContent = "Select & copy";
    }
    setTimeout(() => (b.textContent = "Copy"), 1500);
  }));
  root.querySelectorAll("form.setup-step").forEach((form) => {
    const out = form.querySelector("[data-out]");
    const say = (msg, ok) => {
      out.textContent = msg;
      out.className = `pay-status ${ok === true ? "ok" : ok === false ? "error" : ""}`;
    };
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = {};
      form.querySelectorAll("input[name]").forEach((i) => {
        // Empty secret boxes mean "keep the saved one"; empty plain boxes clear the value.
        if (i.type === "password" && !i.value) return;
        body[i.name] = i.value;
      });
      say("Saving…");
      try {
        await api("/api/admin/settings", { method: "POST", body });
        await refreshConfig();
        setupView();
      } catch (err) {
        say(err.message, false);
      }
    });
    form.querySelector("[data-pay-toggle]")?.addEventListener("click", async (e) => {
      const on = e.currentTarget.dataset.payToggle === "";
      if (on && !confirm("Switch payments on? Viewers will see the ₹1 trial and autopay. Do this only after Check says OK.")) return;
      say("Saving…");
      try {
        await api("/api/admin/settings", { method: "POST", body: { PAYMENTS_PAUSED: on ? "" : "1" } });
        await refreshConfig();
        setupView();
      } catch (err) {
        say(err.message, false);
      }
    });
    form.querySelector("[data-check]")?.addEventListener("click", async (e) => {
      say("Checking…");
      try {
        const r = await api("/api/admin/settings/check", { method: "POST", body: { what: e.currentTarget.dataset.check } });
        say(r.message, r.ok);
      } catch (err) {
        say(err.message, false);
      }
    });
    form.querySelector("[data-webhook]")?.addEventListener("click", async (e) => {
      const target = form.querySelector("[data-webhook-out]");
      if (!confirm("Make a new webhook secret? If Razorpay already has an older one, paste this new one there too.")) return;
      try {
        const r = await api("/api/admin/settings/webhook-secret", { method: "POST", body: {} });
        target.innerHTML = `Paste this in Razorpay (shown only now): ${copyRow(r.secret)}`;
        target.querySelector("[data-copy]").addEventListener("click", (ev) => navigator.clipboard.writeText(r.secret).then(() => (ev.currentTarget.textContent = "Copied")).catch(() => {}));
        e.currentTarget.hidden = true;
      } catch (err) {
        say(err.message, false);
      }
    });
  });
}

/** Re-reads /api/config after keys change (login buttons, payments, Drive). */
async function refreshConfig() {
  try {
    Object.assign(state.config, await api("/api/config"));
  } catch {}
}
