// Login / signup / password reset, plans + Razorpay checkout, account and admin pages.
import { state, api, app, esc, rupees, formatDate, timeLeft, goAfter, returnToNext } from "/lib.js";

export async function refreshMe() {
  try {
    state.me = (await api("/api/auth/me")).user;
    state.autopay = state.me ? (await api("/api/billing/autopay")).subscription : null;
  } catch {
    /* offline: keep what we had */
  }
  renderAccountArea();
  updateBanner();
}

export function renderAccountArea() {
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
    parts.push(`Autopay could not debit ₹${auto.price}. Razorpay will retry it. Please keep enough balance in your UPI / bank account.`);
  } else if (me && !me.is_admin && !(auto && auto.on)) {
    const left = me.access_until - Date.now();
    if (left > 0 && left < 2 * 864e5) {
      parts.push(`Your pass ends in ${timeLeft(me.access_until)}. <a href="#/plans">Turn on autopay</a> to keep watching.`);
    } else if (left <= 0 && me.trial_used) {
      parts.push(`Your pass has ended. <a href="#/plans">Turn on autopay (₹299 / 15 days)</a>`);
    }
  }
  banner.hidden = parts.length === 0;
  banner.innerHTML = parts.join(" · ");
}

// ---------- Login / signup ----------

export function authView(mode) {
  if (state.me) return returnToNext();
  if (state.config.firebase && !mode.endsWith("-email")) return phoneView(mode);
  const signup = mode.startsWith("signup");
  app().innerHTML = `
    <section class="auth">
      <h1>${signup ? "Create your account" : "Welcome back"}</h1>
      <p class="hint">${signup ? "₹1 for a 1-day trial, then ₹299 every 15 days by autopay. Cancel any time." : "Log in to watch and create stories."}</p>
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
          ? `Already have an account? <a href="#/login${state.config.firebase ? "-email" : ""}">Log in</a>`
          : `New here? <a href="#/signup${state.config.firebase ? "-email" : ""}">Create an account</a> · <a href="#/forgot">Forgot password?</a>`}
        ${state.config.firebase ? `<br><a href="#/login">Use mobile number + OTP instead</a>` : ""}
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
  if (isNew && !state.me.has_access) location.hash = "#/plans";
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
      <p class="hint">${signup ? "₹1 for a 1-day trial, then ₹299 every 15 days by autopay. Cancel any time." : "Log in with your mobile number."}</p>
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
      <form id="name-form" novalidate hidden>
        <div class="field"><label for="name">Your name</label><input id="name" autocomplete="name" maxlength="80" required></div>
        <p class="form-error" id="name-error" role="alert" hidden></p>
        <button class="btn btn-primary btn-block" type="submit">Continue</button>
      </form>
      <div id="recaptcha"></div>
      <p class="auth-switch" id="email-link"><a href="#/${signup ? "signup" : "login"}-email">Use email and password instead</a></p>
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

  const finish = async (name) => {
    const out = await api("/api/auth/phone", { method: "POST", body: { id_token: idToken, ...(name ? { name } : {}) } });
    if (out.need_name) {
      $("otp-form").hidden = true;
      $("email-link").hidden = true;
      $("name-form").hidden = false;
      $("name").focus();
      return;
    }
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
  $("name-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return showError("name-error", "Please enter your name.");
    try {
      await finish(name);
    } catch (err) {
      showError("name-error", err.message);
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

export async function plansView() {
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
      <h1>${auto.trial_eligible ? "Start for ₹1" : "SapnaReel autopay"}</h1>
      <p class="hint">Watch every story, create up to ${state.config.daily_limit || 5} AI stories a day, download them as videos.</p>
      ${statusLine}
      <div class="plan-grid">
        ${auto.mode === "off" ? `<article class="plan"><h2>Coming soon</h2><p class="per">Payments are not set up yet. Please try again later.</p></article>` : autopayCard(auto)}
      </div>
      <p class="pay-status" id="pay-status" role="status"></p>
      <p class="hint small">Secure payment by Razorpay: UPI Autopay, cards or e-mandate. ${rupees(auto.price)} is debited automatically every ${auto.days} days until you cancel (one tap on your account page). Days you have paid for stay active after cancelling. <a href="#/terms">Terms</a> · <a href="#/refund">Refunds</a></p>
    </section>`;
  app().querySelector("[data-autopay]")?.addEventListener("click", (e) => startAutopay(e.currentTarget));
}

function autopayCard(auto) {
  if (auto.mode === "off") return "";
  const sub = auto.subscription;
  if (sub && sub.on) {
    return `
      <article class="plan best">
        <span class="tag">Autopay is on ✓</span>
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
        <li>UPI Autopay, cards or e-mandate</li>
        <li>Cancel any time in one tap</li>
      </ul>
      <button class="btn btn-primary btn-block" data-autopay>${trial ? `Start ₹1 trial` : `Turn on autopay · ${rupees(auto.price)}/${auto.days} days`}</button>
    </article>`;
}

async function startAutopay(button) {
  const statusEl = document.getElementById("pay-status");
  if (!state.me) return goAfter("#/signup");
  button.disabled = true;
  statusEl.className = "pay-status";
  statusEl.textContent = "Setting up autopay…";
  try {
    const sub = await api("/api/billing/autopay/start", { method: "POST", body: {} });
    let result;
    if (sub.mode === "mock") {
      if (!confirm(`Test mode: pretend to approve autopay (${sub.description})?`)) {
        statusEl.textContent = "Autopay cancelled.";
        return;
      }
      result = await api("/api/billing/autopay/mock-auth", { method: "POST", body: { ref: sub.ref } });
    } else {
      await loadRazorpay();
      const resp = await new Promise((resolve) => {
        const rz = new window.Razorpay({
          key: sub.key_id,
          subscription_id: sub.subscription_id,
          name: sub.name,
          description: sub.description,
          prefill: sub.prefill,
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

function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load Razorpay. Check your internet connection."));
    document.head.appendChild(s);
  });
}

// ---------- Account ----------

export async function accountView() {
  if (!state.me) return goAfter("#/login");
  app().innerHTML = `<p class="hint">Loading…</p>`;
  await refreshMe();
  const me = state.me;
  if (!me) return goAfter("#/login");
  const [payments, autoInfo] = await Promise.all([
    api("/api/billing/history").catch(() => []),
    api("/api/billing/autopay").catch(() => ({ mode: "off" })),
  ]);
  const sub = autoInfo.subscription;
  state.autopay = sub;
  const passText = me.is_admin
    ? "Admin: full access"
    : me.has_access
      ? `Active until ${formatDate(me.access_until)} (${timeLeft(me.access_until)} left)`
      : me.trial_used ? "Ended" : "No pass yet";
  app().innerHTML = `
    <section class="account">
      <h1>Your account</h1>
      <div class="account-card">
        <div><span class="hint">Name</span><strong>${esc(me.name)}</strong></div>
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
    pending: "Debit failed, Razorpay is retrying",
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
    const ok = text === "connected" || text.startsWith("Backup saved");
    note = `<p class="pay-status ${ok ? "ok" : "error"}">${text === "connected" ? "Google Drive is connected ✓" : esc(text)}</p>`;
  }
  const size = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
  if (!d.configured) {
    return `<h2>Google Drive</h2>${note}
      <p class="hint">Save story pictures and daily database backups in your Google Drive. Add the secrets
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
    </div>
    ${d.last_error ? `<p class="pay-status error">${esc(d.last_error)}</p>` : ""}
    <p class="pay-status" id="drive-status" role="status"></p>
    <div class="actions">
      ${d.folder_url ? `<a class="btn" href="${esc(d.folder_url)}" target="_blank" rel="noopener">Open folder in Drive</a>` : ""}
      <button class="btn btn-primary" id="drive-backup">Back up now</button>
      <button class="btn btn-ghost" id="drive-disconnect">Disconnect</button>
    </div>`;
}

function bindDrive() {
  const statusEl = document.getElementById("drive-status");
  document.getElementById("drive-backup")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    statusEl.className = "pay-status";
    statusEl.textContent = "Backing up…";
    try {
      const r = await api("/api/admin/drive/backup", { method: "POST", body: {} });
      location.hash = `#/admin/${encodeURIComponent(`Backup saved: ${r.file}`)}`;
    } catch (err) {
      statusEl.className = "pay-status error";
      statusEl.textContent = err.message;
      e.currentTarget.disabled = false;
    }
  });
  document.getElementById("drive-disconnect")?.addEventListener("click", async () => {
    if (!confirm("Disconnect Google Drive? Files already in Drive stay there; new pictures are saved in the database.")) return;
    await api("/api/admin/drive/disconnect", { method: "POST", body: {} });
    location.hash = "#/admin";
  });
}
