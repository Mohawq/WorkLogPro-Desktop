-- Phone notifications for a forgotten timer (cloudflare/src/push.js).
-- Run by hand in the D1 console BEFORE merging. Adds two new tables and
-- touches no existing one. Safe to run twice. Same text as in schema.sql.

CREATE TABLE IF NOT EXISTS push_keys (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  public_key  TEXT NOT NULL,
  private_jwk TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint       TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  token_hash     TEXT NOT NULL,
  p256dh         TEXT NOT NULL,
  auth           TEXT NOT NULL,
  break_minutes  REAL NOT NULL,
  shift_hours    REAL NOT NULL,
  created_at     TEXT NOT NULL,
  reminder_key   TEXT,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  reminder_at    TEXT,
  muted_key      TEXT
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id);
