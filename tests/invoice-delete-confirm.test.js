// Invoice History's trash button deleted a sent (even paid) invoice on one
// click (found by the 2026-12-21 full app test). It now asks first, like
// deleting a time entry or an expense does.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

function setup(answer) {
  const h = loadCore();
  const asked = [];
  h.ctx.confirm = (msg) => {
    asked.push(msg);
    return answer;
  };
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 5 }]);
  h.set("activeProjectId", "pA");
  h.set("invoices", [{ id: 7, syncId: "inv-7", projectId: "pA", invoiceNumber: "20",
    dateIssued: "2026-12-20", total: 229, paid: true, exported: true, updatedAt: 1 }]);
  return { h, asked };
}

test("cancel keeps the invoice", () => {
  const { h, asked } = setup(false);
  h.call("confirmDeleteInvoice", 7);
  assert.equal(h.get("invoices").length, 1);
  assert.match(asked[0], /#20/);
  assert.match(asked[0], /\$229\.00, paid/);
});

test("OK deletes it and leaves a tombstone", () => {
  const { h } = setup(true);
  h.call("confirmDeleteInvoice", 7);
  assert.equal(h.get("invoices").length, 0);
  assert.equal(h.get("pendingDeletions")[0].record.syncId, "inv-7");
});
