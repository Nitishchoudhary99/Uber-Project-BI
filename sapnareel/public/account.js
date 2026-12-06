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
    link.title = state.me.email;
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
  const signup = mode === "signup";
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
          ? `Already have an account? <a href="#/login">Log in</a>`
          : `New here? <a href="#/signup">Create an account</a> · <a href="#/forgot">Forgot password?</a>`}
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
      state.me = out.user;
      renderAccountArea();
      updateBanner();
      // New accounts go straight to the plans; others back to where they were.
      if (signup && !state.me.has_access) location.hash = "#/plans";
      else returnToNext();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  form.querySelector("input").focus();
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
        <div><span class="hint">Email</span><strong>${esc(me.email)}</strong></div>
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
