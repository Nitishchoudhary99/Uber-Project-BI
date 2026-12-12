// Quality Check agent (#/admin/quality): an AI script editor plus audio / video checks for every episode.
//
//   Script: Claude (or Gemini) reads the whole series and reviews a few episodes at a time: plot holes,
//           continuity, Hindi, pacing, the hook and the cliffhanger. Each problem comes with a rewritten line.
//   Audio / video: the admin's browser measures each episode's file (loudness, peaks, silences,
//           black or frozen picture, size) and saves the numbers here (public/quality.js).
//   Fixes:  the admin approves a fix; the studio (studio/qc.mjs) pulls approved fixes, applies them to the
//           series script, re-makes the episode and marks the fix done.
//
//   GET  /api/admin/quality                 reviewers + every series with its latest scores
//   GET  /api/admin/quality/series/:id      episodes, scenes, latest reports, fixes
//   POST /api/admin/quality/review          { series_id, from, to, provider } -> AI script review
//   POST /api/admin/quality/media           { story_id, score, metrics, issues } (measured in the browser)
//   POST /api/admin/quality/fix             { story_id, scene, kind, problem, fix } -> approved fix
//   POST /api/admin/quality/fix/:id         { status: "rejected" | "approved" | "done" }
//   GET  /api/studio/qc-fixes               approved fixes (x-studio-key), for studio/qc.mjs
//   POST /api/studio/qc-fixes/:id/done      the studio re-made it

import { json, httpError, readJson, sameText } from "./util.js";
import { requireUser, isAdmin } from "./auth.js";
import { claudeReady, claudeJson, CLAUDE_MODEL } from "./claude.js";
import { geminiReady, geminiJson } from "./gemini.js";

const SERIES = "COALESCE(series_id, id)";
const MAX_BATCH = 6;

export async function ensureQualityTables(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS qc_reports (
  story_id   TEXT NOT NULL,      -- the episode, or the series id for series-wide notes
  kind       TEXT NOT NULL,      -- 'script' | 'media' | 'series'
  series_id  TEXT NOT NULL,
  score      REAL,               -- 0..10
  summary    TEXT,
  report     TEXT NOT NULL,      -- JSON
  model      TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (story_id, kind)
)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS qc_fixes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  series_id  TEXT NOT NULL,
  story_id   TEXT NOT NULL,
  episode    INTEGER NOT NULL,
  scene      INTEGER,            -- 1-based; NULL for the whole episode
  kind       TEXT NOT NULL,      -- 'narration' | 'audio' | 'video'
  problem    TEXT NOT NULL,
  fix        TEXT NOT NULL,      -- new narration, or what the studio should do
  status     TEXT NOT NULL DEFAULT 'approved', -- approved | done | rejected
  created_at INTEGER NOT NULL,
  done_at    INTEGER
)`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_qc_reports_series ON qc_reports (series_id, kind)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_qc_fixes_status ON qc_fixes (status, series_id)"),
  ]);
}

export async function routeQuality(request, env, path) {
  const user = await requireUser(env, request);
  if (!isAdmin(env, user)) throw httpError(403, "Admins only.");
  const m = request.method;
  let p;
  if (m === "GET" && path === "/api/admin/quality") return json(await overview(env));
  if (m === "GET" && (p = path.match(/^\/api\/admin\/quality\/series\/([\w-]{8,64})$/))) return json(await seriesDetail(env, p[1]));
  if (m === "POST" && path === "/api/admin/quality/review") return review(request, env);
  if (m === "POST" && path === "/api/admin/quality/media") return saveMedia(request, env);
  if (m === "POST" && path === "/api/admin/quality/fix") return addFix(request, env);
  if (m === "POST" && (p = path.match(/^\/api\/admin\/quality\/fix\/(\d+)$/))) return setFix(request, env, Number(p[1]));
  throw httpError(404, "Not found");
}

/** The studio's side (header x-studio-key = STUDIO_KEY). */
export async function routeStudioFixes(request, env, path) {
  const given = request.headers.get("x-studio-key") || "";
  if (!env.STUDIO_KEY || !sameText(given, env.STUDIO_KEY)) throw httpError(403, "Not allowed.");
  let p;
  if (request.method === "GET" && path === "/api/studio/qc-fixes") {
    const { results } = await env.DB.prepare(
      `SELECT f.*, s.title FROM qc_fixes f JOIN stories s ON s.id = f.story_id
        WHERE f.status = 'approved' ORDER BY f.series_id, f.episode, f.scene`).all();
    return json({ fixes: results });
  }
  if (request.method === "POST" && (p = path.match(/^\/api\/studio\/qc-fixes\/(\d+)\/done$/))) {
    await env.DB.prepare("UPDATE qc_fixes SET status = 'done', done_at = ? WHERE id = ?").bind(Date.now(), Number(p[1])).run();
    return json({ ok: true });
  }
  throw httpError(404, "Not found");
}

// ---------- Reading ----------

async function overview(env) {
  const [series, reports, fixes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${SERIES} AS series_id, COUNT(*) AS episodes, SUM(video_key IS NOT NULL) AS videos,
              MAX(CASE WHEN episode = 1 OR series_id IS NULL THEN title END) AS title, MAX(lang) AS lang
         FROM stories WHERE status = 'ready' GROUP BY ${SERIES} HAVING COUNT(*) > 1 OR MAX(video_key) IS NOT NULL
        ORDER BY MAX(created_at) DESC LIMIT 100`),
    env.DB.prepare("SELECT series_id, kind, COUNT(*) AS n, AVG(score) AS avg, MIN(score) AS min, MAX(created_at) AS at FROM qc_reports GROUP BY series_id, kind"),
    env.DB.prepare("SELECT series_id, status, COUNT(*) AS n FROM qc_fixes GROUP BY series_id, status"),
  ]);
  const rep = (sid, kind) => reports.results.find((r) => r.series_id === sid && r.kind === kind) || null;
  const fix = (sid, status) => fixes.results.find((r) => r.series_id === sid && r.status === status)?.n || 0;
  return {
    reviewers: { claude: claudeReady(env), gemini: geminiReady(env), claude_model: CLAUDE_MODEL },
    series: series.results.map((s) => ({
      ...s,
      name: seriesName(s.title),
      script: rep(s.series_id, "script"),
      media: rep(s.series_id, "media"),
      fixes_open: fix(s.series_id, "approved"),
      fixes_done: fix(s.series_id, "done"),
    })),
  };
}

async function episodesOf(env, seriesId) {
  const { results } = await env.DB.prepare(
    `SELECT id, episode, title, lang, format, video_key, video_key IS NOT NULL AS has_video, video_size
       FROM stories WHERE ${SERIES} = ? AND status = 'ready' ORDER BY episode, created_at`).bind(seriesId).all();
  if (!results.length) throw httpError(404, "Series not found.");
  return results;
}

async function seriesDetail(env, seriesId) {
  const eps = await episodesOf(env, seriesId);
  const [scenes, reports, fixes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT story_id, idx, narration FROM scenes WHERE story_id IN (SELECT id FROM stories WHERE ${SERIES} = ?) ORDER BY story_id, idx`).bind(seriesId),
    env.DB.prepare("SELECT story_id, kind, score, summary, report, model, created_at FROM qc_reports WHERE series_id = ?").bind(seriesId),
    env.DB.prepare("SELECT * FROM qc_fixes WHERE series_id = ? AND status != 'rejected' ORDER BY episode, scene, id").bind(seriesId),
  ]);
  const report = (id, kind) => {
    const r = reports.results.find((x) => x.story_id === id && x.kind === kind);
    return r ? { ...r, report: JSON.parse(r.report) } : null;
  };
  return {
    series_id: seriesId,
    name: seriesName(eps[0].title),
    notes: report(seriesId, "series"),
    episodes: eps.map((e) => ({
      ...e,
      has_video: !!e.has_video,
      scenes: scenes.results.filter((s) => s.story_id === e.id).map((s) => ({ idx: s.idx, narration: s.narration })),
      script: report(e.id, "script"),
      media: report(e.id, "media"),
    })),
    fixes: fixes.results,
  };
}

const seriesName = (title) => String(title || "").split(" — ")[0];

// ---------- AI script review ----------

const SYSTEM = `You are the head script editor of KahaniTV, an Indian app of short vertical web-series (Hindi, sometimes English).
Each episode is about 2 minutes: 4 to 8 scenes, each scene one voice-over narration over moving pictures. Words in 'single quotes' are dialogue, spoken in that character's own voice.
Your job: make every episode as gripping as the best Hindi audio-dramas and micro-dramas.

Review the episodes you are asked about, using the whole series (given below) for continuity. Look for:
- plot holes and broken continuity (names, relations, objects, dates, who knows what, rules of the ghost/mystery);
- logic problems a sharp viewer would notice;
- language: natural spoken Hindustani in Devanagari, no stiff or translated-sounding lines, no wrong gender/number agreement;
- pacing for a 2-minute reel: scene 1 must hook in the first sentence; every episode must end on a cliffhanger or strong emotional beat;
- characters that act out of character, and repetition between episodes.

Score each episode 0-10 (10 = ready for a top streaming app; 7 = good but fixable; below 6 = must fix).
List only problems worth fixing, most serious first, at most 5 per episode. For each, give "fix_narration": the complete new narration for that one scene, the same length (within 20%), same characters, keeping 'single quotes' for dialogue and the same language and script. Use "" when the fix needs more than one scene; then explain the fix in "problem".
Write "summary" and "problem" in simple Hinglish (Hindi in Latin letters) for the producer. Be specific and honest; do not praise.`;

const SCHEMA = {
  type: "object",
  properties: {
    episodes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          episode: { type: "integer" },
          score: { type: "number" },
          summary: { type: "string" },
          issues: {
            type: "array",
            items: {
              type: "object",
              properties: {
                scene: { type: "integer" },
                kind: { type: "string", enum: ["plot_hole", "continuity", "logic", "language", "pacing", "hook", "cliffhanger", "character", "other"] },
                severity: { type: "string", enum: ["high", "medium", "low"] },
                problem: { type: "string" },
                fix_narration: { type: "string" },
              },
              required: ["scene", "kind", "severity", "problem", "fix_narration"],
              additionalProperties: false,
            },
          },
        },
        required: ["episode", "score", "summary", "issues"],
        additionalProperties: false,
      },
    },
    series_notes: { type: "string" },
  },
  required: ["episodes", "series_notes"],
  additionalProperties: false,
};

async function review(request, env) {
  const b = await readJson(request);
  const seriesId = String(b.series_id || "");
  const eps = await episodesOf(env, seriesId);
  const from = Math.max(1, Number(b.from) || 1);
  const to = Math.min(Number(b.to) || from, from + MAX_BATCH - 1, eps[eps.length - 1].episode);
  const want = eps.filter((e) => e.episode >= from && e.episode <= to);
  if (!want.length) throw httpError(400, "No episodes in that range.");

  const provider = b.provider === "gemini" || (!claudeReady(env) && geminiReady(env)) ? "gemini" : "claude";
  if (provider === "claude" && !claudeReady(env)) throw httpError(400, "Add a Claude or Gemini API key on #/setup first.");
  if (provider === "gemini" && !geminiReady(env)) throw httpError(400, "Add the Gemini API key on #/setup first.");

  const { results: scenes } = await env.DB.prepare(
    `SELECT story_id, idx, narration FROM scenes WHERE story_id IN (SELECT id FROM stories WHERE ${SERIES} = ?) ORDER BY story_id, idx`
  ).bind(seriesId).all();
  // The whole series, in a fixed form, so the cached prefix is the same for every batch.
  const context = `SERIES: ${seriesName(eps[0].title)} (${eps.length} episodes)\n\n` + eps.map((e) => {
    const lines = scenes.filter((s) => s.story_id === e.id).map((s) => `  Scene ${s.idx + 1}: ${s.narration}`);
    return `EPISODE ${e.episode} — ${e.title}\n${lines.join("\n")}`;
  }).join("\n\n");
  const ask = `Review episodes ${from} to ${to} only (${want.length} episode${want.length > 1 ? "s" : ""}). Use the rest of the series for continuity.`;

  const call = provider === "gemini" ? geminiJson : claudeJson;
  let out;
  try {
    out = await call(env, { system: SYSTEM, context, ask, schema: SCHEMA, maxTokens: 16000 });
  } catch (err) {
    throw httpError(err.code === "bad_key" ? 400 : err.code === "busy" ? 429 : 502, err.message, err.code);
  }

  const now = Date.now();
  const stmts = [];
  const saved = [];
  for (const r of out.data.episodes || []) {
    const e = want.find((x) => x.episode === Number(r.episode));
    if (!e) continue;
    const score = Math.max(0, Math.min(10, Number(r.score) || 0));
    const issues = (r.issues || []).slice(0, 8).map((i) => ({ ...i, scene: Number(i.scene) || null }));
    const report = { score, summary: String(r.summary || ""), issues, provider };
    saved.push({ story_id: e.id, episode: e.episode, ...report });
    stmts.push(env.DB.prepare(
      `INSERT OR REPLACE INTO qc_reports (story_id, kind, series_id, score, summary, report, model, created_at)
       VALUES (?, 'script', ?, ?, ?, ?, ?, ?)`).bind(e.id, seriesId, score, report.summary.slice(0, 500), JSON.stringify(report), out.model, now));
  }
  if (out.data.series_notes) {
    stmts.push(env.DB.prepare(
      `INSERT OR REPLACE INTO qc_reports (story_id, kind, series_id, score, summary, report, model, created_at)
       VALUES (?, 'series', ?, NULL, ?, ?, ?, ?)`).bind(seriesId, seriesId, String(out.data.series_notes).slice(0, 2000),
      JSON.stringify({ notes: String(out.data.series_notes), provider }), out.model, now));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ provider, model: out.model, from, to, episodes: saved, series_notes: out.data.series_notes || "", usage: out.usage });
}

// ---------- Audio / video numbers from the browser ----------

async function saveMedia(request, env) {
  const b = await readJson(request);
  const story = await env.DB.prepare(`SELECT id, ${SERIES} AS series_id FROM stories WHERE id = ?`).bind(String(b.story_id || "")).first();
  if (!story) throw httpError(404, "Episode not found.");
  const issues = Array.isArray(b.issues) ? b.issues.slice(0, 20).map((i) => ({
    kind: String(i.kind || "other").slice(0, 20),
    severity: ["high", "medium", "low"].includes(i.severity) ? i.severity : "medium",
    at: Number.isFinite(Number(i.at)) ? Number(i.at) : null,
    problem: String(i.problem || "").slice(0, 300),
    fix: String(i.fix || "").slice(0, 300),
  })) : [];
  const metrics = {};
  for (const [k, v] of Object.entries(b.metrics || {}).slice(0, 30)) if (typeof v === "number" || typeof v === "string") metrics[k] = v;
  const score = Math.max(0, Math.min(10, Number(b.score) || 0));
  const summary = issues.length ? issues.map((i) => i.problem).join(" · ").slice(0, 500) : "Sab theek: awaaz aur picture dono saaf.";
  await env.DB.prepare(
    `INSERT OR REPLACE INTO qc_reports (story_id, kind, series_id, score, summary, report, model, created_at)
     VALUES (?, 'media', ?, ?, ?, ?, 'browser', ?)`).bind(story.id, story.series_id, score, summary, JSON.stringify({ score, metrics, issues }), Date.now()).run();
  return json({ ok: true, score, summary });
}

// ---------- Fixes ----------

async function addFix(request, env) {
  const b = await readJson(request);
  const story = await env.DB.prepare(`SELECT id, episode, ${SERIES} AS series_id FROM stories WHERE id = ?`).bind(String(b.story_id || "")).first();
  if (!story) throw httpError(404, "Episode not found.");
  const kind = ["narration", "audio", "video"].includes(b.kind) ? b.kind : null;
  if (!kind) throw httpError(400, "Unknown fix kind.");
  const fix = String(b.fix || "").trim();
  const problem = String(b.problem || "").trim();
  if (!fix || fix.length > 4000 || problem.length > 1000) throw httpError(400, "The fix is empty or too long.");
  const scene = b.scene == null ? null : Number(b.scene);
  if (kind === "narration" && !(scene >= 1 && scene <= 20)) throw httpError(400, "Which scene?");
  // One open fix per scene and kind: a newer one replaces it.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM qc_fixes WHERE story_id = ? AND kind = ? AND scene IS ? AND status = 'approved'").bind(story.id, kind, scene),
    env.DB.prepare(
      `INSERT INTO qc_fixes (series_id, story_id, episode, scene, kind, problem, fix, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?)`).bind(story.series_id, story.id, story.episode, scene, kind, problem, fix, Date.now()),
  ]);
  return json(await seriesDetail(env, story.series_id));
}

async function setFix(request, env, id) {
  const { status } = await readJson(request);
  if (!["rejected", "approved", "done"].includes(status)) throw httpError(400, "Unknown status.");
  const row = await env.DB.prepare("UPDATE qc_fixes SET status = ?, done_at = ? WHERE id = ? RETURNING series_id")
    .bind(status, status === "done" ? Date.now() : null, id).first();
  if (!row) throw httpError(404, "Fix not found.");
  // Old closed fixes are cleaned up now and then, so the table stays small.
  await env.DB.prepare("DELETE FROM qc_fixes WHERE status IN ('done', 'rejected') AND COALESCE(done_at, created_at) < ?").bind(Date.now() - 60 * 864e5).run();
  return json(await seriesDetail(env, row.series_id));
}
