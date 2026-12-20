// Prices and pass days, used by autopay (autopay.js) and payment history (billing.js).
import { httpError } from "./util.js";

export const PRODUCT = "sapnareel"; // notes.product / subscription tag: keeps this app's payments apart from SmartTrader's
export const DAY_MS = 864e5;

export const PLANS = {
  trial: { label: "1-day trial", paise: 100, days: 1 }, // charged with the autopay setup, once per account
  // Debited automatically every 14 days: UPI Autopay's "fortnightly" (it has no 15-day frequency).
  pass: { label: "14 days", paise: 29900, days: 14 },
  pass15: { label: "15 days", paise: 29900, days: 15, old: true }, // only for the labels of older payments
  p3: { label: "3 days", paise: 1900, days: 3 }, // one-time pass
  p15: { label: "15 days", paise: 4900, days: 15 }, // one-time pass
};

/** Adds `days` to the user's pass (from now, or from the end of the current pass). Returns the updated user. */
export async function extendAccess(env, userId, days, isTrial) {
  return env.DB.prepare(
    `UPDATE users
        SET access_until = MAX(access_until, ?) + ?,
            trial_used = CASE WHEN ? THEN 1 ELSE trial_used END
      WHERE id = ? RETURNING *`
  ).bind(Date.now(), days * DAY_MS, isTrial ? 1 : 0, userId).first();
}

/** Calls the Razorpay REST API with the key id + secret. Returns { ok, status, data }. */
export async function rzpApi(env, method, path, body) {
  let res;
  try {
    res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw httpError(502, "Could not reach Razorpay. Please try again.");
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
