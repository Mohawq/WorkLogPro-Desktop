// loadStoredData() and the schema migrations (core/storage.js, core/state.js).
// Background: CLAUDE.md 4C (versioned envelope) and 4H (the load-order
// incident that led to a duplicate project and orphaned history).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const HOUR = 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function boot(stored) {
  const h = loadCore({ localStorage: stored });
  h.call("loadStoredData");
  return h;
}

const envelope = (obj) => ({ wt_state: JSON.stringify(obj) });
const stored = (h) => JSON.parse(h.localStorage.getItem("wt_state"));

const oldLog = (id, startISO, hours, extra = {}) => ({
  id,
  date: new Date(startISO).toLocaleDateString(),
  startTimeISO: startISO,
  endTimeISO: new Date(Date.parse(startISO) + hours * HOUR).toISOString(),
  breakMs: 0,
  netDurationMs: hours * HOUR,
  hourlyRate: 20,
  notes: "",
  ...extra,
});

test("fresh install (nothing stored): zero projects, so the picker creates the first one", () => {
  const h = boot({});
  assert.deepEqual(h.get("projects"), []);
  assert.equal(stored(h).schemaVersion, h.get("SCHEMA_VERSION"));
});

test("pre-envelope install (old wt_* keys): data moves into one default project, old keys removed", () => {
  const h = boot({
    wt_hourly_rate: "17.5",
    wt_shift_logs: JSON.stringify([oldLog(1, "2026-01-05T08:00:00.000Z", 4)]),
    wt_expenses: JSON.stringify([{ id: 2, title: "Bus", amount: 3 }]),
  });
  const projects = h.get("projects");
  assert.equal(projects.length, 1);
  assert.equal(projects[0].hourlyRate, 17.5);
  assert.match(projects[0].syncId, UUID);

  const [log] = h.get("logs");
  assert.equal(log.projectId, projects[0].id);
  assert.match(log.syncId, UUID);
  assert.equal(h.get("expenses")[0].projectId, projects[0].id);

  for (const k of ["wt_hourly_rate", "wt_shift_logs", "wt_expenses", "wt_active_shift"]) {
    assert.equal(h.localStorage.getItem(k), null, `${k} removed`);
  }
  assert.equal(stored(h).schemaVersion, h.get("SCHEMA_VERSION"));
});

test("v2 envelope: everything lands in one project and gets every later version's fields", () => {
  const h = boot(envelope({
    schemaVersion: 2,
    hourlyRate: 22,
    currentShift: null,
    logs: [oldLog(1, "2026-01-05T08:00:00.000Z", 4)],
    expenses: [{ id: 2, title: "Bus", amount: 3 }],
    invoices: [{ id: 3, invoiceNumber: 1, total: 88 }],
    nextInvoiceNumber: 2,
    businessName: "Me",
  }));
  const [p] = h.get("projects");
  assert.equal(p.name, "Almurooj School");
  assert.equal(p.hourlyRate, 22);
  assert.equal(h.get("activeProjectId"), p.id);

  const [inv] = h.get("invoices");
  assert.equal(inv.projectId, p.id);
  assert.match(inv.syncId, UUID);
  assert.equal(inv.numberSource, "local", "v5 default");
  assert.equal(inv.exported, true, "v5 default: it already existed, so it was sent");
  assert.equal(inv.paid, false, "v6 default: never inferred as paid");
  assert.equal(h.get("nextInvoiceNumber"), 2);
  assert.equal(h.get("businessName"), "Me");

  const saved = stored(h);
  assert.equal(saved.schemaVersion, h.get("SCHEMA_VERSION"));
  assert.deepEqual(saved.syncConflicts, []);
  assert.deepEqual(saved.pendingDeletions, []);
});

test("v3 -> v4 keeps any syncId already present and only fills the missing ones", () => {
  const h = boot(envelope({
    schemaVersion: 3,
    projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "keep-me" }],
    activeProjectId: "p1",
    logs: [oldLog(1, "2026-01-05T08:00:00.000Z", 4, { projectId: "p1" })],
    expenses: [], invoices: [],
  }));
  assert.equal(h.get("projects")[0].syncId, "keep-me");
  assert.match(h.get("logs")[0].syncId, UUID);
  assert.ok(Number.isFinite(h.get("logs")[0].updatedAt));
});

test("v5 -> v6 keeps an invoice that was already marked paid", () => {
  const h = boot(envelope({
    schemaVersion: 5,
    projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [], expenses: [],
    invoices: [
      { id: 1, projectId: "p1", paid: true, paidAt: "2026-11-01", syncId: "i1", updatedAt: 1 },
      { id: 2, projectId: "p1", syncId: "i2", updatedAt: 1 },
    ],
  }));
  const [a, b] = h.get("invoices");
  assert.equal(a.paid, true);
  assert.equal(a.paidAt, "2026-11-01");
  assert.equal(b.paid, false);
  assert.equal(b.paidAt, null);
});

test("v6 -> v7: an already-merged log gets mergedSyncIds = [its own syncId]; plain logs get none", () => {
  const h = boot(envelope({
    schemaVersion: 6,
    projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [
      oldLog(1, "2026-01-05T08:00:00.000Z", 7, { projectId: "p1", syncId: "m1", sessionCount: 2, updatedAt: 1 }),
      oldLog(2, "2026-01-06T08:00:00.000Z", 3, { projectId: "p1", syncId: "l2", updatedAt: 1 }),
    ],
    expenses: [], invoices: [],
  }));
  const logs = h.get("logs");
  const merged = logs.find((l) => l.syncId === "m1");
  const plain = logs.find((l) => l.syncId === "l2");
  assert.deepEqual(merged.mergedSyncIds, ["m1"]);
  assert.equal("mergedSyncIds" in plain, false);
});

test("a current-version envelope loads as-is and is not rewritten", () => {
  const h0 = loadCore();
  const version = h0.get("SCHEMA_VERSION");
  const env = envelope({
    schemaVersion: version,
    projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [oldLog(1, "2026-01-05T08:00:00.000Z", 3, { projectId: "p1", syncId: "l1", updatedAt: 1 })],
    expenses: [], invoices: [], syncCursor: 123, pendingDeletions: [], syncConflicts: [],
  });
  const h = boot(env);
  assert.equal(h.localStorage.getItem("wt_state"), env.wt_state, "untouched on disk");
  assert.equal(h.get("syncCursor"), 123);
  assert.equal(h.get("logs")[0].hourlyRate, 20);
});

test("loading never re-prices stored shifts from the project's current rate", () => {
  const h = boot(envelope({
    schemaVersion: 7,
    projects: [{ id: "p1", name: "A", hourlyRate: 99, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [oldLog(1, "2026-01-05T08:00:00.000Z", 3, { projectId: "p1", syncId: "l1", hourlyRate: 18, updatedAt: 1 })],
    expenses: [], invoices: [],
  }));
  assert.equal(h.get("logs")[0].hourlyRate, 18);
});

test("INCIDENT 4H: corrupted log dates never leave projects empty after load", () => {
  const h = boot(envelope({
    schemaVersion: 7,
    projects: [{ id: "p1", name: "Almurooj School", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [
      oldLog(1, "2026-01-05T08:00:00.000Z", 3, { projectId: "p1", syncId: "a", startTimeISO: "garbage", endTimeISO: "garbage", date: "garbage" }),
      oldLog(2, "2026-01-05T12:00:00.000Z", 3, { projectId: "p1", syncId: "b", startTimeISO: "garbage", endTimeISO: "garbage", date: "garbage" }),
    ],
    expenses: [{ id: 5, projectId: "p1", title: "Bus", amount: 3 }],
    invoices: [],
  }));
  assert.equal(h.get("projects").length, 1, "the project survives");
  assert.equal(h.get("activeProjectId"), "p1");
  assert.equal(h.get("expenses").length, 1, "the rest of the load completes");
});

test("INCIDENT 4H: even if loading aborts mid-way, projects were already read first", () => {
  // Force consolidateDailyLogs() itself to throw, the way the old
  // RangeError did, and check the order still protects projects[].
  const h = loadCore({
    localStorage: envelope({
      schemaVersion: 7,
      projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
      activeProjectId: "p1",
      logs: [oldLog(1, "2026-01-05T08:00:00.000Z", 3, { projectId: "p1" })],
      expenses: [], invoices: [{ id: 9, projectId: "p1" }],
    }),
  });
  h.ctx.consolidateDailyLogs = () => {
    throw new RangeError("Invalid time value");
  };
  assert.doesNotThrow(() => h.call("loadStoredData"));
  assert.equal(h.get("projects").length, 1);
  assert.equal(h.get("activeProjectId"), "p1");
  assert.ok(h.errors.length > 0, "logged, not swallowed silently");
});

test("unparseable wt_state: load does not throw and nothing is overwritten", () => {
  const h = boot({ wt_state: "{not json" });
  assert.equal(h.localStorage.getItem("wt_state"), "{not json");
  assert.ok(h.errors.length > 0);
});
