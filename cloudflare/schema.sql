-- WorkLog Pro on Cloudflare D1 (SQLite). Applied with:
--   npx wrangler d1 execute worklogpro --remote --file=cloudflare/schema.sql
-- Idempotent (IF NOT EXISTS everywhere), so re-running it is safe.
--
-- This is the server contract from core/backend-supabase.js's header,
-- items 1-9, in SQLite form. D1 has no row-level security: every query in
-- cloudflare/src/data.js adds `user_id = ?` itself (contract item 2).
--
-- Timestamps are ISO-8601 TEXT, always in Date#toISOString() form
-- ("2026-12-17T12:00:00.000Z"), so text comparison = time comparison.
-- The Worker normalizes every timestamp it stores to that form.

-- ---------------------------------------------------------------
-- Auth (self-built, see cloudflare/src/auth.js)
-- ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,               -- uuid; Supabase's auth.users id is kept on data copy
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT,                           -- "pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>"
  created_at    TEXT NOT NULL
);

-- Only a SHA-256 of the session token is stored: a leaked database dump
-- can't be replayed as a login.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

-- Failed sign-in counters, per email and per IP, in fixed windows.
CREATE TABLE IF NOT EXISTS auth_attempts (
  key          TEXT PRIMARY KEY,                -- "email:<lowercased>" | "ip:<address>"
  count        INTEGER NOT NULL,
  window_start TEXT NOT NULL
);

-- ---------------------------------------------------------------
-- Data (contract item 1). Every table: id (uuid from the client's
-- syncId), user_id (from the session, never from the client), updated_at
-- (CLIENT edit time, LWW key), deleted_at (soft delete), server_updated_at
-- (arrival time, pull cursor — item 8).
-- ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS projects (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  name              TEXT,
  hourly_rate       REAL,
  created_at        TEXT,
  updated_at        TEXT NOT NULL,
  deleted_at        TEXT,
  server_updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_user_cursor_idx ON projects(user_id, server_updated_at);

CREATE TABLE IF NOT EXISTS shifts (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  project_id        TEXT,
  status            TEXT NOT NULL CHECK (status IN ('active', 'completed')),
  clock_in          TEXT,
  clock_out         TEXT,
  break_start       TEXT,
  total_break_ms    INTEGER NOT NULL DEFAULT 0,
  notes             TEXT,
  hourly_rate       REAL,                       -- the rate it was billed at; never re-priced
  created_at        TEXT,
  updated_at        TEXT NOT NULL,
  deleted_at        TEXT,
  server_updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS shifts_user_cursor_idx ON shifts(user_id, server_updated_at);
-- Contract item 5: one active, non-deleted shift per user.
CREATE UNIQUE INDEX IF NOT EXISTS shifts_one_active_idx
  ON shifts(user_id) WHERE status = 'active' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS expenses (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  project_id        TEXT,
  amount            REAL,
  description       TEXT,
  expense_date      TEXT,
  receipt_id        TEXT,   -- R2 key suffix (<user_id>/<receipt_id>); never cleared by a null push
  file_name         TEXT,
  file_type         TEXT,
  created_at        TEXT,
  updated_at        TEXT NOT NULL,
  deleted_at        TEXT,
  server_updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS expenses_user_cursor_idx ON expenses(user_id, server_updated_at);

CREATE TABLE IF NOT EXISTS invoices (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL,
  project_id             TEXT,
  invoice_number         INTEGER NOT NULL,      -- set on insert, never changed after
  language               TEXT,
  discount               REAL,
  include_signature      INTEGER,               -- 0/1
  line_items             TEXT,                  -- JSON: { meta, items }
  allow_duplicate_number INTEGER,               -- NULL/0 = false ("Keep both numbers")
  created_at             TEXT,
  updated_at             TEXT NOT NULL,
  deleted_at             TEXT,
  server_updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS invoices_user_cursor_idx ON invoices(user_id, server_updated_at);
-- Contract item 5: one invoice number per user, unless flagged.
CREATE UNIQUE INDEX IF NOT EXISTS invoices_user_number_idx
  ON invoices(user_id, invoice_number)
  WHERE deleted_at IS NULL AND coalesce(allow_duplicate_number, 0) = 0;

-- Singleton per user (business name + signature).
CREATE TABLE IF NOT EXISTS user_settings (
  user_id           TEXT PRIMARY KEY,
  business_name     TEXT,
  signature_image   TEXT,
  updated_at        TEXT NOT NULL,
  server_updated_at TEXT NOT NULL
);

-- Contract item 6: the last invoice number handed out, per user.
CREATE TABLE IF NOT EXISTS invoice_counters (
  user_id TEXT PRIMARY KEY,
  n       INTEGER NOT NULL
);

-- ---------------------------------------------------------------
-- Phone notifications (cloudflare/src/push.js)
-- ---------------------------------------------------------------

-- The server's own notification key pair, made on first use.
CREATE TABLE IF NOT EXISTS push_keys (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  public_key  TEXT NOT NULL,
  private_jwk TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- One row per device that turned notifications on.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint       TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  token_hash     TEXT NOT NULL,               -- the session it belongs to; ends with it
  p256dh         TEXT NOT NULL,
  auth           TEXT NOT NULL,
  break_minutes  REAL NOT NULL,               -- this device's limits, 0 = off
  shift_hours    REAL NOT NULL,
  created_at     TEXT NOT NULL,
  reminder_key   TEXT,                        -- "break:<ms>" | "shift:<ms>" last notified about
  reminder_count INTEGER NOT NULL DEFAULT 0,
  reminder_at    TEXT,
  muted_key      TEXT                         -- the one the user said is right
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id);
