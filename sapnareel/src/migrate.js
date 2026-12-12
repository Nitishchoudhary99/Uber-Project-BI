// Brings an older database up to date, once per Worker instance, so a Git auto-deploy needs no
// manual SQL step. Each step checks first and is safe to run again.

import { ensureQualityTables } from "./quality.js";

let ready = null;

export function ensureSchema(env) {
  if (!ready) {
    ready = Promise.all([phoneLogin(env), emailOtps(env), storyVideos(env).then(() => storySeries(env)), ensureQualityTables(env)]).catch((err) => {
      ready = null; // try again on the next request
      throw err;
    });
  }
  return ready;
}

// Dec 2026: email optional, users.phone added (same SQL as migrations/0001_phone_login.sql).
async function phoneLogin(env) {
  const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('users')").all();
  const names = (cols.results || []).map((c) => c.name);
  if (!names.length || names.includes("phone")) return;
  try {
    await env.DB.batch([
      env.DB.prepare("PRAGMA defer_foreign_keys = on"),
      env.DB.prepare(`CREATE TABLE users_new (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        email         TEXT UNIQUE,
        phone         TEXT UNIQUE,
        name          TEXT NOT NULL,
        pw_hash       TEXT NOT NULL DEFAULT '',
        pw_changed_at INTEGER NOT NULL,
        access_until  INTEGER NOT NULL DEFAULT 0,
        trial_used    INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL
      )`),
      env.DB.prepare(`INSERT INTO users_new (id, email, name, pw_hash, pw_changed_at, access_until, trial_used, created_at)
        SELECT id, email, name, pw_hash, pw_changed_at, access_until, trial_used, created_at FROM users`),
      env.DB.prepare("DROP TABLE users"),
      env.DB.prepare("ALTER TABLE users_new RENAME TO users"),
      env.DB.prepare("PRAGMA defer_foreign_keys = off"),
    ]);
    console.log("Database updated for phone login.");
  } catch (err) {
    // Another instance may have done it at the same moment.
    const again = await env.DB.prepare("SELECT name FROM pragma_table_info('users') WHERE name = 'phone'").first();
    if (!again) throw err;
  }
}

// Dec 2026: email OTP codes (src/login.js).
async function emailOtps(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS email_otps (
  email      TEXT PRIMARY KEY,
  code_hash  TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  tries      INTEGER NOT NULL DEFAULT 0,
  sent_at    INTEGER NOT NULL
)`).run();
}

// Dec 2026: story videos in Google Drive (src/video.js).
async function storyVideos(env) {
  const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('stories')").all();
  const names = (cols.results || []).map((c) => c.name);
  if (names.length && !names.includes("video_key")) {
    await env.DB.batch(["video_key TEXT", "video_type TEXT", "video_size INTEGER"].map((c) =>
      env.DB.prepare(`ALTER TABLE stories ADD COLUMN ${c}`)))
      .catch(async (err) => {
        // Another instance may have added them at the same moment.
        const again = await env.DB.prepare("SELECT name FROM pragma_table_info('stories') WHERE name = 'video_key'").first();
        if (!again) throw err;
      });
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS video_uploads (
  story_id    TEXT PRIMARY KEY,
  video_key   TEXT NOT NULL,
  session_url TEXT NOT NULL,
  type        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  next        INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
)`).run();
}


// Dec 2026: KahaniTV series (episodes), likes, My List, watch progress, vertical videos.
async function storySeries(env) {
  const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('stories')").all();
  const names = (cols.results || []).map((c) => c.name);
  const add = [
    ["series_id", "series_id TEXT"],
    ["episode", "episode INTEGER NOT NULL DEFAULT 1"],
    ["format", "format TEXT NOT NULL DEFAULT 'wide'"],
    ["views", "views INTEGER NOT NULL DEFAULT 0"],
  ].filter(([name]) => names.length && !names.includes(name));
  for (const [name, def] of add) {
    await env.DB.prepare(`ALTER TABLE stories ADD COLUMN ${def}`).run().catch(async (err) => {
      // Another instance may have added it at the same moment.
      const again = await env.DB.prepare("SELECT name FROM pragma_table_info('stories') WHERE name = ?").bind(name).first();
      if (!again) throw err;
    });
  }
  await env.DB.batch([
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_stories_series ON stories (series_id, episode)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS story_likes (
  user_id    INTEGER NOT NULL,
  series_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, series_id)
)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS story_saves (
  user_id    INTEGER NOT NULL,
  series_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, series_id)
)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS watch_progress (
  user_id    INTEGER NOT NULL,
  story_id   TEXT NOT NULL,
  series_id  TEXT NOT NULL,
  position   REAL NOT NULL,
  duration   REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, story_id)
)`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_progress_user ON watch_progress (user_id, updated_at DESC)"),
  ]);
}
