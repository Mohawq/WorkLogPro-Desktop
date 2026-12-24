// Reports (core/reports.js) and its Excel file (core/xlsx.js).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const shift = (id, projectId, start, hours, rate, extra = {}) => ({
  id,
  syncId: `log-${id}`,
  projectId,
  date: new Date(start).toLocaleDateString("en-US"),
  startTimeISO: start,
  endTimeISO: new Date(new Date(start).getTime() + hours * 3600000).toISOString(),
  breakMs: 0,
  netDurationMs: hours * 3600000,
  hourlyRate: rate,
  notes: "",
  ...extra,
});

function setup() {
  const h = loadCore({ globals: { TextEncoder } });
  h.set("projects", [
    { id: "A", syncId: "pA", name: "مدرسة <A>", hourlyRate: 99 },
    { id: "B", syncId: "pB", name: "B", hourlyRate: 20 },
  ]);
  h.set("logs", [
    shift(1, "A", "2026-11-30T22:00:00.000Z", 4, 5), // runs into December, counts in November
    shift(2, "A", "2026-12-02T08:00:00.000Z", 2, 5),
    shift(3, "B", "2026-12-03T08:00:00.000Z", 1, 20),
    shift(4, "B", "2025-12-03T08:00:00.000Z", 10, 20),
  ]);
  h.set("expenses", [{ id: 1, syncId: "e1", projectId: "A", date: "12/5/2026", title: "Cable & co", amount: 12.5, category: "Other" }]);
  h.set("invoices", [
    { id: 1, projectId: "A", invoiceNumber: 1, dateIssued: "2026-12-01", total: 20, paid: true, exported: true, lineItems: [{ type: "work", sourceLogSyncId: "log-1", amount: 20 }] },
    { id: 2, projectId: "A", invoiceNumber: 2, dateIssued: "2026-12-10", total: 10, paid: false, exported: true, lineItems: [{ type: "work", sourceLogSyncId: "log-2", amount: 10 }] },
    { id: 3, projectId: "A", invoiceNumber: 3, dateIssued: "2026-12-11", total: 500, paid: false, exported: false, lineItems: [] },
  ]);
  return h;
}

test("a year's months add up, at each shift's own stored rate, without unsent drafts", () => {
  const h = setup();
  const all = h.call("computeYearReport", 2026, "");
  assert.deepEqual(all.months[10], { hours: 4, earnings: 20, expenses: 0, invoiced: 0, paid: 0 });
  assert.deepEqual(all.months[11], { hours: 3, earnings: 30, expenses: 12.5, invoiced: 30, paid: 20 });
  assert.deepEqual(all.total, { hours: 7, earnings: 50, expenses: 12.5, invoiced: 30, paid: 20 });
  assert.equal(h.call("computeYearReport", 2026, "B").total.earnings, 20);
  assert.equal(h.call("computeYearReport", 2025, "").total.hours, 10);
});

test("still owed: unpaid sent invoices plus what no sent invoice covers", () => {
  const owed = setup().call("computeOwedByProject");
  assert.deepEqual(owed.map((r) => [r.projectId, r.unpaid, r.unpaidCount, r.notInvoiced]), [
    ["A", 10, 1, 12.5],
    ["B", 0, 0, 220],
  ]);
});

test("reading the reports changes and queues nothing", () => {
  const h = setup();
  const before = JSON.stringify([h.get("logs"), h.get("expenses"), h.get("invoices")]);
  h.call("computeYearReport", 2026, "");
  h.call("computeOwedByProject");
  h.ctx.buildReportSheets(2026, "");
  assert.equal(JSON.stringify([h.get("logs"), h.get("expenses"), h.get("invoices")]), before);
  assert.equal(h.queuedOps.length, 0);
});

test("the Excel file holds the filtered rows, typed cells and escaped text", () => {
  const h = setup();
  const bytes = Buffer.from(h.ctx.buildXlsx(h.ctx.buildReportSheets(2026, "A")));
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  const xml = bytes.toString("utf8"); // entries are stored uncompressed
  assert.match(xml, /مدرسة &lt;A&gt;/);
  assert.match(xml, /Cable &amp; co/);
  assert.match(xml, /<c r="A3" s="2"><v>46358<\/v>/); // 2 Dec 2026 as an Excel date
  assert.equal(h.ctx.buildReportSheets(2026, "A")[1].rows.length, 2);
  // crc-32 of the standard check string
  assert.equal(h.ctx.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});
