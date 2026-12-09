-- A user logs in with a phone number (OTP) or an email + password; at least one of the two is set.
-- Databases made before phone login: run migrations/0001_phone_login.sql once.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT UNIQUE,
  phone         TEXT UNIQUE,                -- +919876543210
  name          TEXT NOT NULL,
  pw_hash       TEXT NOT NULL DEFAULT '',   -- pbkdf2$iterations$salt$hash ('' for phone-only accounts)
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
  access_until INTEGER,
  subscription_id TEXT                      -- Razorpay subscription id, for autopay debits
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id, id DESC);
-- One Razorpay payment is credited once, however it arrives (Checkout, webhook, invoice check).
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_payment_id ON payments (payment_id) WHERE payment_id IS NOT NULL;

-- Autopay (Razorpay Subscriptions)
CREATE TABLE IF NOT EXISTS subscriptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ref        TEXT NOT NULL UNIQUE,          -- our id, also in Razorpay notes.ref
  user_id    INTEGER NOT NULL REFERENCES users(id),
  rzp_id     TEXT NOT NULL UNIQUE,          -- sub_...
  trial      INTEGER NOT NULL DEFAULT 0,    -- started with the Rs 1 trial addon
  status     TEXT NOT NULL,                 -- created | authenticated | active | pending | halted | cancelled | completed | ...
  start_at   INTEGER,                       -- ms; first Rs 299 debit
  charge_at  INTEGER,                       -- ms; next debit (from Razorpay)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  synced_at  INTEGER,
  ended_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions (user_id, id DESC);

-- Small key/value store (e.g. the Razorpay plan id created for autopay)
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments (order_id);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Email login codes (src/login.js); one live code per email.
CREATE TABLE IF NOT EXISTS email_otps (
  email      TEXT PRIMARY KEY,
  code_hash  TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  tries      INTEGER NOT NULL DEFAULT 0,
  sent_at    INTEGER NOT NULL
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
  video_key   TEXT,                         -- recorded video in Google Drive (src/video.js)
  video_type  TEXT,
  video_size  INTEGER,
  series_id   TEXT,                         -- episode 1's id; every episode of a series shares it
  episode     INTEGER NOT NULL DEFAULT 1,
  format      TEXT NOT NULL DEFAULT 'wide', -- 'vertical' (9:16, phones) | 'wide' (16:9, older stories)
  views       INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS idx_stories_series ON stories (series_id, episode);

-- Likes and "My List" are per series; watch progress is per episode ("Continue watching").
CREATE TABLE IF NOT EXISTS story_likes (
  user_id    INTEGER NOT NULL,
  series_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, series_id)
);
CREATE TABLE IF NOT EXISTS story_saves (
  user_id    INTEGER NOT NULL,
  series_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, series_id)
);
CREATE TABLE IF NOT EXISTS watch_progress (
  user_id    INTEGER NOT NULL,
  story_id   TEXT NOT NULL,
  series_id  TEXT NOT NULL,
  position   REAL NOT NULL,
  duration   REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, story_id)
);
CREATE INDEX IF NOT EXISTS idx_progress_user ON watch_progress (user_id, updated_at DESC);

-- Story pictures + narration when no R2 bucket is bound (see src/media.js).
CREATE TABLE IF NOT EXISTS media (
  key TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

-- Story media saved in Google Drive (src/drive.js): our key -> Drive file id.
CREATE TABLE IF NOT EXISTS drive_files (
  key TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- A story video on its way to Google Drive (src/video.js).
CREATE TABLE IF NOT EXISTS video_uploads (
  story_id    TEXT PRIMARY KEY,
  video_key   TEXT NOT NULL,
  session_url TEXT NOT NULL,
  type        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  next        INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);


-- Videos made in the studio, waiting to be pulled into Google Drive (src/video.js importVideoStep).
CREATE TABLE IF NOT EXISTS video_imports (
  story_id TEXT PRIMARY KEY,
  url      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_parts (
  story_id TEXT NOT NULL,
  n        INTEGER NOT NULL,   -- 512 KiB pieces of a studio video, in order
  data     BLOB NOT NULL,
  PRIMARY KEY (story_id, n)
);
