import { routePasses } from "./passes.js";
// Payments. KahaniTV sells one thing: Autopay (Cashfree or Razorpay Subscriptions).
//
//   Rs 1 today for a 1-day trial (once per account), then Rs 299 is debited automatically every
//   14 days until the user cancels. The autopay itself lives in autopay.js (Cashfree calls in cashfree.js).
//
//   This file: the webhooks, payment history and the admin dashboard.
//   Cashfree webhook: https://<your-app>/api/billing/cashfree/webhook (see autopay.js).
//   Webhook: secret RAZORPAY_WEBHOOK_SECRET, and in the Razorpay dashboard: Settings -> Webhooks ->
//     Add -> https://<your-app>/api/billing/webhook, events subscription.* (see README), secret =
//     the same text. Subscriptions carry notes.product = "sapnareel", so if the Razorpay account is
//     shared with other products (like SmartTrader), their events are ignored here.

import { json, httpError, hmacHex, sameText } from "./util.js";
import { requireUser, isAdmin } from "./auth.js";
import { PRODUCT, PLANS, DAY_MS } from "./access.js";
import { routeAutopay, routeCashfree, handleSubscriptionEvent, autopayMode } from "./autopay.js";

export { PRODUCT, PLANS };

/** "cashfree" | "razorpay" | "mock" | "off" — shown to the page as config.payments. */
export const paymentsMode = autopayMode;

export async function routeBilling(request, env, path, url) {
  const { method } = request;
  if (path === "/api/billing/autopay" || path.startsWith("/api/billing/autopay/")) return routeAutopay(request, env, path);
  if (path.startsWith("/api/billing/pass/")) return routePasses(request, env, path, url);
  if (path.startsWith("/api/billing/cashfree/")) return routeCashfree(request, env, path, url);
  if (method === "POST" && path === "/api/billing/webhook") return webhook(request, env);
  if (method === "GET" && path === "/api/billing/history") return history(request, env);
  if (method === "GET" && path === "/api/admin/stats") return adminStats(request, env);
  throw httpError(404, "Not found");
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
  // Anything that is not ours gets a 200, so Razorpay does not keep retrying it.
  if (!String(ev?.event || "").startsWith("subscription.")) return json({ ok: true, ignored: "event" });
  return json(await handleSubscriptionEvent(env, ev));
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
  return PLANS[r.plan] ? `Autopay · ${PLANS[r.plan].label}` : "Autopay mandate check (refundable)";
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
      `SELECT p.plan, p.paise, p.status, p.payment_id, p.method, p.paid_at, p.created_at, COALESCE(u.email, u.phone) AS email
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
