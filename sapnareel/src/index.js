// KahaniTV API: Cloudflare Worker + Workers AI + D1 (+ R2 for media, optional: see media.js).
// Accounts live in src/auth.js, Razorpay passes in src/billing.js.
//
// Flow (the browser drives it step by step, so every request stays small and
// fits the free plan's limits):
//   POST /api/stories                         -> LLM writes the script (title + scenes)
//   POST /api/stories/:id/scenes/:idx/render  -> Flux paints the scene
//   PUT  /api/stories/:id/scenes/:idx/audio   -> narration made free on the creator's device (Kokoro, Hindi + English)
//   POST /api/stories/:id/scenes/:idx/voice   -> or Deepgram Aura on the server (English, for devices that can't)
//   POST /api/stories/:id/finish              -> marks the story ready for the home feed
// The "movie" is played in the browser (Ken Burns motion + narration + subtitles)
// and can be exported to a video file there, so no paid video model is needed.

import { json, httpError, isMock, clamp, readJson, randomHex, sameText } from "./util.js";
import { ensureSchema } from "./migrate.js";
import { setupStatus } from "./setup.js";
import { withSettings, routeSettings } from "./settings.js";
import { routeLogin, googleLoginReady, emailOtpReady } from "./login.js";
import { routeAuth, currentUser, requireUser, requireAccess, isAdmin, hasAccess } from "./auth.js";
import { firebaseConfig } from "./phone.js";
import { routeBilling, paymentsMode } from "./billing.js";
import { routeQuality, routeStudioFixes } from "./quality.js";
import { putMedia, deleteMediaPrefix, serveMedia } from "./media.js";
import { isHls, serveHls } from "./hls.js";
import { routeDrive, backup, moveMediaToDrive, driveReady } from "./drive.js";
import { startVideo, videoChunk } from "./video.js";

// Script writers, tried in order: Llama 4 Scout (good stories, cheaper output), then Llama 3.3.
// The fast 70B first: about 10 s for a full Hindi script (Scout took 23-45 s in Dec 2026, long enough for some
// phones and networks to drop the request). Scout stays as the fallback.
const TEXT_MODELS = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-4-scout-17b-16e-instruct"];
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
// The AI narrator is made for free on the creator's own device (public/voice-worker.js) and
// uploaded per scene. Aura (Workers AI, English only) is the fallback for devices that can't run it.
const TTS_MODEL = "@cf/deepgram/aura-1";
const TTS_SPEAKERS = { ai: "asteria", "ai-male": "orion" };
const VOICE_CHOICES = ["ai", "ai-male", "browser"];
const STUDIO_EMAIL = "studio@kahanitv.invalid"; // ".invalid" never receives mail, so nobody can log in to it
const MAX_SCENE_AUDIO = 1_900_000; // bytes; fits a D1 row when Drive/R2 are not set up
const AUDIO_TYPES = { "audio/wav": "wav", "audio/mpeg": "mp3", "audio/webm": "webm", "audio/ogg": "ogg" };

const CAMERAS = ["zoom-in", "zoom-out", "pan-left", "pan-right"];
// Background music moods; the music itself is composed in the browser (public/music.js).
const MOODS = ["calm", "happy", "adventure", "mystery", "sad", "epic", "romantic"];
const MIN_SCENES = 3;
const MAX_SCENES = 10;
const MAX_EPISODES = 30;
// A story's id, or for an episode the id of episode 1: likes, My List and the episode list hang off it.
const SERIES = "COALESCE(s.series_id, s.id)";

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
        const key = decodeURIComponent(url.pathname.slice("/media/".length));
        let req = request;
        if (/\/v\d+-\d+\.mp4$/.test(key)) throw httpError(404, "Not found"); // the light copies are sent in pieces only
        const pieces = isHls(key);
        if (pieces || /\/video\.(mp4|webm|mov)$/.test(key)) {
          // Episode videos past the free ones play only with a pass, like the story itself. A player asks
          // for many byte ranges in a row: a check that passed is remembered for 5 minutes in this isolate,
          // so the later ranges skip the database.
          const dl = !pieces && url.searchParams.has("download");
          const memo = `${key.split("/")[0]}|${request.headers.get("cookie") || ""}`;
          // The studio reads the films it makes the lighter copies from with its key.
          if (!(request.headers.has("x-studio-key") && isStudio(request, env)) && (dl || !(accessMemo.get(memo) > Date.now()))) {
            const user = await videoAccess(env, request, key.split("/")[0], dl);
            // A saved video file (?download) is for the team only; viewers save episodes inside the app.
            if (dl && !isAdmin(env, user)) {
              url.searchParams.delete("download");
              req = new Request(url.toString(), request);
            }
            if (accessMemo.size > 5000) accessMemo.clear();
            accessMemo.set(memo, Date.now() + 5 * 60e3);
          }
        }
        return pieces ? await serveHls(env, key, ctx, Number(url.searchParams.get("start"))) : await serveMedia(req, env, key, ctx);
      }
      if (url.pathname.startsWith("/api/auth/google") || url.pathname.startsWith("/api/auth/otp/")) {
        return await routeLogin(request, env, url.pathname);
      }
      if (url.pathname.startsWith("/api/auth/")) return await routeAuth(request, env, url.pathname);
      if (url.pathname.startsWith("/api/admin/settings")) return await routeSettings(request, env, rawEnv, url.pathname);
      if (url.pathname.startsWith("/api/admin/quality")) return await routeQuality(request, env, url.pathname);
      if (url.pathname.startsWith("/api/studio/qc-fixes")) return await routeStudioFixes(request, env, url.pathname);
      if (url.pathname.startsWith("/api/admin/drive")) return await routeDrive(request, env, url.pathname, ctx);
      if (url.pathname === "/api/studio/gemini" && request.method === "POST") return await studioGemini(request, env);
      if (url.pathname === "/api/studio/import-step" && request.method === "POST") return await studioImportStep(request, env);
      if (url.pathname === "/api/studio/direct-upload" && request.method === "POST") return await studioDirectUpload(request, env);
      if (url.pathname === "/api/studio/films" && request.method === "POST") return await studioFilms(request, env);
      if (url.pathname === "/api/admin/heavy-images" && request.method === "GET") {
        await requireCreator(env, request);
        // Scene pictures still in the AI's big format; the admin's browser makes light WebP copies (lightImage).
        const { results } = await env.DB.prepare(
          `SELECT story_id, idx, image_key FROM scenes WHERE image_key IS NOT NULL
             AND image_key NOT LIKE '%.webp' AND image_key NOT LIKE '%.svg' LIMIT 500`).all();
        return json({ images: results });
      }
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
      console.log("move to drive:", JSON.stringify(await moveMediaToDrive(env, 8).catch((e) => ({ error: e.message })))); // the studio's flush moves the rest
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
      free_episodes: FREE_EPISODES,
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
    if (method === "POST") {
      const user = await requireCreator(env, request);
      return keepAlive(() => createStory(request, env, user));
    }
  } else if (parts.length === 3) {
    if (method === "GET") return json(await getStory(env, id, await freeOrAccess(env, request, id)));
    if (method === "DELETE") return deleteStory(env, id, await requireAccess(env, request));
  } else if (method === "POST" && (parts[3] === "like" || parts[3] === "save") && parts.length === 4) {
    return toggleMark(request, env, id, parts[3], await requireUser(env, request));
  } else if (method === "PUT" && parts[3] === "progress" && parts.length === 4) {
    return saveProgress(request, env, id, (await freeOrAccess(env, request, id)) || (await requireUser(env, request)));
  } else if (method === "POST" && parts[3] === "finish" && parts.length === 4) {
    const user = await requireCreator(env, request);
    await requireOwner(env, id, user);
    return finishStory(env, id);
  } else if (parts[3] === "video" && parts.length === 5 && ((method === "POST" && parts[4] === "start") || (method === "PUT" && parts[4] === "chunk"))) {
    const user = await requireCreator(env, request);
    await requireOwner(env, id, user);
    return parts[4] === "start" ? startVideo(request, env, id) : videoChunk(request, env, id, url);
  } else if (method === "POST" && parts[3] === "scenes" && parts[5] === "render" && parts.length === 6) {
    const user = await requireCreator(env, request);
    await requireOwner(env, id, user);
    return renderScene(env, id, Number.parseInt(parts[4], 10));
  } else if (method === "PUT" && parts[3] === "scenes" && parts[5] === "image" && parts.length === 6) {
    const user = await requireCreator(env, request);
    await requireOwner(env, id, user);
    return saveLightImage(request, env, id, Number.parseInt(parts[4], 10));
  } else if (parts[3] === "scenes" && parts.length === 6 && ((method === "PUT" && parts[5] === "audio") || (method === "POST" && parts[5] === "voice"))) {
    const user = await requireCreator(env, request);
    await requireOwner(env, id, user);
    const idx = Number.parseInt(parts[4], 10);
    return parts[5] === "audio" ? saveSceneAudio(request, env, id, idx, url) : serverVoice(request, env, id, idx);
  }
  throw httpError(404, "Not found");
}

/**
 * Writing a script with the AI can take a while, and some phones and mobile networks drop a request that sends
 * nothing back for about 30 s. So the answer starts at once and a space (valid before JSON) goes out every
 * few seconds until it is ready. The status is then always 200: a failure comes as {error, status, code},
 * which lib.js api() turns back into an error.
 */
function keepAlive(work) {
  const enc = new TextEncoder();
  let timer = null;
  const body = new ReadableStream({
    async start(ctrl) {
      const send = (t) => { try { ctrl.enqueue(enc.encode(t)); } catch { /* the client left */ } };
      send(" ");
      timer = setInterval(() => send(" "), 4000);
      let text;
      try {
        text = await (await work()).text();
      } catch (err) {
        if (!err.status) console.error(err);
        text = JSON.stringify({ error: err.status ? err.message : "Server error", status: err.status || 500, code: err.code });
      }
      clearInterval(timer);
      send(text);
      try { ctrl.close(); } catch { /* already closed */ }
    },
    cancel() { clearInterval(timer); },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

/** Only the KahaniTV team (ADMIN_EMAILS, or the studio token) makes and edits stories; everyone else watches them. */
async function requireCreator(env, request) {
  const studio = await studioUser(env, request);
  if (studio) return studio;
  const user = await requireUser(env, request);
  if (!isAdmin(env, user)) throw httpError(403, "Only the KahaniTV team makes stories.");
  return user;
}

/**
 * "Authorization: Bearer <STUDIO_TOKEN>" lets a tool upload stories without anyone's login: it acts as the
 * "KahaniTV Studio" account, which can only make and edit its own stories (no admin pages, payments or users).
 * Set STUDIO_TOKEN (32+ characters) as a Cloudflare secret to turn it on; delete the secret to turn it off.
 */
async function studioUser(env, request) {
  const auth = request.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = String(env.STUDIO_TOKEN || "");
  if (token.length < 32 || !sameText(auth.slice(7).trim(), token)) throw httpError(401, "Wrong studio token.");
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (email, name, pw_hash, pw_changed_at, created_at) VALUES (?, 'KahaniTV Studio', '', ?, ?) ON CONFLICT (email) DO NOTHING")
    .bind(STUDIO_EMAIL, now, now).run();
  return env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(STUDIO_EMAIL).first();
}

async function requireOwner(env, id, user) {
  const row = await env.DB.prepare("SELECT user_id FROM stories WHERE id = ?").bind(id).first();
  if (!row) throw httpError(404, "Story not found");
  if (row.user_id !== user.id && !isAdmin(env, user)) throw httpError(403, "This is not your story.");
}

// ---------- Stories ----------

async function listStories(env, request) {
  const user = await currentUser(env, request);
  const uid = user ? user.id : -1;
  // Visitors who are not logged in all see the same list, so it is kept at the edge for a minute.
  const edge = !user && !isMock(env) && typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(new URL("/api/stories?guest=1", request.url).toString());
  const hit = edge && await edge.match(key).catch(() => null);
  if (hit) return json(await hit.json());
  // Every ready episode; the app groups them into series. Likes / My List / progress are this user's.
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.title, s.idea, s.lang, s.mood, s.cover_key, s.created_at,
            (SELECT substr(narration, 1, 160) FROM scenes WHERE story_id = s.id AND idx = 0) AS teaser,
            s.video_key, s.video_size, s.format, s.episode, ${SERIES} AS series_id, s.views, (s.user_id = ?1) AS mine,
            (SELECT COUNT(*) FROM story_likes l WHERE l.series_id = ${SERIES}) AS likes,
            EXISTS (SELECT 1 FROM story_likes l WHERE l.series_id = ${SERIES} AND l.user_id = ?1) AS liked,
            EXISTS (SELECT 1 FROM story_saves v WHERE v.series_id = ${SERIES} AND v.user_id = ?1) AS saved,
            p.position, p.duration, p.updated_at AS watched_at
       FROM stories s
       LEFT JOIN watch_progress p ON p.story_id = s.id AND p.user_id = ?1
      WHERE s.status = 'ready'
      ORDER BY s.created_at DESC, s.rowid DESC
      LIMIT 400`
  ).bind(uid).all();
  // The description and the opening lines are sent once per series, with its first episode: the app shows them
  // there only, and the list is half the size.
  const first = new Map();
  for (const r of results) if (!first.has(r.series_id) || r.episode < first.get(r.series_id)) first.set(r.series_id, r.episode);
  const list = results.map(({ idea, teaser, ...r }) => ({
    ...r, ...(r.episode === first.get(r.series_id) ? { idea, teaser } : {}), mine: !!r.mine, liked: !!r.liked, saved: !!r.saved,
  }));
  if (edge) await edge.put(key, json(list, 200, { "cache-control": "public, max-age=60" })).catch(() => {});
  return json(list);
}

// The first FREE_EPISODES episodes of every series (and single stories) are free for everyone, no login needed.
const FREE_EPISODES = 2;
async function freeOrAccess(env, request, id) {
  const s = await env.DB.prepare("SELECT episode FROM stories WHERE id = ?").bind(id).first();
  if (s && (s.episode || 1) <= FREE_EPISODES) return await currentUser(env, request).catch(() => null);
  return requireAccess(env, request);
}

/** Who is watching this story's video; throws for a locked episode without a pass. */
const accessMemo = new Map(); // "<story>|<cookie>" -> until: video access already checked
async function videoAccess(env, request, storyId, needUser = false) {
  const s = await env.DB.prepare("SELECT episode FROM stories WHERE id = ?").bind(storyId).first();
  if (s && (s.episode || 1) > FREE_EPISODES) return requireAccess(env, request);
  return needUser ? currentUser(env, request).catch(() => null) : null; // free episode: no sign-in needed
}

async function getStory(env, id, user = null) {
  const story = await env.DB.prepare("SELECT * FROM stories WHERE id = ?").bind(id).first();
  if (!story) throw httpError(404, "Story not found");
  const series = story.series_id || story.id;
  const uid = user ? user.id : -1;
  const [scenes, episodes, marks, progress] = await env.DB.batch([
    env.DB.prepare("SELECT idx, narration, image_prompt, camera, image_key, audio_key FROM scenes WHERE story_id = ? ORDER BY idx").bind(id),
    env.DB.prepare(
      `SELECT s.id, s.episode, s.title, s.cover_key, s.video_key, s.video_size, s.status,
              (SELECT position FROM watch_progress p WHERE p.story_id = s.id AND p.user_id = ?2) AS position,
              (SELECT duration FROM watch_progress p WHERE p.story_id = s.id AND p.user_id = ?2) AS duration,
              (SELECT updated_at FROM watch_progress p WHERE p.story_id = s.id AND p.user_id = ?2) AS watched_at
         FROM stories s WHERE ${SERIES} = ?1 AND (s.status = 'ready' OR s.id = ?3) ORDER BY s.episode, s.created_at`
    ).bind(series, uid, id),
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM story_likes WHERE series_id = ?1) AS likes,
              EXISTS (SELECT 1 FROM story_likes WHERE series_id = ?1 AND user_id = ?2) AS liked,
              EXISTS (SELECT 1 FROM story_saves WHERE series_id = ?1 AND user_id = ?2) AS saved,
              (SELECT title FROM stories WHERE id = ?1) AS series_title`
    ).bind(series, uid),
    env.DB.prepare("SELECT position, duration, updated_at AS watched_at FROM watch_progress WHERE user_id = ? AND story_id = ?").bind(uid, id),
  ]);
  const m = marks.results[0] || {};
  return {
    ...story,
    series_id: series,
    series_title: m.series_title || story.title,
    likes: m.likes || 0,
    liked: !!m.liked,
    saved: !!m.saved,
    progress: progress.results[0] || null,
    episodes: episodes.results,
    scenes: scenes.results,
  };
}

/** Like or add to My List (per series): body { on: true | false }. */
async function toggleMark(request, env, id, kind, user) {
  const row = await env.DB.prepare(`SELECT ${SERIES} AS series FROM stories s WHERE s.id = ?`).bind(id).first();
  if (!row) throw httpError(404, "Story not found");
  const body = await readJson(request);
  const table = kind === "like" ? "story_likes" : "story_saves";
  const on = body.on !== false;
  await (on
    ? env.DB.prepare(`INSERT OR IGNORE INTO ${table} (user_id, series_id, created_at) VALUES (?, ?, ?)`).bind(user.id, row.series, Date.now())
    : env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ? AND series_id = ?`).bind(user.id, row.series)).run();
  if (kind === "save") return json({ saved: on });
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM story_likes WHERE series_id = ?").bind(row.series).first();
  return json({ liked: on, likes: n });
}

/** "Continue watching": where this user is in an episode. A new watch (first time, or 6 h later) counts a view. */
async function saveProgress(request, env, id, user) {
  const body = await readJson(request);
  const duration = Number(body.duration);
  const position = Number(body.position);
  if (!(duration > 0 && duration < 36000) || !(position >= 0)) throw httpError(400, "Bad position");
  const row = await env.DB.prepare(`SELECT ${SERIES} AS series FROM stories s WHERE s.id = ?`).bind(id).first();
  if (!row) throw httpError(404, "Story not found");
  const now = Date.now();
  const last = await env.DB.prepare("SELECT updated_at FROM watch_progress WHERE user_id = ? AND story_id = ?").bind(user.id, id).first();
  const ops = [
    env.DB.prepare(
      `INSERT INTO watch_progress (user_id, story_id, series_id, position, duration, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, story_id) DO UPDATE SET position = excluded.position, duration = excluded.duration, updated_at = excluded.updated_at`
    ).bind(user.id, id, row.series, Math.min(position, duration), duration, now),
  ];
  if (!last || now - last.updated_at > 6 * 3600e3) ops.push(env.DB.prepare("UPDATE stories SET views = views + 1 WHERE id = ?").bind(id));
  await env.DB.batch(ops);
  return json({ ok: true });
}

async function createStory(request, env, user) {
  const body = await readJson(request);
  const own = body.script ? ownScript(body.script) : null; // a script written by the team, used as it is
  const idea = String(body.idea || own?.title || "").trim().slice(0, 1000);
  if (!idea && !body.continue_of) throw httpError(400, "Story idea is required");

  const count = clamp(Number.parseInt(body.scenes, 10) || 6, MIN_SCENES, MAX_SCENES);
  const chosenMood = MOODS.includes(body.mood) ? body.mood : null; // null = let the AI choose
  const id = crypto.randomUUID();
  let style, lang, voice, format, seriesId, episode, continuation = null;

  if (body.continue_of) {
    // The next episode of a series: same look, language, voice and characters; the AI carries the story on.
    const parent = await env.DB.prepare("SELECT * FROM stories WHERE id = ?").bind(String(body.continue_of)).first();
    if (!parent) throw httpError(404, "Story not found");
    await requireOwner(env, parent.id, user);
    seriesId = parent.series_id || parent.id;
    ({ style, lang, voice, format } = parent);
    const { results: eps } = await env.DB.prepare(
      `SELECT s.id, s.episode, s.title, s.mood FROM stories s WHERE ${SERIES} = ? AND s.status = 'ready' ORDER BY s.episode`
    ).bind(seriesId).all();
    if (!eps.length) throw httpError(409, "Finish the earlier episode first.");
    episode = eps[eps.length - 1].episode + 1;
    if (episode > MAX_EPISODES) throw httpError(400, `A series can have up to ${MAX_EPISODES} episodes.`);
    continuation = { episode, ...(await storySoFar(env, eps)), hint: idea };
    if (!chosenMood) body.mood = eps[eps.length - 1].mood;
  } else {
    style = String(body.style || "cinematic photoreal").trim().slice(0, 120);
    lang = body.lang === "hi" ? "hi" : "en";
    // "ai" / "ai-male": the free AI narrator (Hindi and English), saved with the story and put in the video.
    voice = VOICE_CHOICES.includes(body.voice) ? body.voice : "ai";
    format = body.format === "wide" ? "wide" : "vertical"; // vertical = full phone screen, like short-drama apps
    seriesId = id;
    episode = 1;
  }
  const cliffhanger = !!continuation || body.series === true;

  const plan = own || (isMock(env)
    ? mockPlan(continuation ? `${continuation.seriesTitle.replace(/^Demo: /, "")}, episode ${episode}` : idea, count)
    : await writeScript(env, { idea, style, count, lang, continuation, cliffhanger }));
  const mood = (MOODS.includes(body.mood) && body.mood) || plan.mood;

  await env.DB.batch([
    env.DB.prepare("INSERT INTO stories (id, user_id, title, idea, style, lang, voice, mood, format, series_id, episode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, user.id, plan.title, idea || `Episode ${episode}`, style, lang, voice, mood, format, seriesId, episode),
    ...plan.scenes.map((s, idx) =>
      env.DB.prepare("INSERT INTO scenes (story_id, idx, narration, image_prompt, camera) VALUES (?, ?, ?, ?, ?)")
        .bind(id, idx, s.narration, s.image_prompt, s.camera)
    ),
  ]);
  return json(await getStory(env, id, user), 201);
}

/** A finished script sent with the request: { title, mood?, scenes: [{ narration, image_prompt, camera? }] }. */
function ownScript(raw) {
  const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const scenes = Array.isArray(raw?.scenes) ? raw.scenes : [];
  if (scenes.length < MIN_SCENES || scenes.length > MAX_SCENES) throw httpError(400, `A script needs ${MIN_SCENES}-${MAX_SCENES} scenes.`);
  const title = text(raw.title, 120);
  if (!title) throw httpError(400, "The script needs a title.");
  return {
    title,
    mood: MOODS.includes(raw.mood) ? raw.mood : "calm",
    scenes: scenes.map((sc, i) => {
      const narration = text(sc?.narration, 700);
      const imagePrompt = text(sc?.image_prompt, 900);
      if (!narration || !imagePrompt) throw httpError(400, `Scene ${i + 1} needs narration and image_prompt.`);
      return { narration, image_prompt: imagePrompt, camera: CAMERAS.includes(sc.camera) ? sc.camera : CAMERAS[i % CAMERAS.length] };
    }),
  };
}

/** What the script writer needs to know to continue a series: the story so far and how the characters look. */
async function storySoFar(env, eps) {
  const last = eps.slice(-2);
  const { results } = await env.DB.prepare(
    `SELECT story_id, idx, narration, image_prompt FROM scenes WHERE story_id IN (${last.map(() => "?").join(",")}, ?) ORDER BY story_id, idx`
  ).bind(...last.map((e) => e.id), eps[0].id).all();
  const by = (sid) => results.filter((r) => r.story_id === sid);
  const lines = eps.slice(0, -2).map((e) => `Episode ${e.episode}: "${e.title}".`);
  for (const e of last) lines.push(`Episode ${e.episode}: "${e.title}": ${by(e.id).map((r) => r.narration).join(" ")}`);
  return {
    seriesTitle: eps[0].title,
    previously: lines.join("\n").slice(-6000),
    looks: by(eps[0].id).slice(0, 2).map((r) => r.image_prompt).join(" | ").slice(0, 1500),
  };
}

// Workers AI answers with error 4006 once the day's free allowance (shared by the whole account) is spent.
const aiUsedUp = (err) => /\b4006\b|free allocation/i.test(String(err?.message));
const AI_USED_UP = "Today's free AI limit is finished, so new stories can't be made right now. Please try again in a few hours. All episodes keep playing as usual.";

async function writeScript(env, { idea, style, count, lang, continuation = null, cliffhanger = false }) {
  const langRule =
    lang === "hi"
      ? "Write the title and every narration in Hindi using Devanagari script (for example: एक छोटी लड़की), even if the idea is typed in English letters. Never write Hindi in Roman letters. Write every image_prompt in English."
      : "Write everything in English.";

  // Plain JSON in the prompt, not response_format: Workers AI's JSON mode moved to a model that
  // returns empty or one-line scenes (seen Dec 2026), while this prompt gives full narration.
  const c = continuation;
  const system = [
    "You are a film director and storyteller writing for a short-drama app watched on phones.",
    c
      ? [
        `This is episode ${c.episode} of the series "${c.seriesTitle}". The story so far:`,
        c.previously,
        `Write episode ${c.episode} in exactly ${count} scenes. Start right where the last episode ended, keep the same characters and world, and move the story forward with a new twist.`,
        `Describe the characters in every image_prompt exactly as in these earlier frames, so they look the same: ${c.looks}`,
        c.hint ? `The creator wants this to happen in this episode: ${c.hint}` : "",
        "Give this episode its own short title (no episode number in it).",
      ].filter(Boolean).join("\n")
      : `Turn the user's idea into a short film told in exactly ${count} scenes, with a clear beginning, a turning point and ${cliffhanger ? "an ending" : "a satisfying ending"}.`,
    cliffhanger ? "Open with a strong hook in the first scene, and end the last scene on a cliffhanger that makes the viewer want the next episode." : "",
    "For each scene write:",
    "- narration: what the narrator reads aloud: 2 or 3 vivid, complete sentences, 25 to 45 words, so the scenes together tell the whole story.",
    `- image_prompt: one detailed film frame for this scene (subject, action, setting, time of day, lighting, lens, mood), in the visual style "${style}". The image model sees one image_prompt at a time and knows no names, so in every image_prompt describe each character fully (what they are, e.g. "a small brown monkey", plus size, colours and clothes), never by name alone, using the same words in every scene so they look the same. No text or captions inside the image.`,
    `- camera: one of ${CAMERAS.join(", ")}, chosen to fit the moment.`,
    `Also give the film a title and a mood for the background music: one of ${MOODS.join(", ")}.`,
    langRule,
    "Answer with one JSON object only, no markdown, in this shape:",
    '{"title": "...", "mood": "...", "scenes": [{"narration": "...", "image_prompt": "...", "camera": "..."}]}',
  ].filter(Boolean).join("\n");

  let data = null;
  for (const model of TEXT_MODELS) {
    try {
      const res = await env.AI.run(model, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: c ? `Write episode ${c.episode}.` : idea },
        ],
        max_tokens: 2500,
      });
      data = res?.response ?? res?.choices?.[0]?.message?.content;
      if (typeof data === "string") data = parseJsonLoose(data);
      if (data && Array.isArray(data.scenes) && data.scenes.some((sc) => sc?.narration && sc?.image_prompt)) break;
      data = null;
    } catch (err) {
      console.error(`Script model ${model} failed:`, err.message);
      if (aiUsedUp(err)) throw httpError(503, AI_USED_UP); // every model shares the same daily allowance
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

const GEMINI_IMAGE_MODEL = "gemini-2.5-flash-image";

/** A picture from Gemini, or null when no key is set or Gemini fails (quota, safety block, outage). */
async function geminiImage(env, prompt, format) {
  if (!env.GEMINI_API_KEY) return null;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: format === "vertical" ? "9:16" : "16:9" } },
      }),
    });
    if (!res.ok) { console.error("Gemini image failed:", res.status, (await res.text()).slice(0, 300)); return null; }
    const data = await res.json();
    const part = (data.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
    if (!part) return null;
    const type = part.inlineData.mimeType || "image/png";
    return { bytes: base64ToBytes(part.inlineData.data), type, ext: type.includes("jpeg") ? "jpg" : type.split("/")[1] || "png" };
  } catch (err) {
    console.error("Gemini image error:", err.message);
    return null;
  }
}

async function renderScene(env, id, idx) {
  if (!Number.isInteger(idx) || idx < 0) throw httpError(400, "Bad scene index");
  const story = await env.DB.prepare("SELECT style, format FROM stories WHERE id = ?").bind(id).first();
  if (!story) throw httpError(404, "Story not found");
  const scene = await env.DB.prepare("SELECT narration, image_prompt, audio_key FROM scenes WHERE story_id = ? AND idx = ?")
    .bind(id, idx).first();
  if (!scene) throw httpError(404, "Scene not found");

  let imageKey;

  if (isMock(env)) {
    imageKey = `${id}/${idx}.svg`;
    await putMedia(env, imageKey, mockImage(scene.narration, idx), "image/svg+xml");
  } else {
    const prompt = `${scene.image_prompt}. Style: ${story.style}. Cinematic film still, ${story.format === "vertical"
      ? "main subject centred and fully in frame, vertical phone-screen framing"
      : "widescreen composition"}, dramatic lighting, highly detailed, no text.`;
    // Gemini first when its key is set (no Workers AI daily limit); Workers AI if Gemini fails.
    const gem = await geminiImage(env, prompt, story.format);
    if (gem) {
      imageKey = `${id}/${idx}.${gem.ext}`;
      await putMedia(env, imageKey, gem.bytes, gem.type);
    } else {
      // Flux paints a square; vertical stories show its middle on a phone screen, so keep the subject centred.
      const img = await env.AI.run(IMAGE_MODEL, { prompt, steps: 4 }).catch((err) => {
        console.error("Image model failed:", err.message);
        throw aiUsedUp(err) ? httpError(503, AI_USED_UP) : httpError(502, "The picture could not be painted. Please try again.");
      });
      if (!img?.image) throw httpError(502, "Image model returned no image");
      imageKey = `${id}/${idx}.jpg`;
      await putMedia(env, imageKey, base64ToBytes(img.image), "image/jpeg");
    }
  }

  // Narration is added separately (saveSceneAudio / serverVoice), so a scene's audio is kept here.
  await env.DB.prepare("UPDATE scenes SET image_key = ? WHERE story_id = ? AND idx = ?").bind(imageKey, id, idx).run();
  return json({ idx, image_key: imageKey, audio_key: scene.audio_key || null });
}

/**
 * POST /api/studio/gemini { path, body, method } — the studio (studio/gemini.mjs) uses the app's Gemini key
 * without ever seeing it. Allowed only with the STUDIO_KEY secret, and only for Gemini model calls.
 */
/** POST /api/studio/import-step { story_id? } — the studio moves its waiting videos (video_parts) into Drive, one step a call. */
async function studioImportStep(request, env) {
  const given = request.headers.get("x-studio-key") || "";
  if (!env.STUDIO_KEY || !sameText(given, env.STUDIO_KEY)) throw httpError(403, "Not allowed.");
  let { story_id: id } = await readJson(request).catch(() => ({}));
  if (!id) id = (await env.DB.prepare("SELECT story_id FROM video_imports ORDER BY rowid LIMIT 1").first())?.story_id;
  if (!id) {
    // No video waiting: the pictures and narration still in the database go to Drive, a few per call
    // (each file is several database queries, and one call may make only so many).
    const m = await moveMediaToDrive(env, 6);
    return json({ done: !m.left, left: m.left || 0, media_moved: m.moved });
  }
  const { importVideoStep } = await import("./video.js");
  const r = await importVideoStep(env, id);
  const left = (await env.DB.prepare("SELECT COUNT(*) AS n FROM video_imports").first())?.n || 0;
  return json({ story_id: id, ...r, left });
}

/**
 * POST /api/studio/direct-upload { story_id, size } -> { session_url }: a Drive upload session the studio fills itself;
 * then { story_id, size, file_id } -> { done }: the uploaded file becomes the story's video. No video byte comes here.
 * With light: { level: 720 | 480, of: <size of the Full HD film> } the file is that film's lighter copy (src/hls.js).
 */
async function studioDirectUpload(request, env) {
  const given = request.headers.get("x-studio-key") || "";
  if (!env.STUDIO_KEY || !sameText(given, env.STUDIO_KEY)) throw httpError(403, "Not allowed.");
  const { story_id: id, size, file_id: fileId, light } = await readJson(request);
  const { directUploadStart, directUploadDone } = await import("./video.js");
  return json(fileId ? await directUploadDone(env, id, fileId, Number(size), light) : await directUploadStart(env, id, Number(size), light));
}

/** POST /api/studio/films -> every film's size and light copies, and the room left in Google Drive (studio/light.py). */
async function studioFilms(request, env) {
  if (!isStudio(request, env)) throw httpError(403, "Not allowed.");
  const { films } = await import("./video.js");
  return json(await films(env));
}
const isStudio = (request, env) => !!env.STUDIO_KEY && sameText(request.headers.get("x-studio-key") || "", env.STUDIO_KEY);

async function studioGemini(request, env) {
  const given = request.headers.get("x-studio-key") || "";
  if (!env.STUDIO_KEY || !env.GEMINI_API_KEY || !sameText(given, env.STUDIO_KEY)) throw httpError(403, "Not allowed.");
  const { path = "", body, method = "POST" } = await readJson(request);
  if (!/^v1beta\/(models\/[\w.-]+:(generateContent|predictLongRunning|predict)|models\/[\w.-]+\/operations\/[\w-]+|files\/[\w-]+:download)$/.test(path)) {
    throw httpError(400, "That Gemini call is not allowed.");
  }
  const res = await fetch(`https://generativelanguage.googleapis.com/${path}${path.endsWith(":download") ? "?alt=media" : ""}`, {
    method: method === "GET" ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  });
  return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") || "application/json" } });
}

const MAX_LIGHT_IMAGE = 400 * 1024;
/**
 * PUT /api/stories/:id/scenes/:idx/image — a smaller WebP copy of a scene's picture, made on the creator's or
 * admin's device (the server has no image encoder). Pictures from the AI are 0.5–1.5 MB; this makes Home fast.
 */
async function saveLightImage(request, env, id, idx) {
  const scene = await sceneRow(env, id, idx);
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "image/webp") throw httpError(415, "Send the picture as WebP.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_LIGHT_IMAGE) throw httpError(413, "The picture is too big.");
  const tag = String.fromCharCode(...bytes.slice(0, 4)) + String.fromCharCode(...bytes.slice(8, 12));
  if (tag !== "RIFFWEBP") throw httpError(400, "That is not a WebP picture.");
  const old = await env.DB.prepare("SELECT image_key FROM scenes WHERE story_id = ? AND idx = ?").bind(id, scene.idx).first();
  if (!old?.image_key) throw httpError(409, "This scene has no picture yet.");
  // A new name: media URLs are cached for good.
  const key = `${id}/${scene.idx}-${randomHex(4)}.webp`;
  await putMedia(env, key, bytes, "image/webp");
  await env.DB.batch([
    env.DB.prepare("UPDATE scenes SET image_key = ? WHERE story_id = ? AND idx = ?").bind(key, id, scene.idx),
    env.DB.prepare("UPDATE stories SET cover_key = ? WHERE id = ? AND cover_key = ?").bind(key, id, old.image_key),
  ]);
  return json({ idx: scene.idx, image_key: key });
}

/** PUT /api/stories/:id/scenes/:idx/audio?voice=ai|ai-male — narration made on the creator's device. */
async function saveSceneAudio(request, env, id, idx, url) {
  const scene = await sceneRow(env, id, idx);
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!AUDIO_TYPES[type]) throw httpError(415, "Send the narration as WAV, MP3, WebM or Ogg audio.");
  if (Number(request.headers.get("content-length")) > MAX_SCENE_AUDIO) throw httpError(413, "This scene's narration is too long.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_SCENE_AUDIO) throw httpError(413, "This scene's narration is too long.");
  if (!looksLikeAudio(bytes, type)) throw httpError(400, "That is not an audio file.");
  return json(await storeSceneAudio(env, id, scene.idx, bytes, type, url.searchParams.get("voice")));
}

/** POST /api/stories/:id/scenes/:idx/voice {voice} — the server's English voice, for devices that can't make one. */
async function serverVoice(request, env, id, idx) {
  const scene = await sceneRow(env, id, idx);
  const story = await env.DB.prepare("SELECT lang FROM stories WHERE id = ?").bind(id).first();
  if (story.lang !== "en") throw httpError(409, "The server voice speaks English only; Hindi stories use the voice made on your device.");
  const { voice } = await readJson(request).catch(() => ({}));
  if (isMock(env)) return json(await storeSceneAudio(env, id, scene.idx, silentWav(1), "audio/wav", voice));
  let bytes;
  try {
    bytes = await audioBytes(await env.AI.run(TTS_MODEL, { text: scene.narration, speaker: TTS_SPEAKERS[voice] || TTS_SPEAKERS.ai, encoding: "mp3" }));
  } catch (err) {
    console.error("Server voice failed:", err.message);
    throw httpError(502, "The server voice is not available right now (the free daily limit may be used up). Try again later.");
  }
  if (!bytes?.byteLength) throw httpError(502, "The server voice returned no audio.");
  return json(await storeSceneAudio(env, id, scene.idx, bytes, "audio/mpeg", voice));
}

async function sceneRow(env, id, idx) {
  if (!Number.isInteger(idx) || idx < 0) throw httpError(400, "Bad scene index");
  const scene = await env.DB.prepare("SELECT idx, narration FROM scenes WHERE story_id = ? AND idx = ?").bind(id, idx).first();
  if (!scene) throw httpError(404, "Scene not found");
  return scene;
}

async function storeSceneAudio(env, id, idx, bytes, type, voice) {
  // A new name each time: media URLs are cached for good, so a replaced narration must not reuse one.
  const key = `${id}/${idx}-${randomHex(4)}.${AUDIO_TYPES[type]}`;
  await putMedia(env, key, bytes, type);
  const stmts = [env.DB.prepare("UPDATE scenes SET audio_key = ? WHERE story_id = ? AND idx = ?").bind(key, id, idx)];
  if (voice === "ai" || voice === "ai-male") stmts.push(env.DB.prepare("UPDATE stories SET voice = ? WHERE id = ?").bind(voice, id));
  await env.DB.batch(stmts);
  return { idx, audio_key: key };
}

function looksLikeAudio(b, type) {
  const ascii = (at, s) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
  if (type === "audio/wav") return ascii(0, "RIFF") && ascii(8, "WAVE");
  if (type === "audio/mpeg") return ascii(0, "ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
  if (type === "audio/webm") return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
  return ascii(0, "OggS");
}

function silentWav(seconds, rate = 8000) {
  const n = Math.round(seconds * rate);
  const b = new Uint8Array(44 + n * 2);
  const v = new DataView(b.buffer);
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
  return b;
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
    env.DB.prepare("DELETE FROM watch_progress WHERE story_id = ?").bind(id),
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
