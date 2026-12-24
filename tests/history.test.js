// History search and month groups (core/history.js).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const log = (id, start, notes = "", hours = 2) => ({
  id,
  projectId: "A",
  date: new Date(start).toLocaleDateString("en-US"),
  startTimeISO: start,
  netDurationMs: hours * 3600000,
  hourlyRate: 5,
  notes,
});

function setup() {
  const h = loadCore();
  h.set("projects", [{ id: "A", name: "A", hourlyRate: 5 }, { id: "B", name: "B", hourlyRate: 5 }]);
  h.set("activeProjectId", "A");
  return h;
}
const shape = (groups) => JSON.parse(JSON.stringify(groups.map((g) => [g.period, g.items.map((i) => i.id)])));

test("records are grouped by month, newest first, and the list itself isn't touched", () => {
  const { ctx } = setup();
  const logs = [
    log(1, "2026-11-02T08:00:00.000Z"),
    log(2, "2026-12-05T08:00:00.000Z"),
    log(3, "2025-12-05T08:00:00.000Z"),
    log(4, "2026-12-20T08:00:00.000Z"),
  ];
  assert.deepEqual(shape(ctx.groupHistory("logs", logs)), [["2026-12", [4, 2]], ["2026-11", [1]], ["2025-12", [3]]]);
  assert.deepEqual(logs.map((l) => l.id), [1, 2, 3, 4]);
  assert.equal(ctx.historyPeriodLabel("2026-12"), "December 2026");
  assert.equal(ctx.historySummary("logs", logs), "4 entries · 8.00 hrs · $40.00");
});

test("a record without a readable date is still listed, last", () => {
  const { ctx } = setup();
  const items = [
    { id: 1, date: "soon", title: "Odd", category: "Other", amount: 1 },
    { id: 2, date: "12/5/2026", title: "Cable", category: "Other", amount: 2 },
  ];
  assert.deepEqual(shape(ctx.groupHistory("expenses", items)), [["2026-12", [2]], ["", [1]]]);
  assert.equal(ctx.historyPeriodLabel(""), "No date");
});

test("search needs every word, ignores case and accents, and knows month names", () => {
  const { ctx } = setup();
  const logs = [
    log(1, "2026-12-02T08:00:00.000Z", "Café setup"),
    log(2, "2026-12-03T08:00:00.000Z", "إصلاح الشبكة"),
    log(3, "2026-11-03T08:00:00.000Z", "Setup"),
  ];
  const find = (q) => ctx.groupHistory("logs", logs, q).flatMap((g) => g.items.map((i) => i.id)).join();
  assert.equal(find("CAFE"), "1");
  assert.equal(find("setup december"), "1");
  assert.equal(find("اصلاح"), "2");
  assert.equal(find("2026-11"), "3");
  assert.equal(find("  "), "2,1,3");
  assert.equal(find("setup nothing"), "");
});

test("invoices are found by number, client, line text and status", () => {
  const { ctx } = setup();
  const inv = (id, extra) => ({ id, invoiceNumber: id, dateIssued: "2026-12-01", total: 10, paid: false, clientDetails: "School", lineItems: [], ...extra });
  const items = [
    inv(1, { paid: true, dueDate: "2020-01-01" }),
    inv(2, { dueDate: "2020-01-01", clientDetails: "Bakery" }),
    inv(3, { lineItems: [{ description: "Starlink" }] }),
  ];
  const find = (q) => ctx.groupHistory("invoices", items, q).flatMap((g) => g.items.map((i) => i.id)).join();
  assert.equal(find("#2"), "2");
  assert.equal(find("bakery"), "2");
  assert.equal(find("starlink"), "3");
  assert.equal(find("overdue"), "2");
  assert.equal(find("outstanding"), "2,3");
  assert.equal(find("paid"), "1");
});

test("invoices are grouped by year, with what's unpaid", () => {
  const { ctx } = setup();
  const inv = (id, dateIssued, paid) => ({ id, invoiceNumber: id, dateIssued, total: 10, paid });
  const items = [inv(1, "2026-12-01", true), inv(2, "2026-02-01", false), inv(3, "2025-12-01", true)];
  assert.deepEqual(shape(ctx.groupHistory("invoices", items)), [["2026", [1, 2]], ["2025", [3]]]);
  assert.equal(ctx.historyPeriodLabel("2026"), "2026");
  assert.equal(ctx.historySummary("invoices", items), "3 invoices · $30.00 · $10.00 unpaid");
});

test("which groups start open", () => {
  const h = setup();
  const { ctx } = h;
  const nov = { period: "2026-11", items: [log(1, "2026-11-03T08:00:00.000Z")] };
  assert.equal(ctx.isHistoryPeriodOpen("logs", nov, 0, 50), true, "the newest");
  assert.equal(ctx.isHistoryPeriodOpen("logs", nov, 1, 50), false);
  assert.equal(ctx.isHistoryPeriodOpen("logs", nov, 1, 5), true, "a short list");
  assert.equal(ctx.isHistoryPeriodOpen("invoices", { period: "2025", items: [{ paid: true }] }, 1, 50), false);
  assert.equal(ctx.isHistoryPeriodOpen("invoices", { period: "2025", items: [{ paid: true }, { paid: false }] }, 1, 50), true, "unpaid");

  ctx.historyView("logs").query = "x";
  assert.equal(ctx.isHistoryPeriodOpen("logs", nov, 1, 50), true, "a search");

  // A record saved by hand clears the search and opens its group.
  ctx.showInHistory("logs", nov.items[0]);
  assert.equal(ctx.historyView("logs").query, "");
  assert.equal(ctx.isHistoryPeriodOpen("logs", nov, 1, 50), true);

  h.set("activeProjectId", "B");
  assert.equal(ctx.isHistoryPeriodOpen("logs", nov, 1, 50), false, "another project starts fresh");
});
