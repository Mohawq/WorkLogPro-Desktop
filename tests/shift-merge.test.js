// Same-day shift merging: consolidateDailyLogs() (core/shift-tracking.js).
// Background: CLAUDE.md 4B and 4H, and the "3h+4h became 11h" double-count
// described in consolidateDailyLogs()'s own comments.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const HOUR = 60 * 60 * 1000;

function log(id, projectId, startISO, hours, extra = {}) {
  const start = new Date(startISO).getTime();
  return {
    id,
    syncId: `sync-${id}`,
    projectId,
    date: new Date(start).toLocaleDateString(),
    startTimeISO: new Date(start).toISOString(),
    endTimeISO: new Date(start + hours * HOUR).toISOString(),
    breakMs: 0,
    netDurationMs: hours * HOUR,
    hourlyRate: 20,
    notes: "",
    ...extra,
  };
}

function setup(logs) {
  const h = loadCore();
  h.set("projects", [
    { id: "pA", syncId: "proj-A", name: "A", hourlyRate: 20 },
    { id: "pB", syncId: "proj-B", name: "B", hourlyRate: 30 },
  ]);
  h.set("logs", logs);
  return h;
}

test("two sessions on the same project and day merge into one log with the summed hours", () => {
  // unshift() order: newest first, like clockOut() leaves it
  const h = setup([
    log(200, "pA", "2026-12-01T13:00:00Z", 4),
    log(100, "pA", "2026-12-01T08:00:00Z", 3),
  ]);
  h.call("consolidateDailyLogs");
  const logs = h.get("logs");

  assert.equal(logs.length, 1);
  const m = logs[0];
  assert.equal(m.netDurationMs, 7 * HOUR);
  assert.equal(m.sessionCount, 2);
  assert.equal(m.startTimeISO, "2026-12-01T08:00:00.000Z");
  assert.equal(m.endTimeISO, "2026-12-01T17:00:00.000Z");
  assert.equal(m.breakMs, 2 * HOUR, "gap between sessions counts as break");
});

test("the merged log keeps the OLDEST session's id and syncId (so the push updates the existing server row)", () => {
  const h = setup([
    log(200, "pA", "2026-12-01T13:00:00Z", 4),
    log(100, "pA", "2026-12-01T08:00:00Z", 3),
  ]);
  h.call("consolidateDailyLogs");
  const [m] = h.get("logs");
  assert.equal(m.id, 100);
  assert.equal(m.syncId, "sync-100");
  assert.deepEqual([...m.mergedSyncIds].sort(), ["sync-100", "sync-200"]);
});

test("the absorbed session is soft-deleted, with a full record snapshot in pendingDeletions (Rule 9)", () => {
  const h = setup([
    log(200, "pA", "2026-12-01T13:00:00Z", 4),
    log(100, "pA", "2026-12-01T08:00:00Z", 3),
  ]);
  h.call("consolidateDailyLogs");

  const pd = h.get("pendingDeletions");
  assert.equal(pd.length, 1);
  assert.equal(pd[0].table, "logs");
  assert.equal(pd[0].id, 200);
  assert.equal(pd[0].synced, false);
  assert.equal(pd[0].record.syncId, "sync-200");
  assert.ok(pd[0].record.deletedAt, "snapshot carries deletedAt");
  assert.ok(pd[0].record.updatedAt, "snapshot carries updatedAt");

  // queued (under the server table name): the deletion of 200, then the merged 100
  const ops = h.queuedOps.map((o) => [o.table, o.record.syncId, !!o.record.deletedAt]);
  assert.deepEqual(ops, [
    ["shifts", "sync-200", true],
    ["shifts", "sync-100", false],
  ]);
});

test("same day, different projects: never merged (the composite projectId+date key)", () => {
  const h = setup([
    log(200, "pB", "2026-12-01T13:00:00Z", 4),
    log(100, "pA", "2026-12-01T08:00:00Z", 3),
  ]);
  h.call("consolidateDailyLogs");
  const logs = h.get("logs");
  assert.equal(logs.length, 2);
  assert.deepEqual(logs.map((l) => l.projectId).sort(), ["pA", "pB"]);
  assert.equal(h.get("pendingDeletions").length, 0);
  assert.equal(h.queuedOps.length, 0, "nothing changed, nothing queued");
});

test("same project, different days: never merged", () => {
  const h = setup([
    log(200, "pA", "2026-12-02T08:00:00Z", 4),
    log(100, "pA", "2026-12-01T08:00:00Z", 3),
  ]);
  h.call("consolidateDailyLogs");
  assert.equal(h.get("logs").length, 2);
});

test("sessions at different stored rates keep their real earnings (no re-pricing at today's rate)", () => {
  const h = setup([
    log(200, "pA", "2026-12-01T13:00:00Z", 1, { hourlyRate: 40 }),
    log(100, "pA", "2026-12-01T08:00:00Z", 3, { hourlyRate: 20 }),
  ]);
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 99 }]);
  h.call("consolidateDailyLogs");
  const [m] = h.get("logs");
  // 3h*20 + 1h*40 = 100 over 4h -> 25/h, not the project's current 99
  assert.equal(m.hourlyRate, 25);
  assert.equal((m.netDurationMs / HOUR) * m.hourlyRate, 100);
});

test("merging an already-merged log keeps every raw session in mergedSyncIds", () => {
  const prior = log(100, "pA", "2026-12-01T08:00:00Z", 3, {
    sessionCount: 2,
    mergedSyncIds: ["sync-100", "sync-150"],
  });
  const h = setup([log(200, "pA", "2026-12-01T13:00:00Z", 4), prior]);
  h.call("consolidateDailyLogs");
  const [m] = h.get("logs");
  assert.deepEqual([...m.mergedSyncIds].sort(), ["sync-100", "sync-150", "sync-200"]);
  assert.equal(m.netDurationMs, 7 * HOUR);
});

test("a group where every session has an unparseable date does not throw (the 4H load incident)", () => {
  const bad = (id) => ({
    ...log(id, "pA", "2026-12-01T08:00:00Z", 2),
    startTimeISO: "not a date",
    endTimeISO: "not a date",
    date: "not a date",
  });
  const h = setup([bad(200), bad(100)]);
  assert.doesNotThrow(() => h.call("consolidateDailyLogs"));
  const logs = h.get("logs");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].netDurationMs, 4 * HOUR, "hours are still kept");
  assert.ok(h.errors.length > 0, "logs a console.error instead");
});

test("a single session is returned untouched and not re-queued", () => {
  const only = log(100, "pA", "2026-12-01T08:00:00Z", 3);
  const h = setup([only]);
  h.call("consolidateDailyLogs");
  assert.deepEqual(h.get("logs"), [only]);
  assert.equal(h.queuedOps.length, 0);
});
