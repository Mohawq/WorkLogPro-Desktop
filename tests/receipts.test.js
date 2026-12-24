// Receipts in IndexedDB (schema v8, core/receipt-store.js, CLAUDE.md 4C
// "Receipts"). The real IndexedDB part is browser-only; here the store
// calls are replaced on ctx so the migration's ordering rules can be
// checked: fileData is only ever dropped after a verified copy exists AND
// the new shape was saved.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const v7 = (extra = {}) => ({
  wt_state: JSON.stringify({
    schemaVersion: 7,
    projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [],
    invoices: [],
    expenses: [
      { id: 1, projectId: "p1", title: "Taxi", amount: 5, date: "12/1/2026",
        fileName: "r.png", fileType: "image/png", fileData: PNG, syncId: "e1", updatedAt: 1 },
      { id: 2, projectId: "p1", title: "Lunch", amount: 9, date: "12/2/2026",
        fileName: null, fileType: null, fileData: null, syncId: "e2", updatedAt: 1 },
    ],
    pendingDeletions: [
      { table: "expenses", id: 9, deletedAt: 5, synced: false,
        record: { id: 9, syncId: "e9", fileData: PNG, deletedAt: 5 } },
    ],
    ...extra,
  }),
});

function boot(stored) {
  const h = loadCore({ localStorage: stored });
  h.call("loadStoredData");
  return h;
}
const stored = (h) => JSON.parse(h.localStorage.getItem("wt_state"));

test("v7 -> v8 load: receiptId added, fileData LEFT in place (moved later, async)", () => {
  const h = boot(v7());
  const s = stored(h);
  assert.equal(s.schemaVersion, h.get("SCHEMA_VERSION"));
  const [e1, e2] = s.expenses;
  assert.equal(e1.fileData, PNG, "never dropped by the synchronous load step");
  assert.equal(e1.receiptId, null);
  assert.equal(e2.receiptId, null);
});

test("v7 -> v8 load: deleted-expense snapshots lose their receipt bytes, keep the rest", () => {
  const h = boot(v7());
  const pd = stored(h).pendingDeletions[0];
  assert.equal("fileData" in pd.record, false);
  assert.equal(pd.record.syncId, "e9");
  assert.equal(pd.synced, false);
});

test("migration: verified copy + successful save -> fileData replaced by receiptId", async () => {
  const h = boot(v7());
  const saved = [];
  h.ctx.putReceiptVerified = async (id, blob, name, type) => {
    assert.ok(blob.size > 0);
    saved.push({ id, name, type });
  };
  const moved = await h.ctx.migrateReceiptsToIndexedDB();
  assert.equal(moved, 1);
  const e1 = stored(h).expenses.find((e) => e.id === 1);
  assert.equal("fileData" in e1, false);
  assert.equal(e1.receiptId, saved[0].id);
  assert.equal(saved[0].name, "r.png");
});

test("migration: if storing the file fails, nothing changes", async () => {
  const h = boot(v7());
  h.ctx.putReceiptVerified = async () => { throw new Error("IndexedDB unavailable"); };
  const moved = await h.ctx.migrateReceiptsToIndexedDB();
  assert.equal(moved, 0);
  const e1 = stored(h).expenses.find((e) => e.id === 1);
  assert.equal(e1.fileData, PNG);
  assert.equal(e1.receiptId, null);
});

test("migration: if saving wt_state fails, fileData is restored and the new file discarded", async () => {
  const h = boot(v7());
  const discarded = [];
  h.ctx.putReceiptVerified = async () => {};
  h.ctx.discardReceipt = (id) => discarded.push(id);
  h.localStorage.setItem = () => { const e = new Error("full"); e.name = "QuotaExceededError"; throw e; };
  const moved = await h.ctx.migrateReceiptsToIndexedDB();
  assert.equal(moved, 0);
  const e1 = h.get("expenses").find((e) => e.id === 1);
  assert.equal(e1.fileData, PNG, "memory matches what is still on disk");
  assert.equal(e1.receiptId, null);
  assert.equal(discarded.length, 1);
});

test("migration: an expense deleted while its file was being stored is not resurrected", async () => {
  const h = boot(v7());
  const discarded = [];
  h.ctx.discardReceipt = (id) => discarded.push(id);
  h.ctx.putReceiptVerified = async () => {
    h.set("expenses", h.ref("expenses").filter((e) => e.id !== 1));
  };
  await h.ctx.migrateReceiptsToIndexedDB();
  assert.equal(h.get("expenses").some((e) => e.id === 1), false);
  assert.equal(discarded.length, 1, "the orphaned copy is removed");
});

test("dataUrlToBlob decodes base64 data URLs byte-for-byte", async () => {
  const h = boot(v7());
  const blob = h.ctx.dataUrlToBlob(PNG);
  assert.equal(blob.type, "image/png");
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.deepEqual(bytes, Buffer.from(PNG.split(",")[1], "base64"));
});

test("a pull keeps the local receiptId (receipts never sync)", () => {
  const h = loadCore();
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "S", hourlyRate: 20, updatedAt: 1 }]);
  h.set("expenses", [{ id: 5, syncId: "exp-1", projectId: "pA", title: "Taxi", amount: 10,
    fileName: "r.png", fileType: "image/png", receiptId: "rid-1", updatedAt: 1 }]);
  h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 11, description: "Taxi",
    expense_date: "2026-12-09", updated_at: new Date(5000).toISOString(), deleted_at: null,
  });
  const [e] = h.get("expenses");
  assert.equal(e.amount, 11);
  assert.equal(e.receiptId, "rid-1");
  assert.equal("fileData" in e, false);
});

test("a remote delete also discards this device's receipt file", () => {
  const h = loadCore();
  const discarded = [];
  h.ctx.discardReceipt = (id) => discarded.push(id);
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "S", hourlyRate: 20, updatedAt: 1 }]);
  h.set("expenses", [{ id: 5, syncId: "exp-1", projectId: "pA", title: "Taxi", amount: 10,
    receiptId: "rid-1", updatedAt: 1 }]);
  h.call("applyRemoteRow", "expenses", {
    id: "exp-1", project_id: "proj-A", amount: 10, description: "Taxi",
    expense_date: "2026-12-09", updated_at: new Date(5000).toISOString(), deleted_at: new Date(5000).toISOString(),
  });
  assert.equal(h.get("expenses").length, 0);
  assert.deepEqual(discarded, ["rid-1"]);
});

// Found by the 2026-12-21 full app test: a migration run with nothing to
// move finished synchronously and left its "running" flag set forever, so
// the run after restoring a backup returned "0 moved" without looking.
// Restored receipts stayed in localStorage (and weren't uploaded) until
// the next launch.
test("migration after an empty run (startup) still moves restored receipts", async () => {
  const h = boot(v7());
  const pending = h.get("expenses").filter((e) => e.fileData);
  // Startup: nothing to move yet.
  h.set("expenses", []);
  assert.equal(await h.ctx.migrateReceiptsToIndexedDB(), 0);
  // A restore brings receipts back as fileData.
  h.set("expenses", pending);
  h.ctx.putReceiptVerified = async () => {};
  assert.equal(await h.ctx.migrateReceiptsToIndexedDB(), 1);
  assert.equal(stored(h).expenses.some((e) => e.fileData), false);
});
