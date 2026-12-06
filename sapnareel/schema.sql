CREATE TABLE IF NOT EXISTS stories (
  id          TEXT PRIMARY KEY,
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
