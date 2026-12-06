-- Phone + OTP login: email becomes optional and users get a phone column.
-- The Worker does this by itself on its first request (src/migrate.js); to do it by hand instead,
-- run once on a database made before December 2026:
--   npx wrangler d1 execute sapnareel --remote --file=migrations/0001_phone_login.sql
-- SQLite cannot drop NOT NULL in place, so the table is rebuilt (rows and ids are kept).
PRAGMA defer_foreign_keys = on;

CREATE TABLE users_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT UNIQUE,
  phone         TEXT UNIQUE,
  name          TEXT NOT NULL,
  pw_hash       TEXT NOT NULL DEFAULT '',
  pw_changed_at INTEGER NOT NULL,
  access_until  INTEGER NOT NULL DEFAULT 0,
  trial_used    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
INSERT INTO users_new (id, email, name, pw_hash, pw_changed_at, access_until, trial_used, created_at)
  SELECT id, email, name, pw_hash, pw_changed_at, access_until, trial_used, created_at FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

PRAGMA defer_foreign_keys = off;
