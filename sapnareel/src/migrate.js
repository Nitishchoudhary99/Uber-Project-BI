// Brings an older database up to date, once per Worker instance, so a Git auto-deploy needs no
// manual SQL step. Each step checks first and is safe to run again.

let ready = null;

export function ensureSchema(env) {
  if (!ready) {
    ready = Promise.all([phoneLogin(env), emailOtps(env), storyVideos(env)]).catch((err) => {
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

