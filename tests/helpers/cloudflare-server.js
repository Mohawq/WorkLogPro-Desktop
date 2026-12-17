// The real Cloudflare Worker (cloudflare/src/worker.js) on a local SQLite
// D1 (./d1-sqlite.js), wrapped in the same interface as
// fake-backend.js's createFakeServer(), so the two-device scenarios run
// against it unchanged. Each device loads the real client adapter,
// core/backend-cloudflare.js, and its fetch() is routed straight into the
// Worker's handler — real requests and responses, no network.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { createD1, sqliteAvailable } = require("./d1-sqlite.js");
const { createClock } = require("./fake-backend.js");

const ROOT = path.join(__dirname, "..", "..");
const SCHEMA = fs.readFileSync(path.join(ROOT, "cloudflare", "schema.sql"), "utf8");
const API = "https://worklogpro-api.test";
const TABLES = ["projects", "shifts", "expenses", "invoices"];

let workerModule = null;
async function loadWorker() {
  if (!workerModule) {
    workerModule = await import(pathToFileURL(path.join(ROOT, "cloudflare", "src", "worker.js")).href);
  }
  return workerModule;
}

const sha256Hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

/**
 * @param {object} opts
 * @param {object} [opts.clock] createClock()
 * @param {number} [opts.firstInvoiceNumber=1]
 * Other fake-server options (allowDuplicateNumberSupported,
 * uniqueNumberIncludesDeleted) describe Supabase states that don't exist
 * here and are ignored.
 */
async function createCloudflareServer({ clock, firstInvoiceNumber = 1 } = {}) {
  if (!clock) clock = createClock();
  const worker = await loadWorker();
  const db = createD1();
  db.raw.exec(SCHEMA);
  const env = {
    DB: db,
    NOW: () => clock.now(),
    SIGNUP_ALLOWLIST: "owner@example.com",
    PBKDF2_ITERATIONS: "1000", // fast tests; production uses 100,000
  };
  const users = new Map(); // test label ("u1") -> server user id
  const counterSeed = firstInvoiceNumber - 1;
  const log = [];

  function userFor(label) {
    if (!users.has(label)) {
      const id = crypto.randomUUID();
      db.raw
        .prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, NULL, ?)")
        .run(id, `${label}@example.com`, new Date(clock.peek()).toISOString());
      if (counterSeed > 0) {
        db.raw.prepare("INSERT INTO invoice_counters (user_id, n) VALUES (?, ?)").run(id, counterSeed);
      }
      users.set(label, id);
    }
    return users.get(label);
  }

  // A signed-in session for this device, written straight into D1 and the
  // device's localStorage (the sign-in flow itself has its own tests).
  function signInDevice(h, label) {
    const userId = userFor(label);
    const token = crypto.randomBytes(32).toString("base64url");
    const now = new Date(clock.peek()).toISOString();
    db.raw
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sha256Hex(token), userId, now, now, "2999-01-01T00:00:00.000Z");
    h.localStorage.setItem(
      "worklogpro_cf_session",
      JSON.stringify({ token, userId, email: `${label}@example.com`, expiresAt: null }),
    );
  }

  function fetchFor(isOnline) {
    return async (url, init = {}) => {
      if (!isOnline()) throw new TypeError("Failed to fetch");
      const u = String(url);
      if (!u.startsWith(API)) throw new TypeError(`unexpected URL ${u}`);
      log.push({ method: init.method || "GET", path: u.slice(API.length) });
      const req = new Request(u, {
        method: init.method || "GET",
        headers: init.headers,
        body: init.body,
      });
      return worker.handleFetch(req, env);
    };
  }

  const select = (sql, ...params) => db.raw.prepare(sql).all(...params).map((r) => ({ ...r }));
  const wire = (table, r) => {
    if (!r) return null;
    if (table === "invoices") {
      return {
        ...r,
        include_signature: !!r.include_signature,
        allow_duplicate_number: !!r.allow_duplicate_number,
        line_items: r.line_items ? JSON.parse(r.line_items) : null,
      };
    }
    return r;
  };

  return {
    clock,
    env,
    db,
    log,
    worker,
    backendFile: "backend-cloudflare.js",
    supportsRealtime: false,
    API,
    userFor,
    /** Wires a createDevice() harness to this server (called by createDevice). */
    deviceGlobals: { WORKLOGPRO_API_URL: API, Request, AbortController },
    attachDevice(h, { userId, isOnline }) {
      h.ctx.fetch = fetchFor(isOnline);
      signInDevice(h, userId);
    },
    detachDevice(h) {
      h.localStorage.removeItem("worklogpro_cf_session");
    },
    fetchFor,
    purge: (nowMs = clock.peek()) => worker.handleScheduled(env, nowMs),
    deliverRealtime: () => 0,
    row: (table, id) => wire(table, select(`SELECT * FROM ${table} WHERE id = ?`, id)[0]),
    all: (table) => select(`SELECT * FROM ${table}`).map((r) => wire(table, r)),
  };
}

module.exports = { createCloudflareServer, sqliteAvailable, API };
