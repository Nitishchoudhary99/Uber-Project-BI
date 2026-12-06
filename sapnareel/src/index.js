// KahaniTV API: Cloudflare Worker + Workers AI + D1 (+ R2 for media, optional: see media.js).
// Accounts live in src/auth.js, Razorpay passes in src/billing.js.
//
// Flow (the browser drives it step by step, so every request stays small and
// fits the free plan's limits):
//   POST /api/stories                         -> LLM writes the script (title + scenes)
//   POST /api/stories/:id/scenes/:idx/render  -> Flux paints the scene, Deepgram Aura narrates it
//   POST /api/stories/:id/finish              -> marks the story ready for the home feed
// The "movie" is played in the browser (Ken Burns motion + narration + subtitles)
// and can be exported to a video file there, so no paid video model is needed.

import { json, httpError, isMock, clamp, readJson } from "./util.js";
import { ensureSchema } from "./migrate.js";
import { setupStatus } from "./setup.js";
import { withSettings, routeSettings } from "./settings.js";
import { routeLogin, googleLoginReady, emailOtpReady } from "./login.js";
import { routeAuth, currentUser, requireAccess, isAdmin, hasAccess } from "./auth.js";
import { firebaseConfig } from "./phone.js";
import { routeBilling, paymentsMode } from "./billing.js";
import { putMedia, deleteMediaPrefix, serveMedia } from "./media.js";
import { routeDrive, backup, moveMediaToDrive, driveReady } from "./drive.js";
import { startVideo, videoChunk } from "./video.js";

// Script writers, tried in order: Llama 4 Scout (good stories, cheaper output), then Llama 3.3.
const TEXT_MODELS = ["@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
// MeloTTS was retired on Workers AI on 2026-11-20; Aura is the English voice now.
const TTS_MODEL = "@cf/deepgram/aura-1";
const TTS_SPEAKER = "asteria";

const CAMERAS = ["zoom-in", "zoom-out", "pan-left", "pan-right"];
// Background music moods; the music itself is composed in the browser (public/music.js).
const MOODS = ["calm", "happy", "adventure", "mystery", "sad", "epic", "romantic"];
const DEFAULT_DAILY_STORY_LIMIT = 5; // per user, protects the AI budget; set DAILY_STORY_LIMIT to change
const MIN_SCENES = 3;
const MAX_SCENES = 10;

// The app moved from sapnareel.docbrisk.com to kahanitv.docbrisk.com. Pages on the old address redirect;
// /api and /media keep answering there so logins in progress and payment webhooks don't break.
const OLD_HOSTS = ["sapnareel.docbrisk.com"];
const NEW_ORIGIN = "https://kahanitv.docbrisk.com";

export default {
  async fetch(request, rawEnv, ctx) {
    const url = new URL(request.url);
    if (OLD_HOSTS.includes(url.hostname) && (request.method === "GET" || request.method === "HEAD")
      && !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/media/") && url.pathname !== "/sw.js") {
      return new Response(null, { status: 301, headers: { location: NEW_ORIGIN + url.pathname + url.search, "cache-control": "no-store" } });
    }
    try {
      if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/media/")) return rawEnv.ASSETS.fetch(request);
      if (url.pathname.startsWith("/api/")) await ensureSchema(rawEnv);
      // Keys saved on #/setup fill in what Cloudflare's settings don't have (src/settings.js).
      const env = await withSettings(rawEnv);
      if (url.pathname.startsWith("/media/")) {
        return await serveMedia(request, env, decodeURIComponent(url.pathname.slice("/media/".length)), ctx);
      }
      if (url.pathname.startsWith("/api/auth/google") || url.pathname.startsWith("/api/auth/otp/")) {
        return await routeLogin(request, env, url.pathname);
      }
      if (url.pathname.startsWith("/api/auth/")) return await routeAuth(request, env, url.pathname);
      if (url.pathname.startsWith("/api/admin/settings")) return await routeSettings(request, env, rawEnv, url.pathname);
      if (url.pathname.startsWith("/api/admin/drive")) return await routeDrive(request, env, url.pathname, ctx);
      if (url.pathname.startsWith("/api/billing/") || url.pathname.startsWith("/api/admin/")) {
        return await routeBilling(request, env, url.pathname, url);
      }
      return await routeApi(request, env, url);
    } catch (err) {
      if (!err.status) console.error(err);
      return json({ error: err.status ? err.message : "Server error", code: err.code }, err.status || 500);
    }
  },

  // Cron (wrangler.jsonc "triggers"): daily database backup to Google Drive, when connected.
  async scheduled(event, rawEnv, ctx) {
    ctx.waitUntil((async () => {
      await ensureSchema(rawEnv);
      const env = await withSettings(rawEnv);
      console.log("drive backup:", JSON.stringify(await backup(env)));
      console.log("move to drive:", JSON.stringify(await moveMediaToDrive(env, 40).catch((e) => ({ error: e.message }))));
    })());
  },
};

async function routeApi(request, env, url) {
  const { method } = request;
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "stories", id, ...]

  if (method === "GET" && url.pathname === "/api/config") {
    return json({
      mock: isMock(env),
      payments: paymentsMode(env),
      daily_limit: Number(env.DAILY_STORY_LIMIT) || DEFAULT_DAILY_STORY_LIMIT,
      firebase: firebaseConfig(env),
      google_login: googleLoginReady(env),
      google_client_id: googleLoginReady(env) ? env.GDRIVE_CLIENT_ID || env.GOOGLE_CLIENT_ID : null,
      email_otp: emailOtpReady(env),
      drive_video: await driveReady(env).catch(() => false),
      business_name: env.BUSINESS_NAME || "",
      support_email: env.SUPPORT_EMAIL || "",
      support_phone: env.SUPPORT_PHONE || "",
      business_address: env.BUSINESS_ADDRESS || "",
    });
  }
  if (method === "GET" && url.pathname === "/api/setup") return setupStatus(request, env);
  if (parts[1] !== "stories") throw httpError(404, "Not found");

  // Browsing the catalogue is open to everyone; watching and creating need an active pass.
  const id = parts[2];
  if (!id) {
    if (method === "GET") return listStories(env, request);
    if (method === "POST") return createStory(request, env, await requireAccess(env, request));
  } else if (parts.length === 3) {
    if (method === "GET") {
      await requireAccess(env, request);
      return json(await getStory(env, id));
    }
    if (method === "DELETE") return deleteStory(env, id, await requireAccess(env, request));
  } else if (method === "POST" && parts[3] === "finish" && parts.length === 4) {
    const user = await requireAccess(env, request);
    await requireOwner(env, id, user);
    return finishStory(env, id);
  } else if (parts[3] === "video" && parts.length === 5 && ((method === "POST" && parts[4] === "start") || (method === "PUT" && parts[4] === "chunk"))) {
    const user = await requireAccess(env, request);
    await requireOwner(env, id, user);
    return parts[4] === "start" ? startVideo(request, env, id) : videoChunk(request, env, id, url);
  } else if (method === "POST" && parts[3] === "scenes" && parts[5] === "render" && parts.length === 6) {
    const user = await requireAccess(env, request);
    await requireOwner(env, id, user);
    return renderScene(env, id, Number.parseInt(parts[4], 10));
  }
  throw httpError(404, "Not found");
}

async function requireOwner(env, id, user) {
  const row = await env.DB.prepare("SELECT user_id FROM stories WHERE id = ?").bind(id).first();
  if (!row) throw httpError(404, "Story not found");
  if (row.user_id !== user.id && !isAdmin(env, user)) throw httpError(403, "This is not your story.");
}

// ---------- Stories ----------

async function listStories(env, request) {
  const user = await currentUser(env, request);
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.title, s.idea, s.style, s.lang, s.mood, s.cover_key, s.created_at,
            s.video_key, (s.user_id = ?) AS mine,
            (SELECT u.name FROM users u WHERE u.id = s.user_id) AS author,
            (SELECT COUNT(*) FROM scenes c WHERE c.story_id = s.id) AS scene_count
       FROM stories s
      WHERE s.status = 'ready'
      ORDER BY s.created_at DESC, s.rowid DESC
      LIMIT 200`
  ).bind(user ? user.id : -1).all();
  return json(results.map((r) => ({ ...r, mine: !!r.mine, author: String(r.author || "KahaniTV").split(" ")[0] })));
}

async function getStory(env, id) {
  const story = await env.DB.prepare("SELECT * FROM stories WHERE id = ?").bind(id).first();
  if (!story) throw httpError(404, "Story not found");
  const { results } = await env.DB.prepare(
    "SELECT idx, narration, image_prompt, camera, image_key, audio_key FROM scenes WHERE story_id = ? ORDER BY idx"
  ).bind(id).all();
  return { ...story, scenes: results };
}

async function createStory(request, env, user) {
  const body = await readJson(request);
  const idea = String(body.idea || "").trim().slice(0, 1000);
  if (!idea) throw httpError(400, "Story idea is required");

  if (!isAdmin(env, user)) {
    const limit = Number(env.DAILY_STORY_LIMIT) || DEFAULT_DAILY_STORY_LIMIT;
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM stories WHERE user_id = ? AND created_at > ?")
      .bind(user.id, Math.floor(Date.now() / 1000) - 86400).first();
    if (n >= limit) throw httpError(429, `You can create ${limit} stories a day. Please come back tomorrow.`);
  }

  const count = clamp(Number.parseInt(body.scenes, 10) || 6, MIN_SCENES, MAX_SCENES);
  const style = String(body.style || "cinematic photoreal").trim().slice(0, 120);
  const lang = body.lang === "hi" ? "hi" : "en";
  // The Workers AI voice (Aura) is English only, so Hindi stories use the device voice.
  const voice = lang === "en" && body.voice !== "browser" ? "ai" : "browser";
  const chosenMood = MOODS.includes(body.mood) ? body.mood : null; // null = let the AI choose

  const plan = isMock(env) ? mockPlan(idea, count) : await writeScript(env, { idea, style, count, lang });
  const mood = chosenMood || plan.mood;

  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO stories (id, user_id, title, idea, style, lang, voice, mood) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, user.id, plan.title, idea, style, lang, voice, mood),
    ...plan.scenes.map((s, idx) =>
      env.DB.prepare("INSERT INTO scenes (story_id, idx, narration, image_prompt, camera) VALUES (?, ?, ?, ?, ?)")
        .bind(id, idx, s.narration, s.image_prompt, s.camera)
    ),
  ]);
  return json(await getStory(env, id), 201);
}

async function writeScript(env, { idea, style, count, lang }) {
  const langRule =
    lang === "hi"
      ? "Write the title and every narration in Hindi using Devanagari script (for example: एक छोटी लड़की), even if the idea is typed in English letters. Never write Hindi in Roman letters. Write every image_prompt in English."
      : "Write everything in English.";

  // Plain JSON in the prompt, not response_format: Workers AI's JSON mode moved to a model that
  // returns empty or one-line scenes (seen Dec 2026), while this prompt gives full narration.
  const system = [
    "You are a film director and storyteller.",
    `Turn the user's idea into a short film told in exactly ${count} scenes, with a clear beginning, a turning point and a satisfying ending.`,
    "For each scene write:",
    "- narration: what the narrator reads aloud: 2 or 3 vivid, complete sentences, 25 to 45 words, so the scenes together tell the whole story.",
    `- image_prompt: one detailed film frame for this scene (subject, action, setting, time of day, lighting, lens, mood), in the visual style "${style}". The image model sees one image_prompt at a time and knows no names, so in every image_prompt describe each character fully (what they are, e.g. "a small brown monkey", plus size, colours and clothes), never by name alone, using the same words in every scene so they look the same. No text or captions inside the image.`,
    `- camera: one of ${CAMERAS.join(", ")}, chosen to fit the moment.`,
    `Also give the film a title and a mood for the background music: one of ${MOODS.join(", ")}.`,
    langRule,
    "Answer with one JSON object only, no markdown, in this shape:",
    '{"title": "...", "mood": "...", "scenes": [{"narration": "...", "image_prompt": "...", "camera": "..."}]}',
  ].join("\n");

  let data = null;
  for (const model of TEXT_MODELS) {
    try {
      const res = await env.AI.run(model, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: idea },
        ],
        max_tokens: 2500,
      });
      data = res?.response ?? res?.choices?.[0]?.message?.content;
      if (typeof data === "string") data = parseJsonLoose(data);
      if (data && Array.isArray(data.scenes) && data.scenes.some((sc) => sc?.narration && sc?.image_prompt)) break;
      data = null;
    } catch (err) {
      console.error(`Script model ${model} failed:`, err.message);
    }
  }
  if (!data) throw httpError(502, "The script model returned an unexpected answer. Please try again.");

  const scenes = data.scenes.slice(0, count).map((s) => ({
    narration: String(s.narration || "").trim().slice(0, 600),
    image_prompt: String(s.image_prompt || "").trim().slice(0, 1500),
    camera: CAMERAS.includes(s.camera) ? s.camera : "zoom-in",
  })).filter((s) => s.narration && s.image_prompt);
  if (scenes.length === 0) throw httpError(502, "The script came back empty. Please try again.");

  return {
    title: String(data.title || idea).trim().replace(/^[:\s"']+|["'\s]+$/g, "").slice(0, 120) || idea.slice(0, 120),
    mood: MOODS.includes(data.mood) ? data.mood : "calm",
    scenes,
  };
}

async function renderScene(env, id, idx) {
  if (!Number.isInteger(idx) || idx < 0) throw httpError(400, "Bad scene index");
  const story = await env.DB.prepare("SELECT style, voice FROM stories WHERE id = ?").bind(id).first();
  if (!story) throw httpError(404, "Story not found");
  const scene = await env.DB.prepare("SELECT narration, image_prompt FROM scenes WHERE story_id = ? AND idx = ?")
    .bind(id, idx).first();
  if (!scene) throw httpError(404, "Scene not found");

  let imageKey;
  let audioKey = null;

  if (isMock(env)) {
    imageKey = `${id}/${idx}.svg`;
    await putMedia(env, imageKey, mockImage(scene.narration, idx), "image/svg+xml");
  } else {
    const img = await env.AI.run(IMAGE_MODEL, {
      prompt: `${scene.image_prompt}. Style: ${story.style}. Cinematic film still, widescreen composition, dramatic lighting, highly detailed, no text.`,
      steps: 4,
    });
    if (!img?.image) throw httpError(502, "Image model returned no image");
    imageKey = `${id}/${idx}.jpg`;
    await putMedia(env, imageKey, base64ToBytes(img.image), "image/jpeg");

    if (story.voice === "ai") {
      // If the voice fails, the scene keeps no audio and the player reads it with the device voice.
      try {
        const bytes = await audioBytes(await env.AI.run(TTS_MODEL, { text: scene.narration, speaker: TTS_SPEAKER, encoding: "mp3" }));
        if (bytes && bytes.byteLength > 0) {
          audioKey = `${id}/${idx}.mp3`;
          await putMedia(env, audioKey, bytes, "audio/mpeg");
        }
      } catch (err) {
        console.error("Voice model failed, using the device voice:", err.message);
      }
    }
  }

  await env.DB.prepare("UPDATE scenes SET image_key = ?, audio_key = ? WHERE story_id = ? AND idx = ?")
    .bind(imageKey, audioKey, id, idx).run();
  return json({ idx, image_key: imageKey, audio_key: audioKey });
}

async function finishStory(env, id) {
  const story = await getStory(env, id);
  if (story.scenes.some((s) => !s.image_key)) throw httpError(409, "Some scenes are not rendered yet");
  await env.DB.prepare("UPDATE stories SET status = 'ready', cover_key = ? WHERE id = ?")
    .bind(story.scenes[0].image_key, id).run();
  return json(await getStory(env, id));
}

async function deleteStory(env, id, user) {
  await requireOwner(env, id, user);
  await deleteMediaPrefix(env, `${id}/`);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM scenes WHERE story_id = ?").bind(id),
    env.DB.prepare("DELETE FROM video_uploads WHERE story_id = ?").bind(id),
    env.DB.prepare("DELETE FROM stories WHERE id = ?").bind(id),
  ]);
  return json({ deleted: id });
}

// ---------- Helpers ----------

/** Audio from a Workers AI voice model: a stream, bytes, or { audio: base64 }. */
async function audioBytes(out) {
  if (!out) return null;
  if (out instanceof ReadableStream) return new Uint8Array(await new Response(out).arrayBuffer());
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (ArrayBuffer.isView(out)) return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  if (typeof out.audio === "string") return base64ToBytes(out.audio);
  return null;
}

function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// ---------- Mock mode (local testing without spending neurons) ----------

function mockPlan(idea, count) {
  const beats = ["It begins quietly", "Something unexpected happens", "The stakes rise", "A hard choice", "A surprising ally", "The darkest moment", "A brave step", "The turn", "The final push", "A new beginning"];
  return {
    title: `Demo: ${idea.slice(0, 50)}`,
    mood: MOODS[idea.length % MOODS.length],
    scenes: Array.from({ length: count }, (_, i) => ({
      narration: `${beats[i % beats.length]}. This is scene ${i + 1} of a demo story about ${idea.slice(0, 80)}.`,
      image_prompt: `Demo frame ${i + 1} for: ${idea}`,
      camera: CAMERAS[i % CAMERAS.length],
    })),
  };
}

function mockImage(text, idx) {
  const hue = (idx * 47 + 200) % 360;
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="hsl(${hue},55%,30%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360},60%,12%)"/>
  </linearGradient></defs>
  <rect width="1024" height="1024" fill="url(#g)"/>
  <circle cx="${300 + idx * 60}" cy="380" r="140" fill="hsl(${(hue + 30) % 360},70%,60%)" opacity="0.35"/>
  <text x="512" y="560" font-family="sans-serif" font-size="96" fill="#fff" text-anchor="middle" opacity="0.9">Scene ${idx + 1}</text>
  <text x="512" y="640" font-family="sans-serif" font-size="30" fill="#fff" text-anchor="middle" opacity="0.7">${esc(text.slice(0, 48))}</text>
</svg>`;
}
