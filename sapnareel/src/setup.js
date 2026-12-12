// GET /api/setup: which settings are in place (yes/no and the names still missing; never values).
// Shown on #/setup. Admins only, or anyone logged in while no admin is set yet.

import { json, httpError, isMock } from "./util.js";
import { currentUser, isAdmin } from "./auth.js";
import { googleLoginReady } from "./login.js";
import { driveConfigured } from "./drive.js";
import { cashfreeReady, cashfreeEnv } from "./cashfree.js";
import { autopayMode } from "./autopay.js";

export async function setupStatus(request, env) {
  const user = await currentUser(env, request);
  const noAdminYet = !env.ADMIN_EMAILS && !env.ADMIN_PHONES;
  if (!user) throw httpError(401, "Please log in first.", "login");
  if (!isAdmin(env, user) && !noAdminYet) throw httpError(403, "Admins only.");

  const has = (name) => !!env[name];
  const missing = (...names) => names.filter((n) => !has(n));
  const host = new URL(request.url).host;
  const setting = async (k) => !!(await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(k).first().catch(() => null));
  const keyMode = String(env.RAZORPAY_KEY_ID || "").startsWith("rzp_live_") ? "live" : env.RAZORPAY_KEY_ID ? "test" : "";

  const item = (group, label, missingNames, extra = {}) => ({ group, label, done: missingNames.length === 0, missing: missingNames, ...extra });
  const items = [
    item("Basics", "Login cookies (SESSION_SECRET)", missing("SESSION_SECRET")),
    item("Basics", "Admin (you)", has("ADMIN_EMAILS") || has("ADMIN_PHONES") ? [] : ["ADMIN_EMAILS or ADMIN_PHONES"],
      { note: "Secret with your email and/or mobile number." }),
    item("Basics", "Workers AI", env.AI ? [] : ["ai binding"]),

    item("Login", "Continue with Google", googleLoginReady(env) ? [] : missing("GDRIVE_CLIENT_ID", "GDRIVE_CLIENT_SECRET"),
      { note: `Google Cloud → the ERP OAuth client → Authorized redirect URIs: https://${host}/api/auth/google/callback. Consent screen: In production.`, always: true }),
    item("Login", "Email login code", missing("RESEND_API_KEY", "MAIL_FROM"),
      { note: "resend.com: verify docbrisk.com, create an API key. MAIL_FROM e.g. KahaniTV <login@docbrisk.com>." }),
    item("Login", "Mobile number + OTP (optional, SMS is paid)", missing("FIREBASE_API_KEY", "FIREBASE_PROJECT_ID"), { optional: true }),

    item("Payments", "Cashfree keys (autopay)", missing("CASHFREE_APP_ID", "CASHFREE_SECRET_KEY"),
      { note: cashfreeReady(env) ? `Using ${cashfreeEnv(env)} keys. Webhook URL https://${host}/api/billing/cashfree/webhook` : "Cashfree dashboard → Payment Gateway → Developers → API Keys. Subscriptions must be activated." }),
    item("Payments", "Payments switched on", env.PAYMENTS_PAUSED === "1" ? ["Switch payments on (Cashfree step below)"] : autopayMode(env) === "off" ? ["Cashfree keys"] : []),
    item("Payments", "Razorpay keys (not needed with Cashfree)", cashfreeReady(env) ? [] : missing("RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"),
      { optional: true, note: keyMode ? `Using ${keyMode} keys.` : "Razorpay Dashboard → Account & Settings → API Keys. Subscriptions must be enabled." }),
    item("Payments", "Razorpay webhook (not needed with Cashfree)", cashfreeReady(env) ? [] : missing("RAZORPAY_WEBHOOK_SECRET"),
      { optional: true, note: `Webhook URL https://${host}/api/billing/webhook, events subscription.*` }),
    item("Payments", "Business details on Contact / Terms pages", missing("BUSINESS_NAME", "SUPPORT_EMAIL", "SUPPORT_PHONE", "BUSINESS_ADDRESS"),
      { note: "Text variables. The payment gateway checks these pages before going live." }),

    item("Storage", "Google Drive client", driveConfigured(env) ? [] : missing("GDRIVE_CLIENT_ID", "GDRIVE_CLIENT_SECRET"),
      { note: `Same client; redirect URI https://${host}/api/admin/drive/callback`, always: true }),
    item("Storage", "Google Drive connected (story videos, pictures, backups)", (await setting("drive_refresh_token")) ? [] : ["Connect Google Drive on #/admin"]),
  ];
  return json({ mock: isMock(env), items, ready: items.every((i) => i.done || i.optional) });
}
