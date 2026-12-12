// Cashfree Subscriptions (UPI Autopay and cards): the Cashfree API calls that autopay.js uses.
//
//   Keys: CASHFREE_APP_ID + CASHFREE_SECRET_KEY, from the Cashfree dashboard -> Payment Gateway ->
//   Developers -> API Keys (entered on #/setup). Test keys talk to Cashfree's sandbox, live keys to
//   production; CASHFREE_ENV ("sandbox" / "production") overrides that guess.
//   Webhook: https://<app>/api/billing/cashfree/webhook. Cashfree signs it with the secret key
//   (or with CASHFREE_WEBHOOK_SECRET, if the dashboard gives a separate one).
//
// UPI Autopay only has fixed frequencies (daily, weekly, fortnightly, monthly ...), so the pass
// length must be whole weeks or days: a 14-day pass is UPI's "fortnightly".

import { httpError, sameText, hmacBase64, isMock } from "./util.js";

const API_VERSION = "2026-01-01";

export const cashfreeReady = (env) => !!(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);

/** "sandbox" | "production" */
export function cashfreeEnv(env) {
  const forced = String(env.CASHFREE_ENV || "").trim().toLowerCase();
  if (["sandbox", "test"].includes(forced)) return "sandbox";
  if (["production", "prod", "live"].includes(forced)) return "production";
  const id = String(env.CASHFREE_APP_ID || "");
  const key = String(env.CASHFREE_SECRET_KEY || "");
  return /^TEST/i.test(id) || /_test_/i.test(key) ? "sandbox" : "production";
}

const base = (env) =>
  isMock(env) && env.CASHFREE_API_BASE ? env.CASHFREE_API_BASE // local tests only: a fake Cashfree
    : cashfreeEnv(env) === "sandbox" ? "https://sandbox.cashfree.com/pg" : "https://api.cashfree.com/pg";

/** Calls the Cashfree PG API. Returns { ok, status, data }. */
export async function cfApi(env, method, path, body, idempotencyKey) {
  let res;
  try {
    res = await fetch(base(env) + path, {
      method,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-api-version": API_VERSION,
        "x-client-id": env.CASHFREE_APP_ID,
        "x-client-secret": env.CASHFREE_SECRET_KEY,
        ...(idempotencyKey ? { "x-idempotency-key": idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw httpError(502, "Could not reach Cashfree. Please try again.");
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Cashfree's own words for a failed call, if it gave any. */
export const cfWhy = (r) => r?.data?.message || r?.data?.error?.message || "";

export async function rememberCfError(env, step, r) {
  console.error("Cashfree", step, r.status, JSON.stringify(r.data || {}).slice(0, 500));
  await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('cf_last_error', ?)")
    .bind(JSON.stringify({ at: Date.now(), step, status: r.status, error: r.data || null }).slice(0, 2000)).run()
    .catch(() => {});
}

/** The periodic plan for `paise` every `days` days; made once per price and kept in settings. */
export async function ensurePlan(env, paise, days) {
  const weeks = days % 7 === 0;
  const planId = `kahanitv-${paise}-${days}d`;
  const key = `cf_plan_${cashfreeEnv(env)}_${planId}`;
  const row = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(key).first();
  if (row) return row.v;
  const have = await cfApi(env, "GET", `/plans/${planId}`);
  if (!have.ok) {
    const r = await cfApi(env, "POST", "/plans", {
      plan_id: planId,
      plan_name: `KahaniTV ${weeks ? `${days / 7}-week` : `${days}-day`} pass`,
      plan_type: "PERIODIC",
      plan_currency: "INR",
      plan_recurring_amount: paise / 100,
      plan_max_amount: paise / 100,
      plan_max_cycles: 100,
      plan_intervals: weeks ? days / 7 : days,
      plan_interval_type: weeks ? "WEEK" : "DAY",
      plan_note: `Rs ${paise / 100} every ${days} days, cancel any time`,
    });
    if (!r.ok) {
      await rememberCfError(env, "plan create", r);
      const why = cfWhy(r);
      throw httpError(502, why ? `Cashfree: ${why}` : `Autopay could not be set up (Cashfree ${r.status}). Please try again.`);
    }
  }
  await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)").bind(key, planId).run();
  return planId;
}

/** Cashfree subscription status -> the status names autopay.js uses. */
export function mapStatus(s) {
  return {
    INITIALIZED: "created",
    BANK_APPROVAL_PENDING: "authenticated",
    ACTIVE: "active",
    ON_HOLD: "pending",
    PAUSED: "paused",
    CUSTOMER_PAUSED: "paused",
    CANCELLED: "cancelled",
    CUSTOMER_CANCELLED: "cancelled",
    COMPLETED: "completed",
    EXPIRED: "expired",
    LINK_EXPIRED: "expired",
    CARD_EXPIRED: "expired",
  }[String(s || "").toUpperCase()] || null;
}

/** Cashfree times are IST; some come without an offset. Returns ms or null. */
export function cfTime(s) {
  if (!s) return null;
  const t = String(s).trim();
  const ms = Date.parse(/([zZ]|[+-]\d\d:?\d\d)$/.test(t) ? t : `${t}+05:30`);
  return Number.isFinite(ms) ? ms : null;
}

export const cfIso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** True if the webhook carries a valid Cashfree signature. */
export async function cfWebhookOk(env, request, raw) {
  const sig = String(request.headers.get("x-webhook-signature") || "").trim();
  const ts = String(request.headers.get("x-webhook-timestamp") || "").trim();
  if (!sig || !ts) return false;
  for (const secret of [env.CASHFREE_WEBHOOK_SECRET, env.CASHFREE_SECRET_KEY].filter(Boolean)) {
    if (sameText(await hmacBase64(secret, ts + raw), sig)) return true;
  }
  return false;
}

/** 10-digit Indian mobile number, or "" if it isn't one. */
export function cleanPhone(raw) {
  const d = String(raw || "").replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(d) ? d : "";
}

export function cleanEmail(raw) {
  const e = String(raw || "").trim().toLowerCase();
  return e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : "";
}

/** Tries the keys: they work and Subscriptions are on (the plan can be made). For #/setup. */
export async function checkCashfree(env, paise, days) {
  if (!cashfreeReady(env)) return { ok: false, message: "Add the App ID and Secret key first." };
  const mode = cashfreeEnv(env) === "sandbox" ? "TEST (sandbox)" : "LIVE";
  const probe = await cfApi(env, "GET", "/subscriptions/kahanitv-key-check").catch(() => null);
  if (!probe) return { ok: false, message: "Could not reach Cashfree. Try again." };
  if (probe.status === 401 || probe.status === 403) {
    const why = cfWhy(probe);
    return { ok: false, message: `Cashfree rejected the keys (${mode} mode)${why ? `: ${why}` : ""}. Copy the App ID and Secret key again, and check that Subscriptions are activated on the account.` };
  }
  try {
    const plan = await ensurePlan(env, paise, days);
    return { ok: true, message: `Keys work (${mode} mode) and the autopay plan ${plan} is ready.` };
  } catch (err) {
    return { ok: false, message: `Keys work (${mode} mode), but the autopay plan could not be made: ${err.message}. Ask Cashfree to activate Subscriptions.` };
  }
}
