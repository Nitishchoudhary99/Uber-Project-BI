CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  pw_hash       TEXT NOT NULL,              -- pbkdf2$iterations$salt$hash
  pw_changed_at INTEGER NOT NULL,           -- ms; a change ends older sessions
  access_until  INTEGER NOT NULL DEFAULT 0, -- ms; pass is active while this is in the future
  trial_used    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ref          TEXT NOT NULL UNIQUE,        -- our id, also in Razorpay notes.ref
  user_id      INTEGER NOT NULL REFERENCES users(id),
  plan         TEXT NOT NULL,               -- 'trial' | 'pass15'
  paise        INTEGER NOT NULL,
  days         INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'created', -- 'created' | 'paid' | 'amount_mismatch'
  order_id     TEXT,                        -- Razorpay order id (order way)
  payment_id   TEXT,                        -- Razorpay payment id
  method       TEXT,
  created_at   INTEGER NOT NULL,
  paid_at      INTEGER,
  access_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments (order_id);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  k        TEXT PRIMARY KEY,
  n        INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stories (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id),
  title       TEXT NOT NULL,
  idea        TEXT NOT NULL,
  style       TEXT NOT NULL,
  lang        TEXT NOT NULL DEFAULT 'en',   -- 'en' | 'hi'
  voice       TEXT NOT NULL DEFAULT 'ai',   -- 'ai' (MeloTTS, stored) | 'browser' (device voice, live)
  mood        TEXT NOT NULL DEFAULT 'calm', -- background music mood, see public/music.js
  status      TEXT NOT NULL DEFAULT 'draft',-- 'draft' | 'ready'
  cover_key   TEXT,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS scenes (
  story_id     TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  idx          INTEGER NOT NULL,
  narration    TEXT NOT NULL,
  image_prompt TEXT NOT NULL,
  camera       TEXT NOT NULL DEFAULT 'zoom-in',
  image_key    TEXT,
  audio_key    TEXT,
  PRIMARY KEY (story_id, idx)
);

CREATE INDEX IF NOT EXISTS idx_stories_status_created ON stories (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stories_user ON stories (user_id, created_at DESC);
