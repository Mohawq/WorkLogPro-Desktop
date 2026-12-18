-- 2026-12-18: receipt attachments sync (files in R2, bucket
-- worklogpro-receipts, binding RECEIPTS). Applied BY HAND in the
-- dashboard's D1 console before the code that writes these columns is
-- merged (Workers Builds has no D1 permission). schema.sql already has
-- these columns for a fresh database; this file is for the live one.
-- Not idempotent: run once (SQLite has no ADD COLUMN IF NOT EXISTS).
ALTER TABLE expenses ADD COLUMN receipt_id TEXT;
ALTER TABLE expenses ADD COLUMN file_name TEXT;
ALTER TABLE expenses ADD COLUMN file_type TEXT;
