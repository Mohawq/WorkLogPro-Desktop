// The backend adapter (core/backend-supabase.js) and how core/sync.js
// reacts to what it returns. A fake Supabase client stands in for the
// network, so these check the exact RPC names/params the adapter sends and
// that each server error kind lands in the right sync path (CLAUDE.md 4K,
// "Backend adapter"). Several cases are the 2026-12-02 incident paths.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const T0 = Date.parse("2026-12-10T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// A minimal stand-in for the supabase-js client. `rpcResult(name, params)`
// and `fromResult(table, calls)` decide what each call returns.
function fakeClient({ rpcResult, fromResult } = {}) {
  const log = [];
  const client = {
    log,
    rpc: async (name, params) => {
      log.push({ rpc: name, params });
      return rpcResult ? rpcResult(name, params) : { data: [{}], error: null };
    },
    from: (table) => {
      const calls = [];
      const q = {};
      ["select", "eq", "is", "gt", "order", "limit"].forEach((k) => {
        q[k] = (...args) => {
          calls.push([k, ...args]);
          return q;
        };
      });
      const result = () =>
        Promise.resolve(
          fromResult ? fromResult(table, calls) : { data: [], error: null },
        );
      q.maybeSingle = () => {
        calls.push(["maybeSingle"]);
        return result();
      };
      q.then = (res, rej) => result().then(res, rej);
      log.push({ from: table, calls });
      return q;
    },
  };
  return client;
}

function setup(client) {
  const h = loadCore();
  h.set("_supabaseClient", client);
  h.set("projects", [
    { id: "pA", syncId: "proj-A", name: "School", hourlyRate: 20, updatedAt: T0 },
  ]);
  h.set("activeProjectId", "pA");
  return h;
}

const doneLog = (o = {}) => ({
  id: 1, syncId: "shift-1", projectId: "pA",
  startTimeISO: iso(T0), endTimeISO: iso(T0 + HOUR),
  breakMs: 0, hourlyRate: 20, updatedAt: T0 + 1000, ...o,
});
const exportedInvoice = (o = {}) => ({
  id: 7, syncId: "inv-7", projectId: "pA", invoiceNumber: "12",
  numberSource: "local", exported: true, lineItems: [], total: 100,
  updatedAt: T0, ...o,
});

// ---------------------------------------------------------------------
// Adapter: what goes over the wire
// ---------------------------------------------------------------------

test("upsert sends p_-prefixed params, keeps nulls, drops undefined", async () => {
  const client = fakeClient();
  const h = setup(client);
  const row = h.call("shiftToParams", {
    syncId: "s", projectId: "pA", startTime: T0, totalBreakMs: 0, updatedAt: T0,
  });
  const res = await h.ctx.backend.upsert("shifts", { ...row, extra: undefined });
  assert.equal(res.applied, true);
  const sent = client.log[0];
  assert.equal(sent.rpc, "upsert_shift");
  assert.ok("p_hourly_rate" in sent.params, "PGRST203: always sent");
  assert.equal(sent.params.p_hourly_rate, null);
  assert.equal(Object.keys(sent.params).length, 12);
  assert.ok(!("p_extra" in sent.params));
});

test("an invoice only sends p_allow_duplicate_number when flagged (works before migration 007)", async () => {
  const client = fakeClient();
  const h = setup(client);
  await h.ctx.backend.upsert("invoices", h.call("invoiceToParams", exportedInvoice()));
  await h.ctx.backend.upsert(
    "invoices",
    h.call("invoiceToParams", exportedInvoice({ allowDuplicateNumber: true })),
  );
  assert.ok(!("p_allow_duplicate_number" in client.log[0].params));
  assert.equal(client.log[1].params.p_allow_duplicate_number, true);
});

test("server errors become BackendError kinds", async () => {
  const cases = [
    ["invoices", { code: "23505", message: "dup" }, "duplicate-invoice-number"],
    ["shifts", { code: "23505", message: "dup" }, "active-shift-exists"],
    ["invoices", { code: "PGRST202", message: "no fn" }, "unsupported-field"],
    ["projects", { message: "TypeError: Failed to fetch" }, "network"],
    ["projects", { code: "PGRST301", message: "JWT expired" }, "auth"],
    ["projects", { code: "XX000", message: "boom" }, "other"],
  ];
  for (const [table, error, kind] of cases) {
    const h = setup(fakeClient({ rpcResult: () => ({ data: null, error }) }));
    await assert.rejects(h.ctx.backend.upsert(table, { id: "x" }), (e) => {
      assert.equal(e.name, "BackendError");
      assert.equal(e.kind, kind, `${table} ${error.code || error.message}`);
      return true;
    });
  }
});

test("listChangedSince falls back to updated_at (with overlap) when server_updated_at is missing (42703)", async () => {
  const client = fakeClient({
    fromResult: (table, calls) =>
      calls.some((c) => c[0] === "gt" && c[1] === "server_updated_at")
        ? { data: null, error: { code: "42703", message: "no column" } }
        : { data: [{ id: "r" }], error: null },
  });
  const h = setup(client);
  const cursor = T0;
  const res = await h.ctx.backend.listChangedSince("projects", cursor);
  assert.equal(res.cursorField, "updated_at");
  assert.equal(res.rows.length, 1);
  const gt = client.log[1].calls.find((c) => c[0] === "gt");
  assert.equal(gt[1], "updated_at");
  assert.equal(gt[2], iso(cursor - 15 * 60 * 1000));
});

// ---------------------------------------------------------------------
// sync.js: each outcome lands in the right path
// ---------------------------------------------------------------------

test("a stale push adopts the server's newer row", async () => {
  const client = fakeClient({
    rpcResult: () => ({ data: [], error: null }), // LWW guard rejected it
    fromResult: () => ({
      data: {
        id: "proj-A", name: "Renamed on phone", hourly_rate: 25,
        created_at: iso(T0), updated_at: iso(T0 + HOUR), deleted_at: null,
      },
      error: null,
    }),
  });
  const h = setup(client);
  const out = await h.ctx.pushOneOp({ table: "projects", record: h.get("projects")[0] });
  assert.equal(out, "adopted-server");
  assert.equal(h.get("projects")[0].name, "Renamed on phone");
});

test("an invoice-number collision is recorded as a conflict, never retried or renumbered", async () => {
  const h = setup(
    fakeClient({ rpcResult: () => ({ data: null, error: { code: "23505", message: "dup" } }) }),
  );
  const inv = exportedInvoice();
  h.set("invoices", [inv]);
  const out = await h.ctx.pushOneOp({ table: "invoices", record: h.ref("invoices")[0] });
  assert.equal(out, "conflict");
  const c = h.get("syncConflicts");
  assert.equal(c.length, 1);
  assert.equal(c[0].table, "invoices");
  assert.equal(h.get("invoices")[0].invoiceNumber, "12");
});

test("a blocked active shift (one-active-per-user) becomes a server-active conflict, not a thrown error (2026-12-02)", async () => {
  const blocker = {
    id: "shift-other", project_id: "proj-A", status: "active",
    clock_in: iso(T0 - HOUR), updated_at: iso(T0), deleted_at: null,
    total_break_ms: 0,
  };
  const h = setup(
    fakeClient({
      rpcResult: () => ({ data: null, error: { code: "23505", message: "dup" } }),
      fromResult: () => ({ data: [blocker], error: null }),
    }),
  );
  const out = await h.ctx.pushOneOp({ table: "shifts", record: doneLog() });
  assert.equal(out, "conflict");
  const c = h.get("syncConflicts");
  assert.equal(c.length, 1);
  assert.equal(c[0].kind, "server-active");
  assert.equal(c[0].otherId, "shift-other");
});

test("a 'keep both numbers' invoice waits (deferred) while migration 007 is missing", async () => {
  const h = setup(
    fakeClient({ rpcResult: () => ({ data: null, error: { code: "PGRST202", message: "no fn" } }) }),
  );
  const inv = exportedInvoice({ allowDuplicateNumber: true });
  h.set("invoices", [inv]);
  const out = await h.ctx.pushOneOp({ table: "invoices", record: h.ref("invoices")[0] });
  assert.equal(out, "deferred");
  assert.equal(h.get("syncConflicts").length, 0);
});

test("any other server error is thrown so the op stays queued", async () => {
  const h = setup(
    fakeClient({ rpcResult: () => ({ data: null, error: { code: "XX000", message: "boom" } }) }),
  );
  await assert.rejects(
    h.ctx.pushOneOp({ table: "projects", record: h.get("projects")[0] }),
    (e) => e.kind === "other",
  );
});
