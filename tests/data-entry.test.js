// Things typed or tapped that used to get lost or doubled (found in the
// 2026-12-24 review).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

function setup(opts) {
  const h = loadCore(opts);
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 20 }]);
  h.set("activeProjectId", "pA");
  return h;
}

const stored = (h) => JSON.parse(h.localStorage.getItem("wt_state"));

test("shift notes are saved while the shift runs, and shown again after a restart", async () => {
  const h = setup();
  const input = h.ctx.document.getElementById("notesInput");
  await h.ctx.clockIn();
  input.value = "Room 4";
  h.ctx.saveShiftNotes();
  assert.equal(stored(h).currentShift.notes, "Room 4");
  assert.equal(h.queuedOps.at(-1).record.notes, "Room 4", "and queued for the other devices");

  const again = loadCore({ localStorage: { wt_state: h.localStorage.getItem("wt_state") } });
  again.ctx.loadStoredData();
  again.ctx.renderShiftNotes();
  assert.equal(again.ctx.document.getElementById("notesInput").value, "Room 4");
});

test("notes: typing isn't interrupted, text typed before clocking in stays, an ended shift's text goes", async () => {
  const h = setup();
  const doc = h.ctx.document;
  const input = doc.getElementById("notesInput");
  input.value = "Before";
  h.ctx.renderShiftNotes();
  assert.equal(input.value, "Before");
  await h.ctx.clockIn();
  h.ctx.renderShiftNotes();
  assert.equal(h.get("currentShift").notes, "Before");

  doc.activeElement = input;
  input.value = "Before and";
  h.ctx.renderShiftNotes();
  assert.equal(input.value, "Before and");

  doc.activeElement = null;
  h.set("currentShift", null); // clocked out on another device
  h.ctx.renderShiftNotes();
  assert.equal(input.value, "");
});

function fillExpense(h, amount) {
  const doc = h.ctx.document;
  doc.getElementById("eDate").value = "2026-12-01";
  doc.getElementById("eTitle").value = "Taxi";
  doc.getElementById("eAmount").value = amount;
  doc.getElementById("eCategory").value = "Travel";
}

test("a second tap on Save while the receipt is being stored doesn't add the expense twice", async () => {
  const h = setup();
  fillExpense(h, "15");
  h.ctx.document.getElementById("eFile").files = [{ name: "a.jpg", type: "image/jpeg" }];
  let done;
  h.ctx.putReceiptVerified = () => new Promise((r) => (done = r));
  const submit = () => h.ctx.handleExpenseSubmit({ preventDefault() {} });
  submit();
  submit();
  done();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.get("expenses").length, 1);
  submit(); // the next one works again
  done();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.get("expenses").length, 2);
});

test("an expense of 0 shows an error under the field", () => {
  const h = setup();
  fillExpense(h, "0");
  const field = h.ctx.document.getElementById("eAmount");
  const attrs = {};
  field.id = "eAmount";
  field.setAttribute = (k, v) => (attrs[k] = v);
  h.ctx.document.getElementById("eFile").files = [];
  h.ctx.handleExpenseSubmit({ preventDefault() {} });
  assert.equal(h.get("expenses").length, 0);
  assert.equal(attrs["aria-invalid"], "true");
});

test("nothing is added to a project that no longer exists", async () => {
  const h = setup();
  h.set("activeProjectId", "gone");
  await h.ctx.clockIn();
  assert.equal(h.get("currentShift"), null);
});

test("days merged while loading keep their deletions and are saved", () => {
  const log = (id, from, to) => ({
    id, syncId: `log-${id}`, projectId: "pA", date: "12/1/2026", updatedAt: 1,
    startTimeISO: `2026-12-01T${from}:00:00.000Z`, endTimeISO: `2026-12-01T${to}:00:00.000Z`,
    breakMs: 0, netDurationMs: 3600000, hourlyRate: 20,
  });
  const old = { table: "logs", id: 9, deletedAt: 5, synced: true, record: { syncId: "old" } };
  const h = loadCore({
    localStorage: {
      wt_state: JSON.stringify({
        schemaVersion: 9, projects: [{ id: "pA", name: "A", hourlyRate: 20 }], activeProjectId: "pA",
        logs: [log(1, "08", "09"), log(2, "10", "11")], expenses: [], invoices: [], pendingDeletions: [old],
      }),
    },
  });
  h.ctx.loadStoredData();
  const ids = (list) => list.map((d) => d.record.syncId);
  assert.deepEqual(ids(h.get("pendingDeletions")), ["old", "log-2"]);
  assert.deepEqual(ids(stored(h).pendingDeletions), ["old", "log-2"]);
  assert.equal(stored(h).logs.length, 1);
});

test("ids given to pulled records never repeat", () => {
  const h = loadCore();
  const ids = Array.from({ length: 3000 }, () => h.ctx.nextLocalNumericId());
  assert.equal(new Set(ids).size, 3000);
});
