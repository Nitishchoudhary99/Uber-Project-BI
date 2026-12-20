// One-time passes: pay once, watch for a few days, no autopay.
//   ₹19 for 3 days, ₹49 for 15 days (PLANS.p3 / PLANS.p15 in access.js).
//
//   POST /api/billing/pass/start   { plan }   -> a checkout for the active gateway
//   POST /api/billing/pass/verify  { ref, razorpay_* }  Razorpay checkout result (signature checked)
//   GET  /api/billing/pass/return?ref=...      Cashfree checkout comes back here, then #/plans/paid|back
//   POST /api/billing/pass/mock-pay { ref }    test mode only
//
// A payment row is written as 'created' first; days are added once, when the gateway says it is paid.

import { json, httpError, readJson, randomHex, hmacHex, sameText, rateLimit } from "./util.js";
import { requireUser, userOut } from "./auth.js";
import { PRODUCT, PLANS, extendAccess, rzpApi } from "./access.js";
import { autopayMode } from "./autopay.js";
import { cfApi, cfWhy, rememberCfError, cashfreeEnv, cleanPhone, cleanEmail } from "./cashfree.js";

export const PASS_PLANS = ["p3", "p15"];

export async function routePasses(request, env, path, url) {
  const m = request.method;
  if (m === "POST" && path === "/api/billing/pass/start") return start(request, env);
  if (m === "POST" && path === "/api/billing/pass/verify") return verify(request, env);
  if (m === "GET" && path === "/api/billing/pass/return") return cfReturn(env, url);
  if (m === "POST" && path === "/api/billing/pass/mock-pay") return mockPay(request, env);
  throw httpError(404, "Not found");
}

async function start(request, env) {
  const user = await requireUser(env, request);
  const mode = autopayMode(env);
  if (mode === "off") throw httpError(503, "Payments are not set up yet. Please try again later.");
  await rateLimit(env, `pass-start:${user.id}`, 20, 3600);
  const b = await readJson(request).catch(() => ({}));
  const plan = PASS_PLANS.includes(b.plan) ? b.plan : null;
  if (!plan) throw httpError(400, "Choose a plan.");
  const { paise, days, label } = PLANS[plan];
  const ref = randomHex(16);
  const now = Date.now();
  const description = `KahaniTV ${label} pass`;
  let orderId;
  let extra = {};

  if (mode === "cashfree") {
    const phone = cleanPhone(user.phone) || cleanPhone(b.phone);
    const email = cleanEmail(user.email) || cleanEmail(b.email);
    if (!phone) throw httpError(400, "Enter your 10-digit mobile number.", "need_phone");
    const u = new URL(request.url);
    const origin = /^(localhost|127\.0\.0\.1)$/.test(u.hostname) ? u.origin : `https://${u.host}`;
    orderId = `kp_${ref}`;
    const r = await cfApi(env, "POST", "/orders", {
      order_id: orderId,
      order_amount: paise / 100,
      order_currency: "INR",
      customer_details: { customer_id: `u${user.id}`, customer_name: String(user.name || "KahaniTV viewer").slice(0, 60),
        customer_phone: phone, ...(email ? { customer_email: email } : {}) },
      order_meta: { return_url: `${origin}/api/billing/pass/return?ref=${ref}` },
      order_note: description,
      order_tags: { product: PRODUCT, ref, user: String(user.id), plan },
    }, ref);
    if (!r.ok || !r.data?.payment_session_id) {
      await rememberCfError(env, "pass order create", r);
      const why = cfWhy(r);
      throw httpError(502, why ? `Cashfree: ${why}` : `Payment could not be started (Cashfree ${r.status}). Please try again.`);
    }
    extra = { session_id: r.data.payment_session_id, cf_env: cashfreeEnv(env) };
  } else if (mode === "razorpay") {
    const r = await rzpApi(env, "POST", "/orders", { amount: paise, currency: "INR", receipt: ref,
      notes: { product: PRODUCT, ref, user: String(user.id), kind: "pass", plan } });
    if (!r.ok || !r.data?.id) {
      console.error("Razorpay order create failed", r.status, JSON.stringify(r.data?.error || {}));
      const why = r.data?.error?.description;
      throw httpError(502, why ? `Razorpay: ${why}` : `Payment could not be started (Razorpay ${r.status}). Please try again.`);
    }
    orderId = r.data.id;
    extra = { order_id: orderId, key_id: env.RAZORPAY_KEY_ID, amount: paise, name: "KahaniTV",
      prefill: { name: user.name, ...(user.email ? { email: user.email } : {}), ...(user.phone ? { contact: user.phone } : {}) } };
  } else {
    orderId = `order_mock${randomHex(6)}`;
  }

  await env.DB.prepare(
    `INSERT INTO payments (ref, user_id, plan, paise, days, status, payment_id, method, subscription_id, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, 'created', NULL, ?, ?, ?, NULL)`
  ).bind(ref, user.id, plan, paise, days, mode, orderId, now).run();
  return json({ mode, ref, plan, description, ...extra });
}

/** Marks the payment paid and adds its days, once. Returns the updated user (or null if already done). */
async function markPaid(env, row, paymentId, method) {
  const done = await env.DB.prepare(
    "UPDATE payments SET status = 'paid', payment_id = ?, method = ?, paid_at = ? WHERE ref = ? AND status = 'created' RETURNING ref"
  ).bind(String(paymentId || ""), method, Date.now(), row.ref).first();
  if (!done) return null;
  const user = await extendAccess(env, row.user_id, row.days, false);
  await env.DB.prepare("UPDATE payments SET access_until = ? WHERE ref = ?").bind(user.access_until, row.ref).run().catch(() => {});
  return user;
}

const rowFor = (env, ref, userId) => env.DB.prepare(
  `SELECT * FROM payments WHERE ref = ? ${userId ? "AND user_id = ?" : ""}`
).bind(...(userId ? [ref, userId] : [ref])).first();

async function verify(request, env) {
  if (autopayMode(env) !== "razorpay") throw httpError(400, "Razorpay is not set up.");
  const user = await requireUser(env, request);
  const b = await readJson(request);
  const row = await rowFor(env, String(b.ref || ""), user.id);
  if (!row) throw httpError(404, "Payment not found.");
  const payId = String(b.razorpay_payment_id || "");
  const sig = String(b.razorpay_signature || "").toLowerCase();
  if (!/^pay_[A-Za-z0-9]+$/.test(payId)) throw httpError(400, "The payment details are incomplete.");
  // Razorpay signs order_id|payment_id; the order id comes from our own records.
  if (!sameText(await hmacHex(env.RAZORPAY_KEY_SECRET, `${row.subscription_id}|${payId}`), sig)) {
    throw httpError(400, `Payment could not be confirmed. If money was deducted, contact us with payment ID ${payId}.`);
  }
  await markPaid(env, row, payId, "razorpay");
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return json({ user: userOut(env, fresh) });
}

async function cfReturn(env, url) {
  const ref = String(url.searchParams.get("ref") || "");
  const row = /^[0-9a-f]{32}$/.test(ref) ? await rowFor(env, ref) : null;
  let paid = row?.status === "paid";
  if (row && !paid && String(row.subscription_id || "").startsWith("kp_")) {
    const r = await cfApi(env, "GET", `/orders/${row.subscription_id}`).catch(() => null);
    if (r?.ok && r.data?.order_status === "PAID" && Math.round(Number(r.data.order_amount) * 100) === row.paise) {
      await markPaid(env, row, r.data.cf_order_id, "cashfree");
      paid = true;
    }
  }
  return new Response(null, { status: 302, headers: { location: `/#/plans/${paid ? "paid" : "back"}`, "cache-control": "no-store" } });
}

async function mockPay(request, env) {
  if (autopayMode(env) !== "mock") throw httpError(400, "Test mode is off.");
  const user = await requireUser(env, request);
  const b = await readJson(request);
  const row = await rowFor(env, String(b.ref || ""), user.id);
  if (!row) throw httpError(404, "Payment not found.");
  await markPaid(env, row, `pay_mock${randomHex(6)}`, "mock");
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return json({ user: userOut(env, fresh) });
}
