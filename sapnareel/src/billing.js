// Passes, paid through Razorpay. Same approach as SmartTrader's billing.js.
//
//   Plans: Rs 1 for a 1-day trial (once per account), then Rs 299 for 15 days.
//   Paying again before a pass ends adds the new days on top.
//
//   ORDER WAY (recommended): secrets RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET.
//     POST /api/billing/start  { plan }  -> Razorpay order is created here, the page opens Razorpay Checkout
//     POST /api/billing/verify          -> the payment signature is checked, the pass is switched on
//   WEBHOOK WAY (safety net, or without the Key Secret): secret RAZORPAY_WEBHOOK_SECRET, and in the
//     Razorpay dashboard: Settings -> Webhooks -> Add -> https://<your-app>/api/billing/webhook,
//     events payment.captured + order.paid, secret = the same text.
//     POST /api/billing/webhook -> Razorpay confirms the payment, the pass is switched on.
//   Every payment carries notes.product = "sapnareel", so if the Razorpay account is shared with
//   other products (like SmartTrader), their payments are ignored here, and the other way round.
//
//   Every way ends in activate(): it claims the payment row first, so a pass is added exactly once.
//   MOCK_AI=1 without Razorpay keys gives a fake checkout for local testing.
//   Autopay (Razorpay Subscriptions) lives in autopay.js; its webhook events arrive here too.

import { json, httpError, isMock, randomHex, hmacHex, sameText, rateLimit, readJson } from "./util.js";
import { currentUser, requireUser, userOut, isAdmin } from "./auth.js";
import { PRODUCT, PLANS, DAY_MS, extendAccess } from "./access.js";
import { routeAutopay, handleSubscriptionEvent } from "./autopay.js";

export { PRODUCT, PLANS };

export function razorpayMode(env) {
  if (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) return "order";
  if (env.RAZORPAY_KEY_ID && env.RAZORPAY_WEBHOOK_SECRET) return "webhook";
  if (isMock(env)) return "mock";
  return "off";
}

export async function routeBilling(request, env, path, url) {
  const { method } = request;
  if (path === "/api/billing/autopay" || path.startsWith("/api/billing/autopay/")) return routeAutopay(request, env, path);
  if (method === "GET" && path === "/api/billing/plans") return plans(request, env);
  if (method === "POST" && path === "/api/billing/start") return start(request, env);
  if (method === "POST" && path === "/api/billing/verify") return verify(request, env);
  if (method === "POST" && path === "/api/billing/webhook") return webhook(request, env);
  if (method === "POST" && path === "/api/billing/mock-pay") return mockPay(request, env);
  if (method === "GET" && path === "/api/billing/status") return status(request, env, url);
  if (method === "GET" && path === "/api/billing/history") return history(request, env);
  if (method === "GET" && path === "/api/admin/stats") return adminStats(request, env);
  throw httpError(404, "Not found");
}

async function plans(request, env) {
  const user = await currentUser(env, request);
  return json({
    mode: razorpayMode(env),
    plans: Object.entries(PLANS).map(([id, p]) => ({
      id,
      label: p.label,
      price: p.paise / 100,
      days: p.days,
      available: !(p.once && user && user.trial_used),
    })),
    user: userOut(env, user),
  });
}

async function start(request, env) {
  const user = await requireUser(env, request);
  const body = await readJson(request);
  const planId = String(body.plan || "");
  const plan = PLANS[planId];
  if (!plan) throw httpError(400, "Unknown plan");
  if (plan.once && user.trial_used) throw httpError(409, "The ₹1 trial is already used on this account. Choose the 15-day pass.");
  const mode = razorpayMode(env);
  if (mode === "off") throw httpError(503, "Payments are not set up yet. Please try again later.");
  await rateLimit(env, `pay-start:${user.id}`, 20, 3600);

  const ref = randomHex(16);
  const notes = { product: PRODUCT, ref, user: String(user.id), plan: planId };
  const description = `SapnaReel ${plan.label}`;
  let orderId = null;

  if (mode === "order") {
    let res;
    let order = null;
    try {
      res = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`,
        },
        body: JSON.stringify({ amount: plan.paise, currency: "INR", receipt: `sr-${ref.slice(0, 20)}`, notes }),
      });
      order = await res.json();
    } catch {
      order = null;
    }
    if (!res || !res.ok || !order?.id) throw httpError(502, "The payment could not be started. Please try again.");
    orderId = order.id;
  }

  await env.DB.prepare(
    `INSERT INTO payments (ref, user_id, plan, paise, days, status, order_id, method, created_at)
     VALUES (?, ?, ?, ?, ?, 'created', ?, ?, ?)`
  ).bind(ref, user.id, planId, plan.paise, plan.days, orderId, mode === "mock" ? "mock" : "razorpay", Date.now()).run();

  return json({
    mode,
    ref,
    key_id: env.RAZORPAY_KEY_ID || null,
    order_id: orderId,
    amount: plan.paise,
    currency: "INR",
    name: "SapnaReel",
    description,
    notes,
    prefill: { name: user.name, email: user.email },
  });
}

// Order way: the browser hands over what Razorpay Checkout returned.
async function verify(request, env) {
  if (razorpayMode(env) !== "order") throw httpError(400, "Payments are confirmed by Razorpay directly. Please wait a moment.");
  const user = await requireUser(env, request);
  const b = await readJson(request);
  const orderId = String(b.razorpay_order_id || "");
  const payId = String(b.razorpay_payment_id || "");
  const sig = String(b.razorpay_signature || "").toLowerCase();
  if (!/^order_[A-Za-z0-9]+$/.test(orderId) || !/^pay_[A-Za-z0-9]+$/.test(payId)) throw httpError(400, "The payment details are incomplete.");
  if (!sameText(await hmacHex(env.RAZORPAY_KEY_SECRET, `${orderId}|${payId}`), sig)) {
    throw httpError(400, `The payment could not be confirmed. If money was deducted, contact us with payment ID ${payId}.`);
  }
  const rec = await env.DB.prepare("SELECT * FROM payments WHERE order_id = ? AND user_id = ?").bind(orderId, user.id).first();
  if (!rec) throw httpError(404, `This order was not found. Contact us with payment ID ${payId}.`);
  // The signature proves Razorpay took exactly this order's amount.
  return json(await activate(env, rec, payId));
}

// Called by Razorpay. The raw body is signed with RAZORPAY_WEBHOOK_SECRET.
async function webhook(request, env) {
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) throw httpError(503, "The webhook is not set up.");
  const raw = await request.text();
  const sig = String(request.headers.get("x-razorpay-signature") || "").trim().toLowerCase();
  if (!sig || !sameText(await hmacHex(secret, raw), sig)) throw httpError(401, "Bad signature.");
  let ev;
  try {
    ev = JSON.parse(raw);
  } catch {
    return json({ ok: true, ignored: "body" });
  }
  if (String(ev?.event || "").startsWith("subscription.")) return json(await handleSubscriptionEvent(env, ev));
  const pay = ev?.payload?.payment?.entity;
  // Anything that is not ours gets a 200, so Razorpay does not keep retrying it.
  if (!pay || !["payment.captured", "order.paid"].includes(ev.event)) return json({ ok: true, ignored: "event" });
  const notes = pay.notes || {};
  if (notes.product !== PRODUCT) return json({ ok: true, ignored: "another product" });
  const ref = String(notes.ref || "");
  if (!/^[0-9a-f]{32}$/.test(ref)) return json({ ok: true, ignored: "no reference" });
  const rec = await env.DB.prepare("SELECT * FROM payments WHERE ref = ?").bind(ref).first();
  if (!rec) return json({ ok: true, ignored: "unknown reference" });
  if (String(pay.currency || "INR").toUpperCase() !== "INR") return json({ ok: true, ignored: "currency" });
  const out = await activate(env, rec, String(pay.id || "").slice(0, 60), pay.amount);
  return json({ ok: true, status: out.status });
}

async function mockPay(request, env) {
  if (razorpayMode(env) !== "mock") throw httpError(404, "Not found");
  const user = await requireUser(env, request);
  const b = await readJson(request);
  const rec = await env.DB.prepare("SELECT * FROM payments WHERE ref = ? AND user_id = ?").bind(String(b.ref || ""), user.id).first();
  if (!rec) throw httpError(404, "Payment not found.");
  return json(await activate(env, rec, `mock_${randomHex(6)}`, rec.paise));
}

// The page polls here in the webhook way (and after a closed browser).
async function status(request, env, url) {
  const user = await requireUser(env, request);
  const rec = await env.DB.prepare("SELECT * FROM payments WHERE ref = ? AND user_id = ?")
    .bind(String(url.searchParams.get("ref") || ""), user.id).first();
  if (!rec) throw httpError(404, "Payment not found.");
  return json(statusOut(rec, await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first(), env));
}

async function history(request, env) {
  const user = await requireUser(env, request);
  const { results } = await env.DB.prepare(
    `SELECT ref, plan, paise, days, status, payment_id, method, created_at, paid_at, access_until
       FROM payments WHERE user_id = ? AND status != 'created' ORDER BY id DESC LIMIT 50`
  ).bind(user.id).all();
  return json(results.map((r) => ({ ...r, amount: r.paise / 100, label: paymentLabel(r) })));
}

function paymentLabel(r) {
  const base = PLANS[r.plan]?.label || "Autopay mandate check (refundable)";
  return r.method === "autopay" && PLANS[r.plan] ? `${base} · autopay` : base;
}

async function activate(env, rec, paymentId, paidPaise) {
  const user0 = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(rec.user_id).first();
  if (rec.status === "paid") return statusOut(rec, user0, env);
  if (paidPaise !== undefined && Number(paidPaise) !== Number(rec.paise)) {
    await env.DB.prepare("UPDATE payments SET status = 'amount_mismatch', payment_id = ? WHERE id = ? AND status != 'paid'")
      .bind(paymentId, rec.id).run();
    return statusOut({ ...rec, status: "amount_mismatch", payment_id: paymentId }, user0, env);
  }
  // Claim the row first, so verify + webhook (or a repeated webhook) add the days only once.
  const now = Date.now();
  const claim = await env.DB.prepare("UPDATE payments SET status = 'paid', payment_id = ?, paid_at = ? WHERE id = ? AND status != 'paid'")
    .bind(paymentId, now, rec.id).run();
  if (!claim.meta.changes) {
    const fresh = await env.DB.prepare("SELECT * FROM payments WHERE id = ?").bind(rec.id).first();
    return statusOut(fresh, user0, env);
  }
  const user = await extendAccess(env, rec.user_id, rec.days, rec.plan === "trial");
  await env.DB.prepare("UPDATE payments SET access_until = ? WHERE id = ?").bind(user.access_until, rec.id).run();
  return statusOut({ ...rec, status: "paid", payment_id: paymentId, paid_at: now, access_until: user.access_until }, user, env);
}

function statusOut(rec, user, env) {
  return {
    ref: rec.ref,
    status: rec.status,
    plan: rec.plan,
    amount: rec.paise / 100,
    payment_id: rec.payment_id || null,
    user: userOut(env, user),
  };
}

async function adminStats(request, env) {
  const user = await requireUser(env, request);
  if (!isAdmin(env, user)) throw httpError(403, "Admins only.");
  const now = Date.now();
  const [users, active, revenue, today, stories, recent, autopay] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM users"),
    env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE access_until > ?").bind(now),
    env.DB.prepare("SELECT COALESCE(SUM(paise), 0) AS p, COUNT(*) AS n FROM payments WHERE status = 'paid'"),
    env.DB.prepare("SELECT COALESCE(SUM(paise), 0) AS p, COUNT(*) AS n FROM payments WHERE status = 'paid' AND paid_at > ?").bind(now - DAY_MS),
    env.DB.prepare("SELECT COUNT(*) AS n FROM stories WHERE status = 'ready'"),
    env.DB.prepare(
      `SELECT p.plan, p.paise, p.status, p.payment_id, p.method, p.paid_at, p.created_at, u.email
         FROM payments p JOIN users u ON u.id = p.user_id
        WHERE p.status != 'created' ORDER BY p.id DESC LIMIT 30`
    ),
    env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE status IN ('authenticated', 'active', 'pending')"),
  ]);
  return json({
    users: users.results[0].n,
    active_passes: active.results[0].n,
    revenue: revenue.results[0].p / 100,
    paid_count: revenue.results[0].n,
    revenue_24h: today.results[0].p / 100,
    paid_24h: today.results[0].n,
    stories: stories.results[0].n,
    autopay_on: autopay.results[0].n,
    recent: recent.results.map((r) => ({ ...r, amount: r.paise / 100, label: paymentLabel(r) })),
  });
}
