// Autopay: Razorpay Subscriptions (UPI Autopay / card / e-mandate).
//
//   New user:  pays Rs 1 today (an "addon" taken with the mandate authorisation) = 1-day trial,
//              then Rs 299 is debited automatically every 15 days, starting when the trial ends.
//   Trial already used: Rs 299 every 15 days, starting now (or when the current pass ends).
//   Cancel any time; days already paid for are kept.
//
//   GET  /api/billing/autopay          autopay status for the logged-in user
//   POST /api/billing/autopay/start    creates the Razorpay subscription, the page opens Checkout
//   POST /api/billing/autopay/verify   checks the Checkout signature, switches the trial / pass on
//   POST /api/billing/autopay/cancel   stops future debits
//   Webhook (via billing.js):          subscription.* events -> status + every successful charge
//
// Needs RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET, and Subscriptions enabled on the Razorpay account.
// The Razorpay plan (daily, interval 15, Rs 299) is created automatically the first time, or set
// RAZORPAY_PLAN_ID to use one made in the dashboard.
//
// Every charge is credited exactly once, keyed by Razorpay's payment id, whichever way it arrives
// first (Checkout, webhook, or the invoice check that runs on webhooks and on the account page).

import { json, httpError, isMock, randomHex, hmacHex, sameText, rateLimit, readJson } from "./util.js";
import { requireUser, currentUser, userOut } from "./auth.js";
import { PRODUCT, PLANS, DAY_MS, extendAccess, rzpApi } from "./access.js";

const TRIAL_PAISE = PLANS.trial.paise;
const PASS_PAISE = PLANS.pass15.paise;
const PASS_DAYS = PLANS.pass15.days;
const TOTAL_CYCLES = 100; // about 4 years of 15-day cycles; the customer can cancel any time
const LIVE = ["authenticated", "active", "pending"]; // autopay counts as "on"
const SYNC_EVERY_MS = 60_000;

export function autopayMode(env) {
  if (env.PAYMENTS_PAUSED === "1") return "off"; // e.g. while Razorpay onboarding is pending
  if (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) return "razorpay";
  if (isMock(env)) return "mock";
  return "off";
}

export async function routeAutopay(request, env, path) {
  const m = request.method;
  if (m === "GET" && path === "/api/billing/autopay") return info(request, env);
  if (m === "POST" && path === "/api/billing/autopay/start") return start(request, env);
  if (m === "POST" && path === "/api/billing/autopay/verify") return verify(request, env);
  if (m === "POST" && path === "/api/billing/autopay/cancel") return cancel(request, env);
  if (m === "POST" && path === "/api/billing/autopay/mock-auth") return mockAuth(request, env);
  if (m === "POST" && path === "/api/billing/autopay/mock-charge") return mockCharge(request, env);
  throw httpError(404, "Not found");
}

// ---------- Routes ----------

async function info(request, env) {
  const user = await currentUser(env, request);
  let sub = user ? await latestSub(env, user.id) : null;
  if (sub) sub = await sync(env, sub, false).catch(() => sub);
  return json({
    mode: autopayMode(env),
    trial_eligible: !user || !user.trial_used,
    trial_price: TRIAL_PAISE / 100,
    price: PASS_PAISE / 100,
    days: PASS_DAYS,
    subscription: subOut(sub),
    user: userOut(env, user ? await freshUser(env, user.id) : null),
  });
}

async function start(request, env) {
  const user = await requireUser(env, request);
  const mode = autopayMode(env);
  if (mode === "off") throw httpError(503, "Payments are not set up yet. Please try again later.");
  await rateLimit(env, `autopay-start:${user.id}`, 10, 3600);
  const existing = await latestSub(env, user.id);
  if (existing && LIVE.includes(existing.status)) throw httpError(409, "Autopay is already on for your account.");

  const now = Date.now();
  const trial = !user.trial_used;
  // With a trial, the first Rs 299 is debited when the trial ends. Without one, debits start
  // when the current pass ends, or right away if there is none.
  let startAt = null;
  if (trial) startAt = Math.max(now + DAY_MS, user.access_until);
  else if (user.access_until > now + 15 * 60e3) startAt = user.access_until;

  const ref = randomHex(16);
  const notes = { product: PRODUCT, ref, user: String(user.id), kind: "autopay" };
  let rzpId;
  if (mode === "razorpay") {
    const body = { plan_id: await planId(env), total_count: TOTAL_CYCLES, quantity: 1, customer_notify: 1, notes };
    if (startAt) body.start_at = Math.floor(startAt / 1000);
    if (trial) body.addons = [{ item: { name: "KahaniTV 1-day trial", amount: TRIAL_PAISE, currency: "INR" } }];
    const r = await rzpApi(env, "POST", "/subscriptions", body);
    if (!r.ok || !r.data?.id) {
      console.error("Razorpay subscription create failed", r.status, JSON.stringify(r.data?.error || {}));
      await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('rzp_last_error', ?)")
        .bind(JSON.stringify({ at: Date.now(), step: "subscription create", status: r.status, error: r.data?.error || r.data || null }).slice(0, 2000)).run();
      const why = r.data?.error?.description;
      throw httpError(502, why ? `Razorpay: ${why}` : `Autopay could not be started (Razorpay ${r.status}). Please try again.`);
    }
    rzpId = r.data.id;
  } else {
    rzpId = `sub_mock${randomHex(6)}`;
  }

  await env.DB.prepare(
    `INSERT INTO subscriptions (ref, user_id, rzp_id, trial, status, start_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'created', ?, ?, ?)`
  ).bind(ref, user.id, rzpId, trial ? 1 : 0, startAt, now, now).run();

  return json({
    mode,
    ref,
    subscription_id: rzpId,
    key_id: env.RAZORPAY_KEY_ID || null,
    name: "KahaniTV",
    description: trial ? "₹1 today, then ₹299 every 15 days" : "₹299 every 15 days",
    trial,
    start_at: startAt,
    notes,
    prefill: { name: user.name, ...(user.email ? { email: user.email } : {}), ...(user.phone ? { contact: user.phone } : {}) },
  });
}

async function verify(request, env) {
  if (autopayMode(env) !== "razorpay") throw httpError(400, "Autopay is not set up.");
  const user = await requireUser(env, request);
  const b = await readJson(request);
  const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE ref = ? AND user_id = ?")
    .bind(String(b.ref || ""), user.id).first();
  if (!sub) throw httpError(404, "Autopay request not found.");
  const payId = String(b.razorpay_payment_id || "");
  const sig = String(b.razorpay_signature || "").toLowerCase();
  if (!/^pay_[A-Za-z0-9]+$/.test(payId)) throw httpError(400, "The payment details are incomplete.");
  // Razorpay signs payment_id|subscription_id; the subscription id comes from our own records.
  if (!sameText(await hmacHex(env.RAZORPAY_KEY_SECRET, `${payId}|${sub.rzp_id}`), sig)) {
    throw httpError(400, `Autopay could not be confirmed. If money was deducted, contact us with payment ID ${payId}.`);
  }
  let fresh = await setStatus(env, sub, sub.start_at && sub.start_at > Date.now() ? "authenticated" : "active");
  // The amount decides what this first payment buys (Rs 1 trial, Rs 299, or only a mandate check).
  // If Razorpay cannot be asked right now, the webhook / invoice check credits it a little later.
  const p = await rzpApi(env, "GET", `/payments/${payId}`).catch(() => null);
  if (p?.ok) await grant(env, fresh, payId, p.data.amount, p.data.status);
  fresh = await sync(env, fresh, true).catch(() => fresh);
  return json(await out(env, user.id));
}

async function cancel(request, env) {
  const user = await requireUser(env, request);
  const sub = await env.DB.prepare(
    `SELECT * FROM subscriptions WHERE user_id = ? AND status IN ('authenticated', 'active', 'pending', 'halted', 'paused')
     ORDER BY id DESC LIMIT 1`
  ).bind(user.id).first();
  if (!sub) throw httpError(404, "Autopay is not on.");
  if (autopayMode(env) === "razorpay" && !sub.rzp_id.startsWith("sub_mock")) {
    const r = await rzpApi(env, "POST", `/subscriptions/${sub.rzp_id}/cancel`, { cancel_at_cycle_end: 0 });
    if (r.ok && r.data?.id) await applyEntity(env, sub, r.data);
    else {
      // Already cancelled at Razorpay? Then just record it.
      const s = await rzpApi(env, "GET", `/subscriptions/${sub.rzp_id}`);
      if (!(s.ok && ["cancelled", "completed", "expired"].includes(s.data?.status))) {
        throw httpError(502, "Autopay could not be cancelled right now. Please try again.");
      }
      await applyEntity(env, sub, s.data);
    }
  }
  await env.DB.prepare("UPDATE subscriptions SET status = 'cancelled', ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ?")
    .bind(Date.now(), Date.now(), sub.id).run();
  return json(await out(env, user.id));
}

// ---------- Test mode (MOCK_AI=1, no Razorpay keys) ----------

async function mockAuth(request, env) {
  if (autopayMode(env) !== "mock") throw httpError(404, "Not found");
  const user = await requireUser(env, request);
  const b = await readJson(request);
  const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE ref = ? AND user_id = ?").bind(String(b.ref || ""), user.id).first();
  if (!sub) throw httpError(404, "Autopay request not found.");
  const future = sub.start_at && sub.start_at > Date.now();
  const fresh = await setStatus(env, sub, future ? "authenticated" : "active", future ? sub.start_at : Date.now() + PASS_DAYS * DAY_MS);
  if (sub.trial) await grant(env, fresh, `pay_mock${randomHex(6)}`, TRIAL_PAISE, "captured");
  else if (!future) await grant(env, fresh, `pay_mock${randomHex(6)}`, PASS_PAISE, "captured");
  return json(await out(env, user.id));
}

// Simulates Razorpay debiting the next Rs 299.
async function mockCharge(request, env) {
  if (autopayMode(env) !== "mock") throw httpError(404, "Not found");
  const user = await requireUser(env, request);
  const sub = await latestSub(env, user.id);
  if (!sub || !LIVE.includes(sub.status)) throw httpError(404, "Autopay is not on.");
  const fresh = await setStatus(env, sub, "active", Date.now() + PASS_DAYS * DAY_MS);
  await grant(env, fresh, `pay_mock${randomHex(6)}`, PASS_PAISE, "captured");
  return json(await out(env, user.id));
}

// ---------- Webhook (called from billing.js for subscription.* events) ----------

export async function handleSubscriptionEvent(env, ev) {
  const e = ev?.payload?.subscription?.entity;
  if (!e?.id) return { ok: true, ignored: "no subscription" };
  if ((e.notes || {}).product !== PRODUCT) return { ok: true, ignored: "another product" };
  let sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE rzp_id = ?").bind(e.id).first();
  if (!sub) return { ok: true, ignored: "unknown subscription" };
  sub = await applyEntity(env, sub, e);
  const pay = ev.payload?.payment?.entity;
  if (pay?.id && pay.amount) await grant(env, sub, pay.id, pay.amount, pay.status);
  // Invoices are the record of every debit; checking them heals anything the event did not carry.
  sub = await sync(env, sub, true).catch(() => sub);
  return { ok: true, status: sub.status };
}

// ---------- Internals ----------

async function planId(env) {
  if (env.RAZORPAY_PLAN_ID) return env.RAZORPAY_PLAN_ID;
  // One plan per price, so changing PLANS.pass15 makes a new Razorpay plan automatically.
  const key = `rzp_plan_${PASS_PAISE}_${PASS_DAYS}d`;
  const row = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(key).first();
  if (row) return row.v;
  const r = await rzpApi(env, "POST", "/plans", {
    period: "daily",
    interval: PASS_DAYS, // Razorpay allows daily plans from 7 days up
    item: { name: "KahaniTV 15-day pass", amount: PASS_PAISE, currency: "INR", description: "Auto-renewing 15-day pass" },
    notes: { product: PRODUCT },
  });
  if (!r.ok || !r.data?.id) {
    console.error("Razorpay plan create failed", r.status, JSON.stringify(r.data?.error || {}));
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('rzp_last_error', ?)")
      .bind(JSON.stringify({ at: Date.now(), step: "plan create", status: r.status, error: r.data?.error || r.data || null }).slice(0, 2000)).run();
    const why = r.data?.error?.description;
    throw httpError(502, why ? `Razorpay: ${why}` : `Autopay could not be set up (Razorpay ${r.status}). Please try again.`);
  }
  await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)").bind(key, r.data.id).run();
  return (await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(key).first()).v;
}

/** Credits one Razorpay payment, once. Rs 299 = 15 days; the Rs 1 trial addon = 1 day; anything else
 *  (e.g. a refundable mandate check) is recorded without adding days. Returns true if days were added. */
async function grant(env, sub, paymentId, amount, status) {
  if (!paymentId || (status && !["captured", "authorized"].includes(status))) return false;
  const paise = Number(amount);
  let days = 0;
  let plan = "auth";
  if (paise === PASS_PAISE) {
    days = PASS_DAYS;
    plan = "pass15";
  } else if (paise === TRIAL_PAISE && sub.trial) {
    days = 1;
    plan = "trial";
  }
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT OR IGNORE INTO payments (ref, user_id, plan, paise, days, status, payment_id, method, subscription_id, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'autopay', ?, ?, ?) RETURNING id`
  ).bind(randomHex(16), sub.user_id, plan, paise, days, days ? "paid" : "auth_only", paymentId, sub.rzp_id, now, now).first();
  if (!row || !days) return false; // already credited, or nothing to add
  const user = await extendAccess(env, sub.user_id, days, plan === "trial");
  await env.DB.prepare("UPDATE payments SET access_until = ? WHERE id = ?").bind(user.access_until, row.id).run();
  return true;
}

/** Pulls the subscription and its paid invoices from Razorpay (at most once a minute unless forced). */
async function sync(env, sub, force) {
  if (autopayMode(env) !== "razorpay" || !sub || sub.rzp_id.startsWith("sub_mock")) return sub;
  const now = Date.now();
  if (!force && now - (sub.synced_at || 0) < SYNC_EVERY_MS) return sub;
  await env.DB.prepare("UPDATE subscriptions SET synced_at = ? WHERE id = ?").bind(now, sub.id).run();
  const s = await rzpApi(env, "GET", `/subscriptions/${sub.rzp_id}`);
  if (s.ok && s.data?.id === sub.rzp_id) sub = await applyEntity(env, sub, s.data);
  const inv = await rzpApi(env, "GET", `/invoices?subscription_id=${encodeURIComponent(sub.rzp_id)}&count=100`);
  if (inv.ok) {
    for (const i of inv.data?.items || []) {
      if (i.status === "paid" && i.payment_id) await grant(env, sub, i.payment_id, i.amount_paid ?? i.amount, "captured");
    }
  }
  return sub;
}

async function applyEntity(env, sub, e) {
  const status = String(e.status || sub.status);
  const chargeAt = e.charge_at ? e.charge_at * 1000 : null;
  const ended = ["cancelled", "completed", "expired"].includes(status) ? (e.ended_at ? e.ended_at * 1000 : Date.now()) : null;
  return env.DB.prepare(
    `UPDATE subscriptions SET status = ?, charge_at = ?, ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ? RETURNING *`
  ).bind(status, chargeAt, ended, Date.now(), sub.id).first();
}

async function setStatus(env, sub, status, chargeAt) {
  return env.DB.prepare("UPDATE subscriptions SET status = ?, charge_at = COALESCE(?, charge_at, start_at), updated_at = ? WHERE id = ? RETURNING *")
    .bind(status, chargeAt ?? null, Date.now(), sub.id).first();
}

/** The user's most recent autopay that got past Checkout (abandoned "created" ones are skipped). */
async function latestSub(env, userId) {
  return env.DB.prepare("SELECT * FROM subscriptions WHERE user_id = ? AND status != 'created' ORDER BY id DESC LIMIT 1")
    .bind(userId).first();
}

export async function autopayFor(env, userId) {
  return subOut(await latestSub(env, userId));
}

function subOut(sub) {
  if (!sub) return null;
  return {
    status: sub.status,
    on: LIVE.includes(sub.status),
    trial: !!sub.trial,
    start_at: sub.start_at,
    charge_at: sub.charge_at,
    price: PASS_PAISE / 100,
    ended_at: sub.ended_at,
  };
}

const freshUser = (env, id) => env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();

async function out(env, userId) {
  return { user: userOut(env, await freshUser(env, userId)), subscription: subOut(await latestSub(env, userId)) };
}
