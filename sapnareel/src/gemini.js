// Google Gemini for the Quality Check agent, used when there is no Claude key (or when chosen).
// Key: GEMINI_API_KEY (Cloudflare secret or #/setup). Only this file talks to Gemini for reviews.

const API = "https://generativelanguage.googleapis.com/v1beta";

export const geminiReady = (env) => !!env.GEMINI_API_KEY;

async function call(env, path, body) {
  let res;
  try {
    res = await fetch(`${API}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw coded("Could not reach Gemini. Try again.", "failed");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 400 && /api key/i.test(data?.error?.message || "")) throw coded("Gemini rejected the API key. Check it on #/setup.", "bad_key");
  if (res.status === 401 || res.status === 403) throw coded("Gemini rejected the API key. Check it on #/setup.", "bad_key");
  if (res.status === 429) throw coded("Gemini is busy (rate limit). Try again in a minute.", "busy");
  if (!res.ok) throw coded(`Gemini error ${res.status}: ${String(data?.error?.message || "").slice(0, 200)}`, "failed");
  return data;
}

/** The newest "pro" text model the key can use (looked up once per Worker instance). */
let picked = null;
export async function geminiModel(env) {
  if (env.GEMINI_REVIEW_MODEL) return env.GEMINI_REVIEW_MODEL;
  if (picked) return picked;
  const { models = [] } = await call(env, "models?pageSize=200");
  const usable = models
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-[\d.]+-pro/.test(n) && !/tts|image|audio|vision|embedding|exp|preview/.test(n));
  const version = (n) => parseFloat(n.match(/^gemini-([\d.]+)/)[1]);
  usable.sort((a, b) => version(b) - version(a) || a.length - b.length);
  picked = usable[0] || "gemini-2.5-pro";
  return picked;
}

/** Same contract as claudeJson in claude.js. */
export async function geminiJson(env, { system, context, ask, schema, maxTokens = 16000 }) {
  const model = await geminiModel(env);
  const data = await call(env, `models/${model}:generateContent`, {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: context }, { text: ask }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: openApiSchema(schema), maxOutputTokens: maxTokens },
  });
  const cand = data.candidates?.[0];
  if (cand?.finishReason === "MAX_TOKENS") throw coded("The review was too long for one go. Review fewer episodes at a time.", "too_long");
  if (cand?.finishReason === "SAFETY" || data.promptFeedback?.blockReason) throw coded("Gemini declined to review this part.", "refused");
  const text = (cand?.content?.parts || []).map((p) => p.text || "").join("");
  try {
    return { data: JSON.parse(text), usage: data.usageMetadata || null, model };
  } catch {
    throw coded("Gemini's answer could not be read. Try again.", "failed");
  }
}

export async function checkGemini(env) {
  if (!geminiReady(env)) return { ok: false, message: "Add the Gemini API key first." };
  try {
    picked = null;
    return { ok: true, message: `Gemini key works (reviews would use ${await geminiModel(env)}).` };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

// Gemini's responseSchema is an OpenAPI subset: no additionalProperties.
function openApiSchema(s) {
  if (Array.isArray(s)) return s.map(openApiSchema);
  if (!s || typeof s !== "object") return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) if (k !== "additionalProperties") out[k] = openApiSchema(v);
  return out;
}

function coded(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}
