// Login / signup / password reset, plans + Razorpay checkout, account and admin pages.
import { state, api, app, esc, rupees, formatDate, timeLeft, goAfter, returnToNext, sleep } from "/lib.js";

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
    parts.push(`Autopay could not debit ₹${auto.price}. Razorpay will retry; you can also <a href="#/plans">pay once</a> to keep watching.`);
  } else if (me && !me.is_admin && !(auto && auto.on)) {
    const left = me.access_until - Date.now();
    if (left > 0 && left < 2 * 864e5) {
      parts.push(`Your pass ends in ${timeLeft(me.access_until)}. <a href="#/plans">Extend 15 days for ₹299</a>`);
    } else if (left <= 0 && me.trial_used) {
      parts.push(`Your pass has ended. <a href="#/plans">Continue with ₹299 for 15 days</a>`);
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
      <p class="hint">${signup ? "Start with a 1-day trial for just ₹1." : "Log in to watch and create stories."}</p>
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
  const [data, auto] = await Promise.all([api("/api/billing/plans"), api("/api/billing/autopay")]);
  if (data.user) state.me = data.user;
  state.autopay = auto.subscription;
  const me = state.me;
  const byId = Object.fromEntries(data.plans.map((p) => [p.id, p]));
  const active = me && me.has_access && !me.is_admin;
  const statusLine = !me
    ? ""
    : me.is_admin
      ? `<p class="pass-status ok">You are an admin: full access, no pass needed.</p>`
      : active
        ? `<p class="pass-status ok">Your pass is active until <strong>${formatDate(me.access_until)}</strong> (${timeLeft(me.access_until)} left). Buying now adds 15 more days.</p>`
        : me.trial_used
          ? `<p class="pass-status">Your pass has ended. Continue with the 15-day pass.</p>`
          : "";
  const trial = byId.trial;
  const pass = byId.pass15;
  app().innerHTML = `
    <section class="plans">
      <h1>Choose your pass</h1>
      <p class="hint">Watch every story, create up to ${state.config.daily_limit || 5} AI stories a day, download them as videos.</p>
      ${statusLine}
      <div class="plan-grid">
        ${autopayCard(auto)}
        <article class="plan ${trial.available ? "" : "used"}">
          <span class="tag">Try once</span>
          <h2>${rupees(trial.price)}</h2>
          <p class="per">for ${trial.days} day</p>
          <ul><li>Full access for 24 hours</li><li>Once per account</li></ul>
          <button class="btn btn-primary btn-block" data-plan="trial" ${trial.available ? "" : "disabled"}>
            ${trial.available ? `Start trial for ${rupees(trial.price)}` : "Trial already used"}
          </button>
        </article>
        <article class="plan">
          <span class="tag">Pay once</span>
          <h2>${rupees(pass.price)}</h2>
          <p class="per">for ${pass.days} days · about ${rupees(Math.round(pass.price / pass.days))}/day</p>
          <ul><li>Unlimited watching</li><li>Create stories every day</li><li>Leftover days are never lost</li></ul>
          <button class="btn btn-primary btn-block" data-plan="pass15">${active ? "Add 15 days" : `Get ${pass.days} days for ${rupees(pass.price)}`}</button>
        </article>
      </div>
      <p class="pay-status" id="pay-status" role="status"></p>
      <p class="hint small">Secure payment by Razorpay: UPI, cards, netbanking and wallets. Autopay renews every 15 days until you cancel (one tap on your account page). One-time passes never auto-debit.</p>
    </section>`;
  app().querySelectorAll("[data-plan]").forEach((btn) => {
    btn.addEventListener("click", () => buy(btn.dataset.plan, btn));
  });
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
      <span class="tag">Recommended · Autopay</span>
      <h2>${trial ? `${rupees(auto.trial_price)}<small> today</small>` : rupees(auto.price)}</h2>
      <p class="per">${trial ? `then ${rupees(auto.price)} every ${auto.days} days` : `every ${auto.days} days, automatically`}</p>
      <ul>
        ${trial ? `<li>1-day trial now, first ${rupees(auto.price)} after 24 hours</li>` : `<li>Starts when your current pass ends</li>`}
        <li>Never miss a day: renews by itself</li>
        <li>UPI Autopay, cards or e-mandate</li>
        <li>Cancel any time in one tap</li>
      </ul>
      <button class="btn btn-primary btn-block" data-autopay>${trial ? `Start ₹1 trial with autopay` : "Turn on autopay"}</button>
    </article>`;
}

async function startAutopay(button) {
  const statusEl = document.getElementById("pay-status");
  if (!state.me) return goAfter("#/login");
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

async function buy(planId, button) {
  const statusEl = document.getElementById("pay-status");
  if (!state.me) return goAfter("#/login");
  button.disabled = true;
  statusEl.className = "pay-status";
  statusEl.textContent = "Starting payment…";
  try {
    const order = await api("/api/billing/start", { method: "POST", body: { plan: planId } });
    let result;
    if (order.mode === "mock") {
      if (!confirm(`Test mode: pretend to pay ${rupees(order.amount / 100)} for "${order.description}"?`)) {
        statusEl.textContent = "Payment cancelled.";
        return;
      }
      result = await api("/api/billing/mock-pay", { method: "POST", body: { ref: order.ref } });
    } else {
      await loadRazorpay();
      const resp = await new Promise((resolve) => {
        const rz = new window.Razorpay({
          key: order.key_id,
          amount: order.amount,
          currency: order.currency,
          name: order.name,
          description: order.description,
          order_id: order.order_id || undefined,
          prefill: order.prefill,
          notes: order.notes,
          theme: { color: "#e0237f" },
          handler: (r) => resolve(r),
          modal: { ondismiss: () => resolve(null) },
        });
        rz.on("payment.failed", (r) => {
          statusEl.className = "pay-status error";
          statusEl.textContent = `Payment failed: ${r.error?.description || "please try again"}.`;
        });
        rz.open();
      });
      if (!resp) {
        statusEl.textContent = "Payment cancelled.";
        return;
      }
      statusEl.textContent = "Confirming your payment…";
      result = order.mode === "order"
        ? await api("/api/billing/verify", { method: "POST", body: resp })
        : await waitForPaid(order.ref);
    }
    paymentDone(result, statusEl);
  } catch (err) {
    if (err.redirected) return;
    statusEl.className = "pay-status error";
    statusEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// Webhook way: Razorpay tells the server, the page waits for it.
async function waitForPaid(ref) {
  for (let i = 0; i < 45; i++) {
    const r = await api(`/api/billing/status?ref=${encodeURIComponent(ref)}`);
    if (r.status !== "created") return r;
    await sleep(2000);
  }
  return { status: "pending" };
}

function paymentDone(result, statusEl) {
  if (result.status === "paid") {
    state.me = result.user;
    renderAccountArea();
    updateBanner();
    statusEl.className = "pay-status ok";
    statusEl.textContent = `Payment successful! Your pass is active until ${formatDate(state.me.access_until)}.`;
    setTimeout(returnToNext, 1800);
  } else if (result.status === "pending") {
    statusEl.className = "pay-status";
    statusEl.textContent = "Payment received. Your pass will switch on within a few minutes; refresh this page then.";
  } else {
    statusEl.className = "pay-status error";
    statusEl.textContent = `We couldn't match this payment (${result.status}). Please contact support with payment ID ${result.payment_id || "—"}.`;
  }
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
          : `<a class="btn" href="#/plans">Turn on autopay</a>`}
      </div>`}
      <h2>Pass</h2>
      <div class="actions">
        <a class="btn btn-primary" href="#/plans">${me.has_access ? "Add 15 days" : "Choose a pass"}</a>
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

export async function adminView() {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let s;
  try {
    s = await api("/api/admin/stats");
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
      <h2>Recent payments</h2>
      ${s.recent.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>User</th><th>Plan</th><th>Amount</th><th>Status</th><th>Payment ID</th></tr></thead>
          <tbody>${s.recent.map((p) => `
            <tr><td>${formatDate(p.paid_at || p.created_at)}</td><td>${esc(p.email)}</td><td>${esc(p.label)}</td>
            <td>${rupees(p.amount)}</td><td>${esc(p.status)}</td><td class="mono">${esc(p.payment_id || "—")}</td></tr>`).join("")}
          </tbody></table></div>` : `<p class="hint">No payments yet.</p>`}
    </section>`;
}
