// Last-write-wins when applying server rows: applyRemoteRow() and the
// per-table appliers in core/sync.js. Every pull, realtime event and
// adopted-server push goes through this one path (CLAUDE.md 4K).
// No network: rows are handed in directly, as a pull would.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-10T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function setup() {
  const h = loadCore();
  h.set("projects", [
    { id: "pA", syncId: "proj-A", name: "School", hourlyRate: 20, updatedAt: T0 },
  ]);
  h.set("activeProjectId", "pA");
  return h;
}

const projectRow = (o = {}) => ({
  id: "proj-A", name: "School", hourly_rate: 20,
  created_at: iso(T0 - HOUR), updated_at: iso(T0), deleted_at: null, ...o,
});

// ---------------------------------------------------------------------
// Generic LWW guard (projects/expenses/invoices share the same shape)
// ---------------------------------------------------------------------

test("an older server row never overwrites a newer local edit", () => {
  const h = setup();
  const changed = h.call("applyRemoteRow", "projects",
    projectRow({ name: "Old name", updated_at: iso(T0 - 1000) }));
  assert.equal(changed, false);
  assert.equal(h.get("projects")[0].name, "School");
});

test("a row with the SAME updated_at (this device's own echo) is a no-op", () => {
  const h = setup();
  const changed = h.call("applyRemoteRow", "projects", projectRow({ name: "Echo" }));
  assert.equal(changed, false);
  assert.equal(h.get("projects")[0].name, "School");
});

test("echo / older row is a no-op for expenses and invoices too", () => {
  const h = setup();
  h.set("expenses", [{ id: 5, syncId: "exp-1", projectId: "pA", title: "Taxi", amount: 10, updatedAt: T0 }]);
  h.set("invoices", [{ id: 9, syncId: "inv-1", projectId: "pA", invoiceNumber: 7, total: 50, updatedAt: T0 }]);
  for (const ms of [T0, T0 - 1]) {
    assert.equal(h.call("applyRemoteRow", "expenses", {
      id: "exp-1", project_id: "proj-A", amount: 99, description: "X",
      expense_date: "2026-12-09", updated_at: iso(ms), deleted_at: null,
    }), false);
    assert.equal(h.call("applyRemoteRow", "invoices", {
      id: "inv-1", project_id: "proj-A", invoice_number: 8, discount: 0,
      line_items: { meta: { total: 99 }, items: [] }, updated_at: iso(ms), deleted_at: null,
    }), false);
  }
  assert.equal(h.get("expenses")[0].amount, 10);
  assert.equal(h.get("invoices")[0].total, 50);
});

test("a newer server row wins and keeps the local id", () => {
  const h = setup();
  const changed = h.call("applyRemoteRow", "projects",
    projectRow({ name: "School (renamed)", hourly_rate: 25, updated_at: iso(T0 + 1000) }));
  assert.equal(changed, true);
  const [p] = h.get("projects");
  assert.equal(p.id, "pA", "local id unchanged, so tagged records stay attached");
  assert.equal(p.name, "School (renamed)");
  assert.equal(p.hourlyRate, 25);
});

test("an unknown row is added; a deleted row removes the local record", () => {
  const h = setup();
  h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 12.5, description: "Taxi",
    expense_date: "2026-12-09", updated_at: iso(T0), deleted_at: null,
  });
  let ex = h.get("expenses");
  assert.equal(ex.length, 1);
  assert.equal(ex[0].projectId, "pA", "server project uuid mapped back to the local id");
  assert.equal(ex[0].amount, 12.5);

  h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 12.5, description: "Taxi",
    expense_date: "2026-12-09", updated_at: iso(T0 + 1), deleted_at: iso(T0 + 1),
  });
  assert.equal(h.get("expenses").length, 0);
});

test("a pull keeps a local receipt attachment (the server has no column for it)", () => {
  const h = setup();
  h.set("expenses", [{
    id: 5, syncId: "exp-1", projectId: "pA", title: "Taxi", amount: 10,
    fileName: "r.png", fileType: "image/png", fileData: "data:...", updatedAt: T0,
  }]);
  h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 11, description: "Taxi",
    expense_date: "2026-12-09", updated_at: iso(T0 + 1000), deleted_at: null,
  });
  const [e] = h.get("expenses");
  assert.equal(e.amount, 11);
  assert.equal(e.fileName, "r.png");
  assert.equal(e.fileData, "data:...");
});

// ---------------------------------------------------------------------
// Local tombstones (pendingDeletions)
// ---------------------------------------------------------------------

test("a late echo of a record deleted here does not bring it back", () => {
  const h = setup();
  h.set("pendingDeletions", [{
    table: "expenses", id: 5, deletedAt: T0, synced: false,
    record: { id: 5, syncId: "exp-1", updatedAt: T0, deletedAt: T0 },
  }]);
  const changed = h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 10, description: "Taxi",
    expense_date: "2026-12-09", updated_at: iso(T0 - 5000), deleted_at: null,
  });
  assert.equal(changed, false);
  assert.equal(h.get("expenses").length, 0);
});

test("a genuinely newer edit from another device still wins over a local deletion", () => {
  const h = setup();
  h.set("pendingDeletions", [{
    table: "expenses", id: 5, deletedAt: T0, synced: false,
    record: { id: 5, syncId: "exp-1", updatedAt: T0, deletedAt: T0 },
  }]);
  h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 10, description: "Taxi",
    expense_date: "2026-12-09", updated_at: iso(T0 + 5000), deleted_at: null,
  });
  assert.equal(h.get("expenses").length, 1);
});

// ---------------------------------------------------------------------
// Shifts: rates, merges, stale running shifts (the real incidents)
// ---------------------------------------------------------------------

const shiftRow = (o = {}) => ({
  id: "shift-1", project_id: "proj-A", status: "completed",
  clock_in: iso(T0 - 3 * HOUR), clock_out: iso(T0), break_start: null,
  total_break_ms: 0, notes: "", hourly_rate: 18,
  updated_at: iso(T0), deleted_at: null, ...o,
});

test("a pulled completed shift keeps ITS OWN stored rate, not the project's current rate", () => {
  const h = setup(); // project rate is 20
  h.call("applyRemoteRow", "shifts", shiftRow({ hourly_rate: 18 }));
  const [l] = h.get("logs");
  assert.equal(l.hourlyRate, 18);
  assert.equal(l.netDurationMs, 3 * HOUR);
  assert.equal(l.projectId, "pA");
});

test("only a legacy row with no stored rate falls back to the project rate", () => {
  const h = setup();
  h.call("applyRemoteRow", "shifts", shiftRow({ hourly_rate: null }));
  assert.equal(h.get("logs")[0].hourlyRate, 20);
});

test("a session already absorbed into a same-day merge is not re-added (the 3h+4h=11h bug)", () => {
  const h = setup();
  h.set("logs", [{
    id: 100, syncId: "shift-100", projectId: "pA", date: "12/10/2026",
    startTimeISO: iso(T0 - 9 * HOUR), endTimeISO: iso(T0), breakMs: 2 * HOUR,
    netDurationMs: 7 * HOUR, hourlyRate: 20, updatedAt: T0,
    sessionCount: 2, mergedSyncIds: ["shift-100", "shift-200"],
  }]);
  const changed = h.call("applyRemoteRow", "shifts",
    shiftRow({ id: "shift-200", updated_at: iso(T0 - HOUR) }));
  assert.equal(changed, false);
  assert.equal(h.get("logs").length, 1, "hours are not counted twice");
  // and its deletion is re-pushed so the server stops offering it
  const op = h.queuedOps.find((o) => o.record.syncId === "shift-200");
  assert.ok(op && op.record.deletedAt, "re-queued as a deletion");
});

test("a remote running shift newer than 24h is adopted as the current shift", () => {
  const h = setup();
  const now = Date.now();
  h.call("applyRemoteRow", "shifts", shiftRow({
    status: "active", clock_in: iso(now - 2 * HOUR), clock_out: null,
    hourly_rate: null, updated_at: iso(now - 2 * HOUR),
  }));
  const cs = h.get("currentShift");
  assert.ok(cs);
  assert.equal(cs.syncId, "shift-1");
  assert.equal(h.get("logs").length, 0, "a running shift is never a log entry");
});

test("a remote running shift older than 24h is NOT adopted (the 1181-hour orphan)", () => {
  const h = setup();
  const now = Date.now();
  const changed = h.call("applyRemoteRow", "shifts", shiftRow({
    status: "active", clock_in: iso(now - 30 * 24 * HOUR), clock_out: null,
    hourly_rate: null, updated_at: iso(now - HOUR),
  }));
  assert.equal(changed, true);
  assert.equal(h.get("currentShift"), null);
  const c = h.get("syncConflicts");
  assert.equal(c.length, 1);
  assert.equal(c[0].kind, "stale");
  assert.equal(c[0].id, "shift-1");
});

test("a remote clock-out of the running shift ends it here and stores it as a log", () => {
  const h = setup();
  const now = Date.now();
  h.set("currentShift", {
    syncId: "shift-1", projectId: "pA", startTime: now - 3 * HOUR,
    breakStart: null, totalBreakMs: 0, updatedAt: now - 3 * HOUR,
  });
  h.call("applyRemoteRow", "shifts", shiftRow({
    clock_in: iso(now - 3 * HOUR), clock_out: iso(now), updated_at: iso(now),
  }));
  assert.equal(h.get("currentShift"), null);
  assert.equal(h.get("logs").length, 1);
});

test("double clock-in: the newer running shift wins, the older is held as a conflict (not dropped)", () => {
  const h = setup();
  const now = Date.now();
  h.set("currentShift", {
    syncId: "shift-local", projectId: "pA", startTime: now - 2 * HOUR,
    breakStart: null, totalBreakMs: 0, updatedAt: now - 2 * HOUR,
  });
  h.call("applyRemoteRow", "shifts", shiftRow({
    id: "shift-remote", status: "active", clock_in: iso(now - HOUR),
    clock_out: null, hourly_rate: null, updated_at: iso(now - HOUR),
  }));
  assert.equal(h.get("currentShift").syncId, "shift-remote");
  const c = h.get("syncConflicts");
  assert.equal(c.length, 1);
  assert.equal(c[0].id, "shift-local");
  assert.equal(c[0].verified, false, "verified against the server before anything is deleted");
});

test("shift push rows always include hourly_rate (the adapter sends it as p_hourly_rate; avoids the PGRST203 overload ambiguity)", () => {
  const h = setup();
  const active = h.call("shiftToParams", {
    syncId: "s", projectId: "pA", startTime: T0, totalBreakMs: 0, updatedAt: T0,
  });
  assert.ok("hourly_rate" in active);
  assert.equal(active.hourly_rate, null);
  assert.equal(Object.keys(active).length, 12);
  const done = h.call("shiftToParams", {
    syncId: "s", projectId: "pA", startTimeISO: iso(T0), endTimeISO: iso(T0 + HOUR),
    breakMs: 0, hourlyRate: 18, updatedAt: T0,
  });
  assert.equal(done.hourly_rate, 18);
  assert.equal(done.project_id, "proj-A");
});

// ---------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------

const invoiceRow = (o = {}) => ({
  id: "inv-1", project_id: "proj-A", invoice_number: 7, language: "en",
  discount: 0, include_signature: false, created_at: iso(T0),
  updated_at: iso(T0), deleted_at: null,
  line_items: { meta: {}, items: [{ type: "work", amount: 60 }, { type: "expense", amount: 15 }] },
  ...o,
});

test("a pulled invoice uses the total stored in meta, not a re-sum of its lines", () => {
  const h = setup();
  h.call("applyRemoteRow", "invoices", invoiceRow({
    line_items: {
      meta: { total: 15, isProductInvoice: true },
      items: [{ type: "work", amount: 60 }, { type: "expense", amount: 15, isAutoGenerated: true }],
    },
  }));
  assert.equal(h.get("invoices")[0].total, 15);
});

test("a pulled invoice from an older client keeps local paid/exported/numberSource", () => {
  const h = setup();
  h.set("invoices", [{
    id: 9, syncId: "inv-1", projectId: "pA", invoiceNumber: 7, paid: true,
    paidAt: "2026-12-05", exported: true, numberSource: "server", updatedAt: T0,
  }]);
  h.call("applyRemoteRow", "invoices", invoiceRow({ updated_at: iso(T0 + 1000) }));
  const [inv] = h.get("invoices");
  assert.equal(inv.id, 9);
  assert.equal(inv.paid, true);
  assert.equal(inv.paidAt, "2026-12-05");
  assert.equal(inv.exported, true);
  assert.equal(inv.numberSource, "server");
  assert.equal(inv.total, 75, "no meta.total: falls back to the item sum");
});
