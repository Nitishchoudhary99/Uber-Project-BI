// Autopay: Cashfree Subscriptions or Razorpay Subscriptions (UPI Autopay / card / e-mandate).
//
//   New user:  pays Rs 1 today (taken with the mandate authorisation) = 1-day trial,
//              then Rs 299 is debited automatically every 14 days, starting when the trial ends.
//   Trial already used: Rs 299 every 14 days, starting now (or when the current pass ends).
//   Cancel any time; days already paid for are kept.
//
//   GET  /api/billing/autopay          autopay status for the logged-in user
//   POST /api/billing/autopay/start    creates the subscription; the page opens Cashfree / Razorpay checkout
//   POST /api/billing/autopay/verify   Razorpay: checks the Checkout signature, switches the trial / pass on
//   GET  /api/billing/cashfree/return  Cashfree checkout comes back here; reads the result, back to #/plans
//   POST /api/billing/autopay/cancel   stops future debits
//   Webhooks (via billing.js):         status changes + every successful charge
//
// Cashfree is used when CASHFREE_APP_ID + CASHFREE_SECRET_KEY are set (src/cashfree.js), otherwise
// Razorpay with RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET. Each subscription remembers its own gateway
// (Cashfree ids start with "cf_"), so switching gateways leaves running autopays alone.
// The plan (Rs 299 every 14 days) is created automatically the first time.
//
// Every charge is credited exactly once, keyed by the gateway's payment id, whichever way it arrives
// first (checkout, webhook, or the check that runs on webhooks and on the account / plans pages).

import { json, httpError, isMock, randomHex, hmacHex, sameText, rateLimit, readJson } from "./util.js";
import { requireUser, currentUser, userOut } from "./auth.js";
import { PRODUCT, PLANS, DAY_MS, extendAccess, rzpApi } from "./access.js";
import {
  cashfreeReady, cashfreeEnv, cfApi, cfWhy, rememberCfError, ensurePlan, mapStatus, cfTime, cfIso,
  cfWebhookOk, cleanPhone, cleanEmail,
} from "./cashfree.js";

const TRIAL_PAISE = PLANS.trial.paise;
const PASS_PAISE = PLANS.pass.paise;
const PASS_DAYS = PLANS.pass.days;
const TOTAL_CYCLES = 100; // about 4 years of 14-day cycles; the customer can cancel any time
const LIVE = ["authenticated", "active", "pending"]; // autopay counts as "on"
const SYNC_EVERY_MS = 60_000;
const ENDED = ["cancelled", "completed", "expired"];

const rzpReady = (env) => !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
const isCf = (sub) => String(sub?.rzp_id || "").startsWith("cf_");

/** "cashfree" | "razorpay" | "mock" | "off" — which gateway new autopays use. */
export function autopayMode(env) {
  if (env.PAYMENTS_PAUSED === "1") return "off"; // switched on from #/setup once the gateway is live
  if (cashfreeReady(env)) return "cashfree";
  if (rzpReady(env)) return "razorpay";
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

export async function routeCashfree(request, env, path, url) {
  if (request.method === "GET" && path === "/api/billing/cashfree/return") return cfReturn(request, env, url);
  if (request.method === "POST" && path === "/api/billing/cashfree/webhook") return cfWebhook(request, env);
  throw httpError(404, "Not found");
}

// ---------- Routes ----------

async function info(request, env) {
  const user = await currentUser(env, request);
  // A Cashfree autopay the user just approved may still read "created" here until it is checked.
  const fresh = user ? await env.DB.prepare(
    "SELECT * FROM subscriptions WHERE user_id = ? AND status = 'created' AND created_at > ? ORDER BY id DESC LIMIT 1"
  ).bind(user.id, Date.now() - 2 * DAY_MS).first() : null;
  if (fresh && isCf(fresh)) await sync(env, fresh, false).catch(() => {});
  let sub = user ? await latestSub(env, user.id) : null;
  if (sub) sub = await sync(env, sub, false).catch(() => sub);
  const mode = autopayMode(env);
  return json({
    mode,
    // Cashfree needs a mobile number and an email for every autopay; the page asks for the missing one.
    needs: mode === "cashfree" && user ? { phone: !cleanPhone(user.phone), email: !cleanEmail(user.email) } : null,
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
  if (mode === "cashfree") return cfStart(request, env, user, { ref, trial, startAt, now });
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
    description: trial ? `₹1 today, then ₹${PASS_PAISE / 100} every ${PASS_DAYS} days` : `₹${PASS_PAISE / 100} every ${PASS_DAYS} days`,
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
  if (isCf(sub)) {
    if (!cashfreeReady(env)) throw httpError(503, "Autopay could not be cancelled right now. Please try again.");
    const id = encodeURIComponent(sub.rzp_id);
    const r = await cfApi(env, "POST", `/subscriptions/${id}/manage`, { subscription_id: sub.rzp_id, action: "CANCEL" });
    if (r.ok && r.data?.subscription_status) await applyCf(env, sub, r.data);
    else {
      // Already cancelled at Cashfree (or by the customer in their UPI app)? Then just record it.
      const s = await cfApi(env, "GET", `/subscriptions/${id}`);
      if (!(s.ok && ENDED.includes(mapStatus(s.data?.subscription_status)))) {
        await rememberCfError(env, "cancel", r);
        throw httpError(502, "Autopay could not be cancelled right now. Please try again.");
      }
      await applyCf(env, sub, s.data);
    }
  } else if (rzpReady(env) && !sub.rzp_id.startsWith("sub_mock")) {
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
  // One plan per price, so changing PLANS.pass makes a new Razorpay plan automatically.
  const key = `rzp_plan_${PASS_PAISE}_${PASS_DAYS}d`;
  const row = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(key).first();
  if (row) return row.v;
  const r = await rzpApi(env, "POST", "/plans", {
    period: "daily",
    interval: PASS_DAYS, // Razorpay allows daily plans from 7 days up
    item: { name: `KahaniTV ${PASS_DAYS}-day pass`, amount: PASS_PAISE, currency: "INR", description: `Auto-renewing ${PASS_DAYS}-day pass` },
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

/** Credits one payment, once. Rs 299 = one pass; the Rs 1 trial = 1 day; anything else
 *  (e.g. a refundable mandate check) is recorded without adding days. Returns true if days were added. */
async function grant(env, sub, paymentId, amount, status) {
  if (!paymentId || (status && !["captured", "authorized"].includes(status))) return false;
  const paise = Number(amount);
  let days = 0;
  let plan = "auth";
  if (paise === PASS_PAISE) {
    days = PASS_DAYS;
    plan = "pass";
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

/** Pulls the subscription and its payments from its gateway (at most once a minute unless forced). */
async function sync(env, sub, force) {
  if (!sub) return sub;
  if (isCf(sub)) return cashfreeReady(env) ? cfSync(env, sub, force) : sub;
  if (!rzpReady(env) || sub.rzp_id.startsWith("sub_mock")) return sub;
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

// ---------- Cashfree ----------

async function cfStart(request, env, user, { ref, trial, startAt, now }) {
  const b = await readJson(request).catch(() => ({}));
  const phone = cleanPhone(user.phone) || cleanPhone(b.phone);
  const email = cleanEmail(user.email) || cleanEmail(b.email);
  if (!phone) throw httpError(400, "Enter your 10-digit mobile number. UPI Autopay needs it.", "need_phone");
  if (!email) throw httpError(400, "Enter your email. Cashfree sends the autopay receipts there.", "need_email");
  const planId = await ensurePlan(env, PASS_PAISE, PASS_DAYS);

  // What the authorisation payment buys:
  //   trial:                  Rs 1 = the 1-day trial, first Rs 299 when the trial ends
  //   no trial, pass running: Rs 1 mandate check (refunded), first Rs 299 when the pass ends
  //   no trial, no pass:      the first Rs 299 itself, the next one 14 days later
  let auth = { paise: TRIAL_PAISE, refund: !trial };
  let firstCharge = startAt;
  if (!trial && !startAt) {
    auth = { paise: PASS_PAISE, refund: false };
    firstCharge = now + PASS_DAYS * DAY_MS;
  }
  const subId = `cf_${ref}`;
  const u = new URL(request.url);
  const origin = /^(localhost|127\.0\.0\.1)$/.test(u.hostname) ? u.origin : `https://${u.host}`;
  const body = (a, first) => ({
    subscription_id: subId,
    customer_details: { customer_name: String(user.name || "KahaniTV viewer").slice(0, 60), customer_email: email, customer_phone: phone },
    plan_details: { plan_id: planId },
    authorization_details: { authorization_amount: a.paise / 100, authorization_amount_refund: a.refund, payment_methods: ["upi", "card"] },
    subscription_meta: { return_url: `${origin}/api/billing/cashfree/return?ref=${ref}` },
    subscription_first_charge_time: cfIso(Math.max(first, now + DAY_MS)),
    subscription_expiry_time: cfIso(now + 5 * 365 * DAY_MS),
    subscription_tags: { product: PRODUCT, ref, user: String(user.id) },
  });
  let r = await cfApi(env, "POST", "/subscriptions", body(auth, firstCharge), ref);
  if (!r.ok && auth.paise === PASS_PAISE && r.status === 400) {
    // If Cashfree won't take Rs 299 as the authorisation, fall back to a Rs 1 check and debit Rs 299 next day.
    await rememberCfError(env, "subscription create (Rs 299 authorisation)", r);
    auth = { paise: TRIAL_PAISE, refund: true };
    firstCharge = now + DAY_MS;
    r = await cfApi(env, "POST", "/subscriptions", body(auth, firstCharge), `${ref}-2`);
  }
  if (!r.ok || !r.data?.subscription_session_id) {
    await rememberCfError(env, "subscription create", r);
    const why = cfWhy(r);
    throw httpError(502, why ? `Cashfree: ${why}` : `Autopay could not be started (Cashfree ${r.status}). Please try again.`);
  }
  await env.DB.prepare(
    `INSERT INTO subscriptions (ref, user_id, rzp_id, trial, status, start_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'created', ?, ?, ?)`
  ).bind(ref, user.id, subId, trial ? 1 : 0, firstCharge, now, now).run();

  const today = auth.refund ? "" : `₹${auth.paise / 100} today, then `;
  return json({
    mode: "cashfree",
    ref,
    session_id: r.data.subscription_session_id,
    cf_env: cashfreeEnv(env),
    trial,
    start_at: firstCharge,
    description: `${today}₹${PASS_PAISE / 100} every ${PASS_DAYS} days`,
  });
}

/** Cashfree checkout returns here (a full-page visit): read the result, then back to the plans page. */
async function cfReturn(request, env, url) {
  const ref = String(url.searchParams.get("ref") || "");
  const sub = /^[0-9a-f]{32}$/.test(ref) ? await env.DB.prepare("SELECT * FROM subscriptions WHERE ref = ?").bind(ref).first() : null;
  let fresh = sub;
  if (sub && isCf(sub) && cashfreeReady(env)) fresh = await sync(env, sub, true).catch(() => sub);
  const done = fresh && (LIVE.includes(fresh.status) || fresh.status === "paused");
  return new Response(null, { status: 302, headers: { location: `/#/plans/${done ? "done" : "back"}`, "cache-control": "no-store" } });
}

// Called by Cashfree for subscription events. The signed event is credited right away; then the
// subscription and its payments are read back from Cashfree, which heals anything an event missed.
async function cfWebhook(request, env) {
  if (!cashfreeReady(env)) throw httpError(503, "Cashfree is not set up.");
  const raw = await request.text();
  if (!(await cfWebhookOk(env, request, raw))) throw httpError(401, "Bad signature.");
  let ev;
  try {
    ev = JSON.parse(raw);
  } catch {
    return json({ ok: true, ignored: "body" });
  }
  const d = ev?.data || {};
  const id = String(d.subscription_id || d.subscription_details?.subscription_id || "");
  // Anything that is not ours gets a 200, so Cashfree does not keep retrying it.
  if (!id.startsWith("cf_")) return json({ ok: true, ignored: "subscription" });
  let sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE rzp_id = ?").bind(id).first();
  if (!sub) return json({ ok: true, ignored: "unknown subscription" });
  if (d.subscription_details?.subscription_status) sub = await applyCf(env, sub, d.subscription_details);
  if (String(d.payment_status).toUpperCase() === "SUCCESS") await grantCf(env, sub, d);
  sub = await cfSync(env, sub, true).catch(() => sub);
  return json({ ok: true, status: sub.status });
}

async function cfSync(env, sub, force) {
  const now = Date.now();
  if (!force && now - (sub.synced_at || 0) < SYNC_EVERY_MS) return sub;
  await env.DB.prepare("UPDATE subscriptions SET synced_at = ? WHERE id = ?").bind(now, sub.id).run();
  const id = encodeURIComponent(sub.rzp_id);
  const s = await cfApi(env, "GET", `/subscriptions/${id}`);
  if (s.ok && s.data?.subscription_id === sub.rzp_id) {
    sub = await applyCf(env, sub, s.data);
    const a = s.data.authorization_details || {};
    if (a.payment_id && ["ACTIVE", "SUCCESS"].includes(String(a.authorization_status).toUpperCase())) {
      await grantCf(env, sub, { payment_id: a.payment_id, payment_amount: a.authorization_amount, payment_status: "SUCCESS" });
    }
  }
  const p = await cfApi(env, "GET", `/subscriptions/${id}/payments`);
  const list = Array.isArray(p.data) ? p.data : Array.isArray(p.data?.payments) ? p.data.payments : [];
  if (p.ok) for (const x of list) if (String(x.payment_status).toUpperCase() === "SUCCESS") await grantCf(env, sub, x);
  return sub;
}

/** Credits one successful Cashfree payment (its payment_id is the same in events, payment lists and the
 *  subscription's authorisation, so it is credited once whichever way it arrives). */
async function grantCf(env, sub, x) {
  const pid = x.payment_id || x.cf_payment_id;
  const paise = Math.round(Number(x.payment_amount ?? x.authorization_amount) * 100);
  if (!pid || !Number.isFinite(paise) || paise <= 0) return false;
  return grant(env, sub, `cf_${pid}`, paise, "captured");
}

async function applyCf(env, sub, d) {
  const status = mapStatus(d.subscription_status) || sub.status;
  const chargeAt = cfTime(d.next_schedule_date) ?? sub.charge_at;
  const ended = ENDED.includes(status) ? Date.now() : null;
  return env.DB.prepare(
    `UPDATE subscriptions SET status = ?, charge_at = ?, ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ? RETURNING *`
  ).bind(status, chargeAt, ended, Date.now(), sub.id).first();
}

// ---------- Razorpay internals ----------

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
