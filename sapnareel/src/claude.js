// Claude (Anthropic API) for the Quality Check agent: reviews a series' scripts.
// Key: ANTHROPIC_API_KEY (entered on #/setup). Only this file talks to Claude.

import Anthropic from "@anthropic-ai/sdk";
import { isMock } from "./util.js";

export const CLAUDE_MODEL = "claude-opus-5-5";

export const claudeReady = (env) => !!env.ANTHROPIC_API_KEY;

const client = (env) => new Anthropic({
  apiKey: env.ANTHROPIC_API_KEY,
  maxRetries: 2,
  ...(isMock(env) && env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}), // local tests only
});

/**
 * One structured-output call: `system` (stable instructions), `context` (cached, e.g. the whole series),
 * `ask` (this chunk), `schema` (JSON schema of the answer). Returns { data, usage, model }.
 * Throws an Error with .code = "too_long" | "refused" | "bad_key" | "busy" | "failed".
 */
export async function claudeJson(env, { system, context, ask, schema, maxTokens = 16000, effort = "high" }) {
  let res;
  try {
    res = await client(env).beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: maxTokens,
      // If Claude's safety filter declines (horror stories can trip it), Anthropic re-runs the request on
      // its recommended fallback model inside the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort, format: { type: "json_schema", schema } },
      system: [
        { type: "text", text: system },
        { type: "text", text: context, cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: ask }],
    });
  } catch (err) {
    throw claudeError(err);
  }
  if (res.stop_reason === "refusal") throw coded("Claude declined to review this part.", "refused");
  if (res.stop_reason === "max_tokens") throw coded("The review was too long for one go. Review fewer episodes at a time.", "too_long");
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw coded("Claude's answer could not be read. Try again.", "failed");
  }
  return { data, usage: res.usage, model: res.model };
}

/** For #/setup: does the key work? */
export async function checkClaude(env) {
  if (!claudeReady(env)) return { ok: false, message: "Add the Claude API key first." };
  try {
    const m = await client(env).models.retrieve(CLAUDE_MODEL);
    return { ok: true, message: `Claude key works (${m.display_name || CLAUDE_MODEL} is available).` };
  } catch (err) {
    const e = claudeError(err);
    return { ok: false, message: e.message };
  }
}

function claudeError(err) {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return coded("Claude rejected the API key. Check it on #/setup (console.anthropic.com → API keys).", "bad_key");
  }
  if (err instanceof Anthropic.RateLimitError) return coded("Claude is busy (rate limit or credit). Try again in a minute.", "busy");
  if (err instanceof Anthropic.APIError) {
    return coded(`Claude error ${err.status ?? ""}: ${String(err.message || "").slice(0, 200)}`, "failed");
  }
  return coded("Could not reach Claude. Try again.", "failed");
}

function coded(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}
