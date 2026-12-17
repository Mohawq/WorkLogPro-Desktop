// A Cloudflare D1 stand-in over Node's built-in SQLite (node:sqlite, Node
// 22.5+). D1 is SQLite too, so the Worker's real SQL runs unchanged:
// partial unique indexes, ON CONFLICT ... DO UPDATE ... WHERE, RETURNING.
// Only the slice of the D1 API the Worker uses is implemented:
//   db.prepare(sql).bind(...).first() / .all() / .run()
//   db.batch([stmt, ...])   (all-or-nothing, like D1)
//   db.exec(sql)
"use strict";

let DatabaseSync = null;
try {
  // Quiet the one-time "SQLite is an experimental feature" warning.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => {
    if (String(w && w.message ? w.message : w).includes("SQLite")) return;
    return emit.call(process, w, ...rest);
  };
  ({ DatabaseSync } = require("node:sqlite"));
  process.emitWarning = emit;
} catch (e) {
  DatabaseSync = null;
}

const sqliteAvailable = !!DatabaseSync;

function plain(row) {
  return row ? { ...row } : null;
}

function checkParams(params) {
  params.forEach((p, i) => {
    // D1 rejects undefined; so do we, so the Worker can't rely on it.
    if (p === undefined) throw new Error(`D1_TYPE_ERROR: undefined bound at position ${i + 1}`);
  });
  return params;
}

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.db, this.sql, checkParams(params));
  }
  _all() {
    return this.db.prepare(this.sql).all(...this.params).map(plain);
  }
  async first(column) {
    const row = this._all()[0] || null;
    if (column !== undefined) return row ? row[column] : null;
    return row;
  }
  async all() {
    return { success: true, results: this._all(), meta: {} };
  }
  async run() {
    const stmt = this.db.prepare(this.sql);
    if (/\bRETURNING\b/i.test(this.sql)) {
      const results = stmt.all(...this.params).map(plain);
      return { success: true, results, meta: { changes: results.length } };
    }
    const info = stmt.run(...this.params);
    return { success: true, results: [], meta: { changes: Number(info.changes) } };
  }
}

function createD1() {
  if (!sqliteAvailable) throw new Error("node:sqlite isn't available (needs Node 22.5+)");
  const db = new DatabaseSync(":memory:");
  return {
    raw: db,
    prepare: (sql) => new Statement(db, sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql) {
      db.exec(sql);
      return { count: 1 };
    },
  };
}

module.exports = { createD1, sqliteAvailable };
