// The data half of the server contract (core/backend-supabase.js's header,
// items 1-10) on D1. Every statement here is scoped with `user_id = ?`,
// bound from the session — D1 has no row-level security, so this file IS
// the ownership check (item 2). Client-supplied user_id is never read.
//
// Rows in and out are the snake_case "wire rows" core/sync.js builds and
// applies (projectToParams(), applyShiftRow(), ...).

import { HttpError, iso, nowMs, requireUuid, toIsoOrNull } from "./http.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Item 9. A deleted record's content goes after a week. What stays is the
// empty row (id, dates of the deletion), so a device that was off for longer
// still learns about the deletion. Without it, that device found its copy
// "missing on the server" at the next start and uploaded it again
// (reconcileLocalWithServer()), bringing the record back everywhere.
export const PURGE_AFTER_MS = 7 * DAY_MS;
export const TOMBSTONE_MS = 180 * DAY_MS;

// The columns emptied at PURGE_AFTER_MS: all that say something about the
// record. The others are ids and bookkeeping, or can't be null.
const CONTENT_COLUMNS = {
  projects: ["name", "hourly_rate"],
  shifts: ["clock_in", "clock_out", "break_start", "notes", "hourly_rate"],
  expenses: ["amount", "description", "expense_date", "receipt_id", "file_name", "file_type"],
  invoices: ["discount", "line_items"],
};

// Per table: each writable column and how to read it from the request.
// "keep" columns are null-safe on update (item 4): a null push keeps the
// stored value. invoice_number is never changed after insert.
const T = {
  ts: (v, k) => toIsoOrNull(v, k),
  uuid: (v, k) => (v === null || v === undefined ? null : requireUuid(v, k)),
  text: (v, k, max = 10_000) => {
    if (v === null || v === undefined) return null;
    if (typeof v !== "string") throw new HttpError(400, "other", `${k} must be text`);
    if (v.length > max) throw new HttpError(400, "other", `${k} is too long`);
    return v;
  },
  num: (v, k) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new HttpError(400, "other", `${k} must be a number`);
    return n;
  },
  int: (v, k) => {
    const n = T.num(v, k);
    return n === null ? null : Math.trunc(n);
  },
  bool: (v) => (v === null || v === undefined ? null : v ? 1 : 0),
  json: (v, k) => {
    if (v === null || v === undefined) return null;
    const s = JSON.stringify(v);
    if (s.length > 1_500_000) throw new HttpError(400, "other", `${k} is too large`);
    return s;
  },
  status: (v) => {
    if (v !== "active" && v !== "completed") {
      throw new HttpError(400, "other", "status must be active or completed");
    }
    return v;
  },
  date: (v, k) => {
    // expenses.expense_date: a calendar date, like Postgres `date`.
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const iso10 = toIsoOrNull(v, k);
    return iso10 ? iso10.slice(0, 10) : null;
  },
};

export const TABLES = {
  projects: {
    columns: { name: T.text, hourly_rate: T.num, created_at: T.ts },
    keep: [],
  },
  shifts: {
    columns: {
      project_id: T.uuid,
      status: T.status,
      clock_in: T.ts,
      clock_out: T.ts,
      break_start: T.ts,
      total_break_ms: T.int,
      notes: T.text,
      hourly_rate: T.num,
      created_at: T.ts,
    },
    keep: ["project_id", "hourly_rate", "created_at"],
    required: ["status"],
  },
  expenses: {
    columns: {
      project_id: T.uuid,
      amount: T.num,
      description: T.text,
      expense_date: T.date,
      // Receipt attachment (the file itself is in R2, see receipts.js).
      // Null-safe: a device that doesn't have the receipt (or an older
      // app version) can never unlink it. There's no "remove receipt"
      // action in the app, so nothing legitimately sends a null to clear it.
      receipt_id: T.uuid,
      file_name: (v, k) => T.text(v, k, 500),
      file_type: (v, k) => T.text(v, k, 200),
      created_at: T.ts,
    },
    keep: ["project_id", "receipt_id", "file_name", "file_type", "created_at"],
  },
  invoices: {
    columns: {
      project_id: T.uuid,
      invoice_number: T.int,
      language: T.text,
      discount: T.num,
      include_signature: T.bool,
      line_items: T.json,
      allow_duplicate_number: T.bool,
      created_at: T.ts,
    },
    keep: ["project_id", "allow_duplicate_number", "created_at"],
    frozen: ["invoice_number"],
    required: ["invoice_number"],
  },
};

export function requireTable(name) {
  if (!Object.prototype.hasOwnProperty.call(TABLES, name)) {
    throw new HttpError(404, "other", `Unknown table: ${name}`);
  }
  return TABLES[name];
}

// SQLite row -> wire row (booleans, parsed JSON).
export function toWire(table, row) {
  if (!row) return null;
  const out = { ...row };
  if (table === "invoices") {
    out.include_signature = !!row.include_signature;
    out.allow_duplicate_number = !!row.allow_duplicate_number;
    try {
      out.line_items = row.line_items ? JSON.parse(row.line_items) : null;
    } catch (e) {
      out.line_items = null;
    }
  }
  return out;
}

// Items 3-5: LWW upsert, null-safe, uniqueness reported as error kinds.
// Only keys present in the request are written on update (like the
// Supabase RPCs' defaulted params), so a client that omits
// allow_duplicate_number never clears it.
// -> { applied: true, row } | { applied: false }
export async function upsert(env, userId, table, input) {
  const def = requireTable(table);
  const id = requireUuid(input.id, "id");
  const updatedAt = toIsoOrNull(input.updated_at, "updated_at");
  if (!updatedAt) throw new HttpError(400, "other", "updated_at is required");
  const deletedAt = toIsoOrNull(input.deleted_at, "deleted_at");
  (def.required || []).forEach((k) => {
    if (input[k] === undefined || input[k] === null) {
      throw new HttpError(400, "other", `${k} is required`);
    }
  });

  const present = Object.keys(def.columns).filter((k) => input[k] !== undefined);
  const now = iso(nowMs(env));

  // An insert writes every column (missing ones as null, with defaults
  // below); an update only touches the columns that were sent.
  const columns = Object.keys(def.columns);
  const insertCols = ["id", "user_id", ...columns, "updated_at", "deleted_at", "server_updated_at"];
  const insertVals = [
    id,
    userId,
    ...columns.map((k) => (input[k] === undefined ? null : def.columns[k](input[k], k))),
    updatedAt,
    deletedAt,
    now,
  ];
  const nowParam = insertVals.length + 1;
  const placeholders = insertCols.map((c, i) => {
    // Insert defaults: created_at = now, allow_duplicate_number = false.
    if (c === "created_at") return `coalesce(?${i + 1}, ?${nowParam})`;
    if (c === "allow_duplicate_number") return `coalesce(?${i + 1}, 0)`;
    return `?${i + 1}`;
  });
  insertVals.push(now);

  const sets = present
    .filter((k) => !(def.frozen || []).includes(k))
    .map((k) =>
      def.keep.includes(k)
        ? `${k} = coalesce(excluded.${k}, ${table}.${k})`
        : `${k} = excluded.${k}`,
    );
  sets.push(
    "updated_at = excluded.updated_at",
    "deleted_at = excluded.deleted_at", // always written; null un-deletes
    "server_updated_at = excluded.server_updated_at",
  );

  const sql =
    `INSERT INTO ${table} (${insertCols.join(", ")}) VALUES (${placeholders.join(", ")}) ` +
    `ON CONFLICT(id) DO UPDATE SET ${sets.join(", ")} ` +
    `WHERE ${table}.user_id = excluded.user_id AND excluded.updated_at > ${table}.updated_at ` +
    `RETURNING *`;

  let row;
  try {
    row = await env.DB.prepare(sql).bind(...insertVals).first();
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(String(e && e.message))) {
      if (table === "shifts") {
        throw new HttpError(409, "active-shift-exists", "Another shift is already running");
      }
      if (table === "invoices") {
        throw new HttpError(409, "duplicate-invoice-number", "Invoice number already used");
      }
    }
    throw e;
  }
  // No row back = stale (server copy is newer) — or the id belongs to
  // another user, which is reported the same way so it reveals nothing.
  if (!row) return { applied: false };
  return { applied: true, row: toWire(table, row) };
}

export async function getRow(env, userId, table, id) {
  requireTable(table);
  const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`)
    .bind(requireUuid(id, "id"), userId)
    .first();
  return toWire(table, row);
}

// Item 8: rows that ARRIVED after the cursor. The overlap window is the
// client's job (core/backend-cloudflare.js), like the Supabase adapter.
export async function listChangedSince(env, userId, table, sinceMs) {
  requireTable(table);
  const since = Number.isFinite(sinceMs) && sinceMs > 0 ? iso(sinceMs) : "";
  const { results } = await env.DB.prepare(
    `SELECT * FROM ${table} WHERE user_id = ? AND server_updated_at > ? ORDER BY server_updated_at`,
  )
    .bind(userId, since)
    .all();
  return { rows: results.map((r) => toWire(table, r)), cursorField: "server_updated_at" };
}

export async function listIdsAndTimestamps(env, userId, table) {
  requireTable(table);
  const { results } = await env.DB.prepare(
    `SELECT id, updated_at FROM ${table} WHERE user_id = ?`,
  )
    .bind(userId)
    .all();
  return results.map((r) => ({ id: r.id, updated_at: r.updated_at }));
}

export async function listActiveShifts(env, userId, limit) {
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 100;
  const { results } = await env.DB.prepare(
    `SELECT * FROM shifts WHERE user_id = ? AND status = 'active' AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT ?`,
  )
    .bind(userId, n)
    .all();
  return results.map((r) => toWire("shifts", r));
}

// Item 10: deleted rows included.
export async function listInvoicesByNumber(env, userId, invoiceNumber) {
  const n = Number(invoiceNumber);
  if (!Number.isInteger(n)) throw new HttpError(400, "other", "invoice number must be an integer");
  const { results } = await env.DB.prepare(
    "SELECT id, deleted_at, allow_duplicate_number FROM invoices WHERE user_id = ? AND invoice_number = ?",
  )
    .bind(userId, n)
    .all();
  return results.map((r) => ({
    id: r.id,
    deleted_at: r.deleted_at || null,
    allow_duplicate_number: !!r.allow_duplicate_number,
  }));
}

export async function getUserSettings(env, userId) {
  return (
    (await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(userId).first()) ||
    null
  );
}

// LWW on the singleton settings row.
export async function upsertUserSettings(env, userId, input) {
  const updatedAt = toIsoOrNull(input.updated_at, "updated_at");
  if (!updatedAt) throw new HttpError(400, "other", "updated_at is required");
  const cols = ["business_name", "signature_image"].filter((k) => input[k] !== undefined);
  const vals = cols.map((k) => T.text(input[k], k, 1_800_000));
  const now = iso(nowMs(env));
  const insertCols = ["user_id", ...cols, "updated_at", "server_updated_at"];
  const sets = [...cols, "updated_at", "server_updated_at"].map((k) => `${k} = excluded.${k}`);
  const row = await env.DB.prepare(
    `INSERT INTO user_settings (${insertCols.join(", ")})
       VALUES (${insertCols.map((_, i) => `?${i + 1}`).join(", ")})
     ON CONFLICT(user_id) DO UPDATE SET ${sets.join(", ")}
     WHERE excluded.updated_at > user_settings.updated_at
     RETURNING *`,
  )
    .bind(userId, ...vals, updatedAt, now)
    .first();
  return row ? { applied: true, row } : { applied: false };
}

// Item 6, atomic in one statement. Never hands out a number at or below
// any invoice this user already has on the server (deleted ones too), so
// invoices pushed with local numbers can't be collided with — the gap the
// Supabase counter had (duplicate #15, 2026-11-23).
export async function nextInvoiceNumber(env, userId) {
  const row = await env.DB.prepare(
    `INSERT INTO invoice_counters (user_id, n)
       VALUES (?1, (SELECT coalesce(max(invoice_number), 0) + 1 FROM invoices WHERE user_id = ?1))
     ON CONFLICT(user_id) DO UPDATE SET n = max(
       invoice_counters.n + 1,
       (SELECT coalesce(max(invoice_number), 0) + 1 FROM invoices WHERE user_id = ?1))
     RETURNING n`,
  )
    .bind(userId)
    .first();
  return row.n;
}

// Item 9, run by the daily Cron Trigger. Returns rows emptied or removed.
export async function purgeDeleted(env, now = nowMs(env)) {
  const cutoff = iso(now - PURGE_AFTER_MS);
  // Receipt files go first, so a failed R2 delete leaves the row for
  // tomorrow's run instead of an orphaned file.
  if (env.RECEIPTS) {
    const { results } = await env.DB.prepare(
      `SELECT user_id, receipt_id FROM expenses
        WHERE deleted_at IS NOT NULL AND deleted_at <= ? AND receipt_id IS NOT NULL`,
    )
      .bind(cutoff)
      .all();
    const keys = results.map((r) => `${r.user_id}/${r.receipt_id}`);
    if (keys.length) await env.RECEIPTS.delete(keys);
  }
  const results = await env.DB.batch(
    Object.keys(TABLES).flatMap((t) => [
      env.DB.prepare(`DELETE FROM ${t} WHERE deleted_at IS NOT NULL AND deleted_at <= ?`).bind(
        iso(now - TOMBSTONE_MS),
      ),
      env.DB.prepare(
        `UPDATE ${t} SET ${CONTENT_COLUMNS[t].map((c) => `${c} = NULL`).join(", ")}
          WHERE deleted_at IS NOT NULL AND deleted_at <= ?
            AND coalesce(${CONTENT_COLUMNS[t].join(", ")}) IS NOT NULL`,
      ).bind(cutoff),
    ]),
  );
  return results.reduce((n, r) => n + ((r.meta && r.meta.changes) || 0), 0);
}
