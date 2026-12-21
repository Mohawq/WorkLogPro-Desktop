// Invoice History order (2026-12-21 report): #10 (2026-09-02) showed above
// #20 after #10 was edited, and 2026-11-22 / 2026-08-04 / 2026-11-23 showed
// in that order, because the list rendered invoices[] in arrival order.
const test = require("node:test");
const assert = require("node:assert");
const { loadCore } = require("./helpers/load-core");

function order(list) {
  const h = loadCore();
  h.set("invoices", list);
  return h.get("invoices")
    .slice()
    .sort((a, b) => h.call("compareInvoicesNewestFirst", a, b))
    .map((inv) => inv.invoiceNumber);
}

test("newest issue date first, regardless of array order (the #10-above-#20 report)", () => {
  assert.deepEqual(
    order([
      { invoiceNumber: 10, dateIssued: "2026-09-02" },
      { invoiceNumber: 15, dateIssued: "2026-11-22" },
      { invoiceNumber: 3, dateIssued: "2026-08-04" },
      { invoiceNumber: 17, dateIssued: "2026-11-23" },
      { invoiceNumber: 20, dateIssued: "2026-12-14" },
    ]),
    [20, 17, 15, 10, 3],
  );
});

test("same date: higher number first, then newer createdAt", () => {
  assert.deepEqual(
    order([
      { invoiceNumber: 4, dateIssued: "2026-10-01", createdAt: "2026-10-01T09:00:00Z" },
      { invoiceNumber: 5, dateIssued: "2026-10-01", createdAt: "2026-10-01T08:00:00Z" },
      { invoiceNumber: "A", dateIssued: "2026-10-01", createdAt: "2026-10-02T00:00:00Z" },
      { invoiceNumber: "B", dateIssued: "2026-10-01", createdAt: "2026-10-03T00:00:00Z" },
    ]),
    [5, 4, "B", "A"],
  );
});

test("missing date falls back to createdAt, and a missing createdAt sorts last (never as 'now')", () => {
  assert.deepEqual(
    order([
      { invoiceNumber: 1 },
      { invoiceNumber: 2, createdAt: "2026-07-01T00:00:00Z" },
      { invoiceNumber: 3, dateIssued: "2026-06-01" },
    ]),
    [2, 3, 1],
  );
});
