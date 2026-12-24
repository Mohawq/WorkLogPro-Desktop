// An in-memory server that implements the window.backend contract
// (core/backend-supabase.js's header, items 1-9), plus a "device" harness
// that runs a full copy of core/ against it. Two devices on one fake
// server let tests exercise real push -> server -> pull/realtime round
// trips without a network.
//
// It's also the executable version of the server contract: a replacement
// backend (the planned Cloudflare Worker + D1) should pass the same
// two-device tests once it has its own adapter. Where Supabase behavior
// isn't in the repo (e.g. how get_next_invoice_number counts), the fake
// picks the simplest reading and says so.
"use strict";

const vm = require("node:vm");
const { loadCore } = require("./load-core.js");

const DAY = 24 * 60 * 60 * 1000;
const TABLES = ["projects", "shifts", "expenses", "invoices"];

const copy = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const ms = (isoOrNull) => (isoOrNull ? Date.parse(isoOrNull) : 0);
const iso = (n) => new Date(n).toISOString();

// One clock for the server and every device. Each read advances it by
// 1ms, so no two edits ever share a timestamp (that would make LWW
// order depend on test timing). A device can run ahead or behind with
// its own offset (clock skew).
function createClock(start = Date.parse("2026-12-10T08:00:00Z")) {
  let t = start;
  return {
    now: () => ++t,
    peek: () => t,
    advance: (deltaMs) => {
      t += deltaMs;
      return t;
    },
  };
}

/**
 * @param {object} opts
 * @param {object} opts.clock createClock()
 * @param {boolean} [opts.allowDuplicateNumberSupported=true] false = before migration 007
 * @param {number} [opts.firstInvoiceNumber=1]
 */
function createFakeServer({
  clock,
  allowDuplicateNumberSupported = true,
  firstInvoiceNumber = 1,
  // Supabase's live invoices_user_number_idx counts soft-deleted rows too
  // (seen 2026-12-17: a deleted test invoice #17 blocked a renumber to 17).
  uniqueNumberIncludesDeleted = false,
} = {}) {
  if (!clock) clock = createClock();
  const rows = Object.fromEntries(TABLES.map((t) => [t, new Map()]));
  const settings = new Map(); // userId -> row (contract item 1: singleton)
  const counters = new Map(); // userId -> last invoice number handed out
  const feeds = new Set();
  const log = []; // every call, for assertions: { userId, op, table, id }

  function ownRows(table, userId) {
    return [...rows[table].values()].filter((r) => r.user_id === userId);
  }

  function emit(userId, table, row) {
    feeds.forEach((f) => {
      if (f.userId === userId && f.open) f.pending.push({ table, row: copy(row) });
    });
  }

  // Contract items 3-5: LWW upsert with null-safe updates and uniqueness.
  function upsert(userId, table, row, BackendError) {
    const store = rows[table];
    if (!store) throw new BackendError("other", `Unknown table: ${table}`);
    if (
      table === "invoices" &&
      row.allow_duplicate_number !== undefined &&
      !allowDuplicateNumberSupported
    ) {
      throw new BackendError("unsupported-field", "allow_duplicate_number");
    }
    const existing = store.get(row.id);
    if (existing && existing.user_id !== userId) {
      throw new BackendError("other", "row belongs to another user"); // item 2
    }
    if (existing && !(ms(row.updated_at) > ms(existing.updated_at))) {
      return { applied: false }; // stale write
    }

    let next;
    if (!existing) {
      next = { ...row };
      if (table === "invoices") {
        next.allow_duplicate_number = !!row.allow_duplicate_number;
      }
    } else {
      next = { ...existing };
      Object.keys(row).forEach((k) => {
        if (row[k] !== undefined) next[k] = row[k];
      });
      if (row.project_id == null) next.project_id = existing.project_id;
      if (table === "shifts" && row.hourly_rate == null) {
        next.hourly_rate = existing.hourly_rate;
      }
      if (table === "invoices") {
        next.invoice_number = existing.invoice_number; // never renumbered
        if (row.allow_duplicate_number === undefined) {
          next.allow_duplicate_number = existing.allow_duplicate_number;
        }
      }
    }
    next.deleted_at = row.deleted_at || null; // always written, null un-deletes
    next.user_id = userId;

    const others = ownRows(table, userId).filter((r) => r.id !== next.id);
    if (
      table === "shifts" &&
      next.status === "active" &&
      !next.deleted_at &&
      others.some((r) => r.status === "active" && !r.deleted_at)
    ) {
      throw new BackendError("active-shift-exists", "one active shift per user");
    }
    if (
      table === "invoices" &&
      !next.deleted_at &&
      !next.allow_duplicate_number &&
      others.some(
        (r) =>
          r.invoice_number === next.invoice_number &&
          (uniqueNumberIncludesDeleted || !r.deleted_at) &&
          !r.allow_duplicate_number,
      )
    ) {
      throw new BackendError("duplicate-invoice-number", "invoice number taken");
    }

    next.server_updated_at = iso(clock.now()); // item 8: arrival time
    store.set(next.id, next);
    emit(userId, table, next); // item 7
    return { applied: true, row: copy(next) };
  }

  // Item 9: the daily purge. Empties rows soft-deleted >= 7 days ago and
  // hard-deletes them after 180. Returns how many rows it touched.
  function purge(nowMs = clock.peek()) {
    let removed = 0;
    TABLES.forEach((t) => {
      for (const [id, r] of rows[t]) {
        if (!r.deleted_at) continue;
        const age = nowMs - ms(r.deleted_at);
        const { id: rowId, user_id, project_id, status, invoice_number, updated_at, deleted_at, server_updated_at } = r;
        if (age >= 180 * DAY) {
          rows[t].delete(id);
          removed++;
        } else if (age >= 7 * DAY && !r.emptied) {
          rows[t].set(id, { id: rowId, user_id, project_id, status, invoice_number, updated_at, deleted_at, server_updated_at, emptied: true });
          removed++;
        }
      }
    });
    return removed;
  }

  // Delivers every queued change-feed event, in order, to devices that are
  // online. Returns how many were delivered.
  function deliverRealtime() {
    let n = 0;
    feeds.forEach((f) => {
      if (!f.open || !f.isOnline()) return;
      const batch = f.pending.splice(0);
      batch.forEach(({ table, row }) => {
        n++;
        f.onRow(table, row);
      });
    });
    return n;
  }

  // The window.backend object one device sees. isOnline() is that device's
  // network state; every call fails with kind "network" while offline.
  function backendFor(getUserId, BackendError, isOnline) {
    const call = (op, table, id) => {
      if (!isOnline()) throw new BackendError("network", "offline");
      const userId = getUserId();
      if (!userId) throw new BackendError("auth", "no session");
      log.push({ userId, op, table, id });
      return userId;
    };

    return {
      name: "fake",
      isConfigured: () => true,
      async upsert(table, row) {
        const userId = call("upsert", table, row.id);
        return upsert(userId, table, copy(row), BackendError);
      },
      async listInvoicesByNumber(invoiceNumber) {
        const userId = call("listInvoicesByNumber", "invoices");
        return ownRows("invoices", userId)
          .filter((r) => r.invoice_number === Number(invoiceNumber))
          .map((r) => ({
            id: r.id,
            deleted_at: r.deleted_at || null,
            allow_duplicate_number: !!r.allow_duplicate_number,
          }));
      },
      async getRow(table, id) {
        const userId = call("getRow", table, id);
        const r = rows[table].get(id);
        return r && r.user_id === userId ? copy(r) : null;
      },
      async listChangedSince(table, cursorMs) {
        const userId = call("listChangedSince", table);
        const since = cursorMs || 0;
        return {
          rows: copy(ownRows(table, userId).filter((r) => ms(r.server_updated_at) > since)),
          cursorField: "server_updated_at",
        };
      },
      async listIdsAndTimestamps(table) {
        const userId = call("listIdsAndTimestamps", table);
        return ownRows(table, userId).map((r) => ({ id: r.id, updated_at: r.updated_at }));
      },
      async listActiveShifts(limit) {
        const userId = call("listActiveShifts", "shifts");
        const list = ownRows("shifts", userId)
          .filter((r) => r.status === "active" && !r.deleted_at)
          .sort((a, b) => ms(b.updated_at) - ms(a.updated_at));
        return copy(limit ? list.slice(0, limit) : list);
      },
      async getUserSettings() {
        const userId = call("getUserSettings", "user_settings");
        return copy(settings.get(userId) || null);
      },
      async upsertUserSettings(row) {
        const userId = call("upsertUserSettings", "user_settings");
        const existing = settings.get(userId);
        if (existing && !(ms(row.updated_at) > ms(existing.updated_at))) {
          return { applied: false };
        }
        const next = { ...row, user_id: userId, server_updated_at: iso(clock.now()) };
        settings.set(userId, next);
        emit(userId, "user_settings", next);
        return { applied: true, row: copy(next) };
      },
      // Item 6. Simplest reading: a per-user counter, never reused.
      async nextInvoiceNumber() {
        const userId = call("nextInvoiceNumber", "invoices");
        const n = (counters.get(userId) || firstInvoiceNumber - 1) + 1;
        counters.set(userId, n);
        return n;
      },
      async subscribe(tables, onRow, onStatus) {
        if (!isOnline() || !getUserId()) return null;
        const feed = {
          userId: getUserId(),
          tables,
          onRow: (table, row) => {
            if (tables.includes(table)) onRow(table, row);
          },
          onStatus,
          isOnline,
          open: true,
          pending: [],
        };
        feeds.add(feed);
        Promise.resolve().then(() => feed.open && onStatus("live"));
        return {
          userId: feed.userId,
          close() {
            feed.open = false;
            feeds.delete(feed);
            return Promise.resolve();
          },
          isLive: () => feed.open && isOnline(),
          isJoining: () => false,
          isHealthy: () => feed.open && isOnline(),
        };
      },
      auth: {
        async getSession() {
          const userId = getUserId();
          return userId ? { userId, email: null } : null;
        },
        async signIn() {},
        async signUp() {
          return { needsConfirmation: false, user: null };
        },
        async signOut() {},
        onChange() {
          return { unsubscribe() {} };
        },
      },
    };
  }

  return {
    clock,
    rows,
    settings,
    log,
    feeds,
    backendFor,
    purge,
    deliverRealtime,
    /** A server row by table + id (plain copy), or null. */
    row: (table, id) => copy(rows[table].get(id) || null),
    /** All server rows of a table, plain copies. */
    all: (table) => copy([...rows[table].values()]),
  };
}

/**
 * A full copy of core/ (via loadCore) wired to `server`: in-memory push
 * queue with the same coalescing as core/sync-queue.js, a session, the
 * shared clock, and a network switch.
 *
 * @param {object} server createFakeServer()
 * @param {object} [opts]
 * @param {string} [opts.userId="u1"]
 * @param {number} [opts.clockOffsetMs=0] this device's clock skew
 */
function createDevice(server, { userId = "u1", clockOffsetMs = 0 } = {}) {
  // A server can bring its own client adapter (the Cloudflare harness loads
  // core/backend-cloudflare.js against the real Worker); the fake server
  // hands each device an in-memory window.backend instead.
  const h = loadCore(
    server.backendFile
      ? { backendFile: server.backendFile, globals: server.deviceGlobals || {} }
      : {},
  );
  const { ctx } = h;
  const state = { online: true, userId, nextOpId: 1, nextRev: 1, ops: [] };

  // Date.now() inside this device's core/ reads the shared clock.
  ctx.__clockNow = () => server.clock.now() + clockOffsetMs;
  vm.runInContext("Date.now = () => __clockNow();", ctx);

  // core/sync-queue.js, in memory. Same rules: one op per table+syncId
  // (a re-queue replaces the record but keeps the op's id and position),
  // records stored as copies (IndexedDB structured-clones them).
  ctx.enqueueSyncOp = (table, record) => {
    if (typeof ctx.queuedRecordFor === "function") record = ctx.queuedRecordFor(table, record);
    const existing = state.ops.find(
      (o) => o.table === table && o.recordSyncId === record.syncId,
    );
    const entry = {
      opId: existing ? existing.opId : state.nextOpId++,
      table,
      record: copy(record),
      recordSyncId: record.syncId,
      queuedAt: Date.now(),
      rev: `rev-${state.nextRev++}`,
    };
    if (existing) state.ops[state.ops.indexOf(existing)] = entry;
    else state.ops.push(entry);
    return Promise.resolve();
  };
  ctx.getAllPendingOps = async () => copy(state.ops);
  ctx.countPendingOps = async () => state.ops.length;
  ctx.removePendingOp = async (opId) => {
    state.ops = state.ops.filter((o) => o.opId !== opId);
  };
  ctx.removePendingOpIfUnchanged = async (op) => {
    const current = state.ops.find((o) => o.opId === op.opId);
    if (!current || current.rev !== op.rev) return false;
    state.ops = state.ops.filter((o) => o !== current);
    return true;
  };
  ctx.clearAllPendingOps = async () => {
    state.ops = [];
  };

  const BackendError = ctx.__get("BackendError");
  if (server.attachDevice) {
    server.attachDevice(h, { userId, isOnline: () => state.online });
    ctx.getSession = () => ctx.backend.auth.getSession();
  } else {
    ctx.backend = server.backendFor(
      () => state.userId,
      BackendError,
      () => state.online,
    );
    ctx.getSession = async () => (state.userId ? { userId: state.userId, email: null } : null);
  }
  ctx.navigator.onLine = true;
  // Realtime catch-ups and orphan rows ask for a cycle; tests run cycles
  // explicitly, so just count the requests.
  let syncRequests = 0;
  ctx.scheduleSync = () => {
    syncRequests++;
  };

  return Object.assign(h, {
    server,
    /** This device's Date.now(). */
    now: () => ctx.__clockNow(),
    queue: () => copy(state.ops),
    syncRequests: () => syncRequests,
    setOnline(on) {
      state.online = on;
      ctx.navigator.onLine = on;
    },
    signOut() {
      state.userId = null;
      if (server.detachDevice) server.detachDevice(h);
    },
    /** One full sync cycle (push, pull, verify), like Sync Now. */
    sync: () => ctx.runSyncCycle(),
    /** Opens this device's change feed; resolves once it's subscribed. */
    async startRealtime() {
      await ctx.startRealtime();
      await new Promise((r) => setImmediate(r)); // the "live" status callback
    },
    /** Creates a project here the way the app does, and makes it active. */
    addProject(name, hourlyRate) {
      const project = {
        id: ctx.generateId(),
        name,
        hourlyRate,
        createdAt: new Date(Date.now()).toISOString(),
      };
      ctx.stampAndSync("projects", project);
      h.ref("projects").push(project);
      h.set("activeProjectId", project.id);
      ctx.persistState();
      return project;
    },
    /** Selects the local project whose server id matches `syncId`. */
    useProject(syncId) {
      const p = h.ref("projects").find((x) => x.syncId === syncId);
      if (!p) throw new Error(`project ${syncId} isn't on this device`);
      h.set("activeProjectId", p.id);
      return p;
    },
  });
}

module.exports = { createClock, createFakeServer, createDevice, DAY };
