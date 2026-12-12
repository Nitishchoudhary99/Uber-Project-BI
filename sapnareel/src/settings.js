// Keys and details entered on the #/setup page, so the owner does not need the Cloudflare
// dashboard for them. Stored in D1 (`settings`, keys "cfg:<NAME>"); secret ones are encrypted with
// a key made from SESSION_SECRET and are never sent back to the page. A value set in Cloudflare
// (Variables and Secrets) wins over the one saved here.
//
//   GET  /api/admin/settings            fields, which are set and where (values of non-secrets only)
//   POST /api/admin/settings            { NAME: "value" | "" }  save / clear (admins only)
//   POST /api/admin/settings/check      { what: "cashfree" | "razorpay" | "resend" | "ai" }  try the keys
//   POST /api/admin/settings/webhook-secret  makes a new random Razorpay webhook secret, shown once

import { json, httpError, readJson, randomHex } from "./util.js";
import { requireUser, isAdmin } from "./auth.js";
import { encrypt, decrypt } from "./drive.js";
import { checkCashfree } from "./cashfree.js";
import { checkClaude } from "./claude.js";
import { checkGemini } from "./gemini.js";
import { PLANS } from "./access.js";

export const FIELDS = [
  { name: "GDRIVE_CLIENT_ID", group: "google", label: "Google OAuth Client ID" },
  { name: "GDRIVE_CLIENT_SECRET", group: "google", label: "Google OAuth Client secret", secret: true },
  { name: "CASHFREE_APP_ID", group: "cashfree", label: "Cashfree App ID (x-client-id)" },
  { name: "CASHFREE_SECRET_KEY", group: "cashfree", label: "Cashfree Secret key (x-client-secret)", secret: true },
  { name: "CASHFREE_WEBHOOK_SECRET", group: "cashfree", label: "Cashfree webhook secret — only if Cashfree shows a separate one (optional)", secret: true },
  { name: "CASHFREE_ENV", group: "cashfree", label: "Mode: leave empty (follows the keys), or sandbox / production" },
  { name: "PAYMENTS_PAUSED", group: "payments", label: "Payments paused (1 = paused)", toggle: true },
  { name: "RAZORPAY_KEY_ID", group: "razorpay", label: "Razorpay Key ID (rzp_live_… or rzp_test_…)" },
  { name: "RAZORPAY_KEY_SECRET", group: "razorpay", label: "Razorpay Key secret", secret: true },
  { name: "RAZORPAY_WEBHOOK_SECRET", group: "razorpay", label: "Razorpay webhook secret", secret: true },
  { name: "RESEND_API_KEY", group: "email", label: "Resend API key (re_…)", secret: true },
  { name: "MAIL_FROM", group: "email", label: "Sender, e.g. KahaniTV <login@docbrisk.com>" },
  { name: "BUSINESS_NAME", group: "business", label: "Business / legal name" },
  { name: "SUPPORT_EMAIL", group: "business", label: "Support email" },
  { name: "SUPPORT_PHONE", group: "business", label: "Support phone" },
  { name: "BUSINESS_ADDRESS", group: "business", label: "Business address" },
  { name: "FIREBASE_API_KEY", group: "sms", label: "Firebase Web API key" },
  { name: "ANTHROPIC_API_KEY", group: "ai", label: "Claude API key (sk-ant-…) — Quality Check script editor", secret: true },
  { name: "GEMINI_API_KEY", group: "ai", label: "Gemini API key (AIza…) — voices in the studio, and Quality Check if there is no Claude key", secret: true },
  { name: "OPENAI_API_KEY", group: "ai", label: "OpenAI API key (sk-…) — optional", secret: true },
  { name: "ELEVENLABS_API_KEY", group: "ai", label: "ElevenLabs API key — optional, premium Hindi voices", secret: true },
  { name: "FIREBASE_PROJECT_ID", group: "sms", label: "Firebase project ID" },
];
const BY_NAME = Object.fromEntries(FIELDS.map((f) => [f.name, f]));
const PREFIX = "cfg:";
const CACHE_MS = 30_000;

let cache = { until: 0, values: null };

async function savedValues(env) {
  if (cache.values && cache.until > Date.now()) return cache.values;
  const { results } = await env.DB.prepare("SELECT k, v FROM settings WHERE k LIKE 'cfg:%'").all();
  const values = {};
  for (const { k, v } of results) {
    const f = BY_NAME[k.slice(PREFIX.length)];
    if (!f) continue;
    try {
      values[f.name] = f.secret ? await decrypt(env, v) : v;
    } catch {
      console.error(`Setting ${f.name} could not be read (SESSION_SECRET changed?)`);
    }
  }
  cache = { until: Date.now() + CACHE_MS, values };
  return values;
}

/** `env` with the values saved on #/setup filled in where Cloudflare has none. */
export async function withSettings(env) {
  if (!env.DB || !env.SESSION_SECRET) return env;
  let saved;
  try {
    saved = await savedValues(env);
  } catch {
    return env; // settings table missing on a brand-new database: nothing saved yet
  }
  if (!Object.keys(saved).length) return env;
  return new Proxy(env, {
    get: (target, key) => (target[key] === undefined || target[key] === "") && key in saved ? saved[key] : target[key],
    has: (target, key) => key in target || key in saved,
  });
}

export async function routeSettings(request, env, rawEnv, path) {
  const user = await requireUser(env, request);
  if (!isAdmin(env, user)) throw httpError(403, "Admins only.");
  if (request.method === "GET" && path === "/api/admin/settings") return json(await list(env, rawEnv));
  if (request.method === "POST" && path === "/api/admin/settings") return save(request, env, rawEnv);
  if (request.method === "POST" && path === "/api/admin/settings/check") return check(request, env);
  if (request.method === "POST" && path === "/api/admin/settings/webhook-secret") return newWebhookSecret(env, rawEnv);
  throw httpError(404, "Not found");
}

async function list(env, rawEnv) {
  const saved = await savedValues(env);
  return {
    can_save: !!rawEnv.SESSION_SECRET,
    fields: FIELDS.map((f) => {
      const inCloudflare = !!rawEnv[f.name];
      const value = inCloudflare ? rawEnv[f.name] : saved[f.name];
      return {
        name: f.name,
        group: f.group,
        label: f.label,
        secret: !!f.secret,
        toggle: !!f.toggle,
        set: !!value,
        source: inCloudflare ? "cloudflare" : saved[f.name] ? "app" : null,
        // Secrets never leave the server; for them only the last 4 characters are shown.
        value: f.secret ? null : value || "",
        hint: f.secret && value ? `…${String(value).slice(-4)}` : null,
      };
    }),
  };
}

function cleanValue(f, raw) {
  const v = String(raw ?? "").trim();
  if (v.length > 500) throw httpError(400, `${f.label}: too long.`);
  if (!v) return v;
  if (f.name === "RAZORPAY_KEY_ID" && !/^rzp_(live|test)_\w+$/.test(v)) throw httpError(400, "Razorpay Key ID starts with rzp_live_ or rzp_test_.");
  if (f.name === "GDRIVE_CLIENT_ID" && !/\.apps\.googleusercontent\.com$/.test(v)) throw httpError(400, "Google Client ID ends with .apps.googleusercontent.com.");
  if (f.name === "RESEND_API_KEY" && !/^re_\w+/.test(v)) throw httpError(400, "Resend API keys start with re_.");
  if (f.group === "ai" && /\s/.test(v)) throw httpError(400, `${f.label.split(" — ")[0]}: remove the spaces.`);
  if (f.name === "ANTHROPIC_API_KEY" && !/^sk-ant-/.test(v)) throw httpError(400, "Claude API keys start with sk-ant-.");
  if (f.name === "SUPPORT_EMAIL" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw httpError(400, "Support email doesn't look right.");
  if (f.name.startsWith("CASHFREE_") && /\s/.test(v)) throw httpError(400, `${f.label}: remove the spaces.`);
  if (f.name === "CASHFREE_ENV" && !["sandbox", "production"].includes(v.toLowerCase())) throw httpError(400, "Mode is sandbox or production (or leave it empty).");
  if (f.name === "PAYMENTS_PAUSED" && v !== "1") throw httpError(400, "Payments paused is 1, or empty for payments on.");
  return v;
}

async function save(request, env, rawEnv) {
  if (!rawEnv.SESSION_SECRET) throw httpError(500, "SESSION_SECRET is not set, so keys can't be stored safely.");
  const body = await readJson(request);
  if (body && body.PAYMENTS_PAUSED === "") {
    if (rawEnv.PAYMENTS_PAUSED) throw httpError(409, "Payments are paused in Cloudflare (PAYMENTS_PAUSED); remove it there.");
    const ready = (env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY) || (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
    if (!ready) throw httpError(400, "Save the Cashfree keys (and press Check) before switching payments on.");
  }
  const stmts = [];
  for (const [name, raw] of Object.entries(body || {})) {
    const f = BY_NAME[name];
    if (!f) throw httpError(400, `Unknown setting ${name}.`);
    const v = cleanValue(f, raw);
    if (!v) {
      stmts.push(env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(PREFIX + name));
    } else {
      stmts.push(env.DB.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v")
        .bind(PREFIX + name, f.secret ? await encrypt(rawEnv, v) : v));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  cache = { until: 0, values: null };
  return json(await list(env, rawEnv));
}

async function newWebhookSecret(env, rawEnv) {
  if (rawEnv.RAZORPAY_WEBHOOK_SECRET) throw httpError(409, "The webhook secret is set in Cloudflare; change it there.");
  const secret = randomHex(20);
  await env.DB.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v")
    .bind(`${PREFIX}RAZORPAY_WEBHOOK_SECRET`, await encrypt(rawEnv, secret)).run();
  cache = { until: 0, values: null };
  return json({ secret }); // shown once on the admin's screen, to paste into Razorpay
}

// ---------- Trying the keys ----------

async function check(request, env) {
  const { what } = await readJson(request);
  if (what === "cashfree") return json(await checkCashfree(env, PLANS.pass.paise, PLANS.pass.days));
  if (what === "razorpay") return json(await checkRazorpay(env));
  if (what === "ai") return json(await checkAi(env));
  if (what === "resend") return json(await checkResend(env));
  throw httpError(400, "Unknown check.");
}

async function checkRazorpay(env) {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return { ok: false, message: "Add the Key ID and Key secret first." };
  const auth = `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`;
  const get = (path) => fetch(`https://api.razorpay.com/v1${path}`, { headers: { authorization: auth } });
  try {
    const keys = await get("/payments?count=1");
    if (keys.status === 401) return { ok: false, message: "Razorpay rejected the Key ID / secret. Copy them again (no spaces)." };
    if (!keys.ok) return { ok: false, message: `Razorpay answered ${keys.status}.` };
    const subs = await get("/subscriptions?count=1");
    if (!subs.ok) {
      const err = await subs.json().catch(() => ({}));
      return { ok: false, message: `Keys work, but Subscriptions are not available: ${err.error?.description || subs.status}. Ask Razorpay support to enable Subscriptions.` };
    }
    const mode = env.RAZORPAY_KEY_ID.startsWith("rzp_live_") ? "LIVE" : "TEST";
    return { ok: true, message: `Keys work (${mode} mode) and Subscriptions are enabled.${env.RAZORPAY_WEBHOOK_SECRET ? "" : " Add the webhook secret too."}` };
  } catch {
    return { ok: false, message: "Could not reach Razorpay. Try again." };
  }
}

async function checkAi(env) {
  const parts = [];
  let ok = true;
  const add = (r) => {
    parts.push(r.message);
    ok = ok && r.ok;
  };
  if (env.ANTHROPIC_API_KEY) add(await checkClaude(env));
  if (env.GEMINI_API_KEY) add(await checkGemini(env));
  for (const [name, label, url, header] of [
    ["OPENAI_API_KEY", "OpenAI", "https://api.openai.com/v1/models", (k) => ({ authorization: `Bearer ${k}` })],
    ["ELEVENLABS_API_KEY", "ElevenLabs", "https://api.elevenlabs.io/v1/user", (k) => ({ "xi-api-key": k })],
  ]) {
    if (!env[name]) continue;
    try {
      const res = await fetch(url, { headers: header(env[name]) });
      add(res.ok ? { ok: true, message: `${label} key works.` } : { ok: false, message: `${label} rejected the key (${res.status}).` });
    } catch {
      add({ ok: false, message: `Could not reach ${label}.` });
    }
  }
  if (!parts.length) return { ok: false, message: "Add at least the Claude or Gemini key." };
  return { ok, message: parts.join(" ") };
}

async function checkResend(env) {
  if (!env.RESEND_API_KEY) return { ok: false, message: "Add the Resend API key first." };
  try {
    const res = await fetch("https://api.resend.com/domains", { headers: { authorization: `Bearer ${env.RESEND_API_KEY}` } });
    if (res.status === 401 || res.status === 403) return { ok: false, message: "Resend rejected the API key (it needs Full access to list domains, or create a new key)." };
    if (!res.ok) return { ok: false, message: `Resend answered ${res.status}.` };
    const domains = (await res.json()).data || [];
    const from = /@([^>\s]+)/.exec(env.MAIL_FROM || "")?.[1]?.toLowerCase();
    if (!from) return { ok: false, message: "Add the sender (MAIL_FROM), e.g. KahaniTV <login@docbrisk.com>." };
    const d = domains.find((x) => x.name.toLowerCase() === from);
    if (!d) return { ok: false, message: `${from} is not added in Resend yet: Resend → Domains → Add domain.` };
    if (d.status !== "verified") return { ok: false, message: `${from} is in Resend but ${d.status}: add its DNS records in Cloudflare DNS, then Verify in Resend.` };
    return { ok: true, message: `Resend works and ${from} is verified.` };
  } catch {
    return { ok: false, message: "Could not reach Resend. Try again." };
  }
}
