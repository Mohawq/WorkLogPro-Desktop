// Expense dates across devices (found by the 2026-12-21 full app test).
// expenseDateToISO() used toISOString(), the UTC day: in Berlin an expense
// dated 12/15/2026 was pushed as 2026-12-14, and the pull side read
// "2026-12-14" as UTC midnight, so every round trip between devices moved
// it one more day back. In a "21.12.2026" locale it became today's date.
// These tests switch the process time zone (Node applies a TZ change
// immediately; load-core pins UTC, so it's restored after each test).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

function inZone(tz, fn) {
  return async () => {
    const before = process.env.TZ;
    process.env.TZ = tz;
    try {
      await fn();
    } finally {
      process.env.TZ = before;
    }
  };
}

function device() {
  const h = loadCore();
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 5 }]);
  h.set("activeProjectId", "pA");
  h.set("expenses", []);
  return h;
}

for (const tz of ["Europe/Berlin", "America/New_York", "Asia/Tokyo", "UTC"]) {
  test(`expense date survives push + pull unchanged (${tz})`, inZone(tz, () => {
    const h = device();
    const params = h.call("expenseToParams", {
      id: 1, syncId: "e1", projectId: "pA", title: "Taxi", amount: 5,
      date: new Date(2026, 11, 15).toLocaleDateString(), updatedAt: 10,
    });
    assert.equal(params.expense_date, "2026-12-15");

    const other = device();
    other.call("applyExpenseRow", {
      id: "e1", project_id: "proj-A", description: "Taxi", amount: 5,
      expense_date: params.expense_date, updated_at: new Date(20).toISOString(),
    });
    const pulled = other.get("expenses")[0];
    assert.equal(pulled.date, new Date(2026, 11, 15).toLocaleDateString());
  }));
}

test("a day-first date (21.12.2026) is read as that day, not today", () => {
  assert.equal(device().call("expenseDateToISO", "21.12.2026"), "2026-12-21");
  assert.equal(device().call("expenseDateToISO", "12/1/2026"), "2026-12-01");
});

// Found on the owner's PC (2026-12-21): Windows set to write the day first
// (15/12/2026) made the month-first reading produce "2026-15-12".
test("slash dates follow this device's own day/month order", () => {
  const h = device();
  assert.equal(h.call("expenseDayKey", "15/12/2026", "dmy"), "2026-12-15");
  assert.equal(h.call("expenseDayKey", "1/8/2026", "dmy"), "2026-08-01");
  assert.equal(h.call("expenseDayKey", "1/8/2026", "mdy"), "2026-01-08");
  assert.equal(h.call("expenseDayKey", "15-12-2026", "dmy"), "2026-12-15");
  assert.equal(h.call("expenseDayKey", "2026/12/15", "ymd"), "2026-12-15");
  assert.equal(h.call("expenseDayKey", "15\u200f/12\u200f/2026", "dmy"), "2026-12-15");
  // An order that gives an impossible date falls back to the other one.
  assert.equal(h.call("expenseDayKey", "15/12/2026", "mdy"), "2026-12-15");
  // Never an impossible date.
  assert.equal(h.call("expenseDayKey", "31/31/2026", "dmy"), null);
  assert.equal(h.call("expenseDayKey", "2026-15-12"), null);
});
