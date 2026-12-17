// The invoice number check behind the preview's inline error and the
// Export block (core/invoicing.js's renderInvoiceNumberClashHint()).
// Background: the duplicate #15 incident (CLAUDE.md 4K).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

function setup() {
  const h = loadCore();
  h.set("invoices", [
    { id: 1, invoiceNumber: "15", dateIssued: "2026-11-22", exported: true },
    { id: 2, invoiceNumber: "15", dateIssued: "2026-11-23", exported: true, allowDuplicateNumber: true },
    { id: 3, invoiceNumber: "16", dateIssued: "2026-12-16", exported: false },
  ]);
  const check = (savedInvoiceId, invoiceNumber) => {
    h.set("invoiceDraft", { savedInvoiceId, invoiceNumber });
    return h.ctx.renderInvoiceNumberClashHint();
  };
  return { h, check };
}

test("a number used by another invoice (an unsent draft too) is an error", () => {
  const { check } = setup();
  assert.match(check(2, "16"), /#16 is already used .*unsent draft/);
  assert.match(check(null, "15"), /#15 is already used/);
});

test("a free number, or the number the invoice already has, is fine", () => {
  const { check } = setup();
  assert.equal(check(2, "17"), null);
  // Both #15s can still be re-exported as they are.
  assert.equal(check(1, "15"), null);
  assert.equal(check(2, "15"), null);
});

test("an empty number is an error", () => {
  const { check } = setup();
  assert.equal(check(2, "  "), "Enter an invoice number.");
});
