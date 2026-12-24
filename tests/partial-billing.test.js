// A shift can grow after it was invoiced: work later the same day is merged
// into the same entry, or its Work Time is raised by hand. The whole entry
// used to count as billed, so the extra hours were never offered on an
// invoice nor shown as owed (2026-11-22: 1.93 h billed on #15 in the
// morning, 3.23 h worked by the evening).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const HOUR = 60 * 60 * 1000;
const DAY = "2026-12-01";

function setup(hours = 2, rate = 20) {
  const h = loadCore();
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 20 }]);
  h.set("activeProjectId", "pA");
  h.set("expenses", []);
  h.set("invoices", []);
  h.set("logs", [log(1, 8, 8 + hours, rate)]);
  return h;
}

const log = (id, from, to, hourlyRate = 20) => ({
  id,
  syncId: `log-${id}`,
  projectId: "pA",
  date: "12/1/2026",
  startTimeISO: new Date(Date.parse(`${DAY}T00:00:00Z`) + from * HOUR).toISOString(),
  endTimeISO: new Date(Date.parse(`${DAY}T00:00:00Z`) + to * HOUR).toISOString(),
  breakMs: 0,
  netDurationMs: (to - from) * HOUR,
  hourlyRate,
  notes: "",
});

// Create Invoice with these shifts ticked, then export (and mark paid).
async function invoice(h, logIds, { paid = true } = {}) {
  h.ctx.document.querySelectorAll = (sel) =>
    sel === ".inv-shift-check:checked" ? logIds.map((id) => ({ value: String(id) })) : [];
  h.ctx.document.getElementById("invNumber").value = "";
  await h.ctx.handleCreateInvoiceSubmit({ preventDefault() {} });
  h.ctx.saveInvoiceRecord(h.ctx.buildInvoiceSnapshot(h.ref("invoiceDraft")), { exported: true });
  const inv = h.ref("invoices")[0];
  inv.paid = paid;
  return inv;
}

const owed = (h) => h.call("computeUnbilledPayout", "pA").total;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test("hours worked after the day was invoiced are still owed, and the next invoice bills only those", async () => {
  const h = setup(2);
  await invoice(h, [1]);
  assert.equal(owed(h), 0);

  h.ref("logs").unshift(log(2, 14, 17));
  h.ctx.consolidateDailyLogs();
  assert.equal(h.get("logs").length, 1);
  assert.equal(owed(h), 60);
  assert.equal(h.call("computeOwedByProject")[0].notInvoiced, 60);

  await invoice(h, [1]);
  near(h.get("invoices")[0].lineItems[0].hours, 3);
  assert.equal(h.get("invoices")[0].total, 60);
  assert.equal(owed(h), 0);
  assert.equal(h.ctx.getInvoiceCoverage("pA").logs.has(1), true);
});

test("the billed session was absorbed into another entry: its hours still count as billed", async () => {
  const h = setup(2);
  h.set("logs", [log(5, 8, 10)]);
  await invoice(h, [5]);
  h.ref("logs").unshift(log(2, 14, 17)); // a smaller id: this one's syncId survives the merge
  h.ctx.consolidateDailyLogs();
  assert.equal(h.get("logs")[0].syncId, "log-2");
  assert.equal(owed(h), 60);
});

test("the later hours had another rate: only what they earned is owed", async () => {
  const h = setup(2, 20);
  await invoice(h, [1]);
  h.ref("logs").unshift(log(2, 14, 16, 30));
  h.ctx.consolidateDailyLogs();
  assert.equal(h.get("logs")[0].hourlyRate, 25);
  assert.equal(owed(h), 60);
});

test("an unpaid invoice: the picker sees only the rest, Payout Due the whole shift", async () => {
  const h = setup(2);
  await invoice(h, [1], { paid: false });
  h.ref("logs")[0].netDurationMs = 3 * HOUR;
  assert.equal(owed(h), 60);
  near(h.ctx.getInvoiceCoverage("pA").partial.get(1).hours, 1);
});

test("changing the hours by hand in the preview, or re-saving the entry, leaves nothing owed", async () => {
  const h = setup(2);
  const inv = await invoice(h, [1]);
  h.ctx.reopenInvoice(inv.id);
  h.ref("invoiceDraft").workItems[0].hours = 1.5;
  h.ctx.saveInvoiceRecord(h.ctx.buildInvoiceSnapshot(h.ref("invoiceDraft")), { exported: true });
  assert.equal(h.get("invoices")[0].total, 30);
  assert.equal(owed(h), 0);
  h.ref("logs")[0].netDurationMs += 90 * 1000; // seconds lost to the form's minutes
  assert.equal(owed(h), 0);
});

test("a line from before this was recorded still covers the whole entry", async () => {
  const h = setup(2);
  const inv = await invoice(h, [1]);
  inv.lineItems.forEach((li) => {
    delete li.sourceHours;
    delete li.sourceRate;
  });
  h.ref("logs")[0].netDurationMs = 5 * HOUR;
  assert.equal(owed(h), 0);
});

test("rows are whole cents and add up to the total, the same as Payout Due", async () => {
  const h = setup(2);
  // 3 x 1.1 h x $2.27 = 3 x 2.497: unrounded 7.49, printed rows 3 x 2.50
  h.set("logs", [1, 2, 3].map((id) => ({
    ...log(id, 8, 9.1, 2.27),
    date: `12/${id}/2026`,
  })));
  const before = owed(h);
  const inv = await invoice(h, [1, 2, 3]);
  assert.deepEqual(Array.from(inv.lineItems, (l) => l.amount), [2.5, 2.5, 2.5]);
  assert.equal(inv.total, 7.5);
  assert.equal(before, 7.5);
});
