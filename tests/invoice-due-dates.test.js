// Invoice due dates, overdue marks and payment details (schema v9).
// Background: CLAUDE.md 4E "Due dates and payment details".
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const invoice = (o) => ({ id: 1, syncId: "s1", projectId: "pA", invoiceNumber: 1, dateIssued: "2026-12-01",
  total: 100, paid: false, exported: true, lineItems: [], createdAt: "2026-12-01T10:00:00Z", updatedAt: 1,
  dueDate: null, paymentDetails: null, ...o });

function setup(invoices) {
  const h = loadCore();
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 5 }, { id: "pB", syncId: "proj-B", name: "B", hourlyRate: 5 }]);
  h.set("activeProjectId", "pA");
  h.set("invoices", invoices);
  return h;
}

test("v8 -> v9: existing invoices get no due date, so none becomes overdue", () => {
  const { dueDate, paymentDetails, ...old } = invoice({});
  const h = loadCore({ localStorage: { wt_state: JSON.stringify({ schemaVersion: 8,
    projects: [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 5, updatedAt: 1 }], activeProjectId: "pA",
    logs: [], expenses: [], invoices: [old] }) } });
  h.call("loadStoredData");
  const [inv] = h.get("invoices");
  assert.equal(inv.dueDate, null);
  assert.equal(inv.paymentDetails, null);
  assert.equal(inv.total, 100);
  assert.equal(h.call("isInvoiceOverdue", inv, new Date("2027-06-01T12:00:00")), false);
  assert.equal(JSON.parse(h.localStorage.getItem("wt_state")).schemaVersion, 9);
});

test("a new invoice is due in 14 days, or on the project's last payment term", () => {
  const due = (invoices, project = "pA") => setup(invoices).call("defaultDueDate", project, "2026-12-24");
  assert.equal(due([]), "2027-01-07");
  assert.equal(due([invoice({})]), "2027-01-07", "an invoice from before due dates says nothing");
  const thirty = invoice({ dueDate: "2026-12-31" });
  assert.equal(due([thirty]), "2027-01-23");
  assert.equal(due([thirty], "pB"), "2027-01-07", "another client's term isn't used");
  assert.equal(due([thirty, invoice({ id: 2, dueDate: "", createdAt: "2026-12-05T10:00:00Z" })]), "", "last one had none on purpose");
  assert.equal(due([thirty, invoice({ id: 2, exported: false, dueDate: "2026-12-02", createdAt: "2026-12-05T10:00:00Z" })]), "2027-01-23", "unsent drafts don't count");
});

test("payment details come from the last invoice that has them, whichever client", () => {
  const h = setup([
    invoice({ paymentDetails: "IBAN old" }),
    invoice({ id: 2, projectId: "pB", paymentDetails: "IBAN new", createdAt: "2026-12-05T10:00:00Z" }),
    invoice({ id: 3, createdAt: "2026-12-06T10:00:00Z" }),
  ]);
  assert.equal(h.call("defaultPaymentDetails"), "IBAN new");
  assert.equal(setup([]).call("defaultPaymentDetails"), "");
});

test("overdue starts the day after the due date and never applies to paid or unsent invoices", () => {
  const h = setup([]);
  const late = (o, day) => h.call("invoiceDaysLate", invoice({ dueDate: "2026-12-15", ...o }), new Date(`${day}T23:30:00`));
  assert.equal(late({}, "2026-12-14"), -1);
  assert.equal(late({}, "2026-12-15"), 0);
  assert.equal(late({}, "2026-12-16"), 1);
  assert.equal(late({ paid: true }, "2026-12-20"), null);
  assert.equal(late({ exported: false }, "2026-12-20"), null);
  assert.equal(late({ dueDate: "" }, "2026-12-20"), null);
});

test("both languages print the due date and payment details, and nothing when they're empty", () => {
  const h = setup([]);
  const html = (o, lang) => h.call("generateInvoiceHTML", { invoiceNumber: "1", dateIssued: "2026-12-24", businessName: "Me",
    clientDetails: "C", workItems: [], expenseItems: [], laborSubtotal: 0, expensesSubtotal: 0, discount: 0, total: 0, ...o }, lang);
  const filled = { dueDate: "2027-01-07", paymentDetails: "IBAN <DE00>" };
  assert.match(html(filled, "en"), /Due Date:<\/strong> 2027-01-07/);
  assert.match(html(filled, "en"), /IBAN &lt;DE00&gt;/);
  assert.match(html(filled, "ar"), /تاريخ الاستحقاق:<\/strong> 2027-01-07/);
  assert.match(html(filled, "ar"), /تفاصيل الدفع/);
  assert.doesNotMatch(html({ dueDate: null, paymentDetails: null }, "en"), /Due Date|Payment Details/);
});

test("both fields sync; a row from an older app version never wipes them, an emptied one does", () => {
  const h = setup([invoice({ dueDate: "2026-12-15", paymentDetails: "IBAN 1" })]);
  const row = (h2, o, at) => ({ ...h2.call("invoiceToParams", invoice(o)), updated_at: new Date(at).toISOString() });

  const sent = row(h, { dueDate: "2026-12-15", paymentDetails: "IBAN 1" }, 5000);
  const other = setup([]);
  other.call("applyInvoiceRow", sent);
  assert.equal(other.get("invoices")[0].dueDate, "2026-12-15");
  assert.equal(other.get("invoices")[0].paymentDetails, "IBAN 1");

  const fromOldApp = row(h, { paid: true }, 6000);
  delete fromOldApp.line_items.meta.dueDate;
  delete fromOldApp.line_items.meta.paymentDetails;
  other.call("applyInvoiceRow", fromOldApp);
  assert.equal(other.get("invoices")[0].paid, true);
  assert.equal(other.get("invoices")[0].dueDate, "2026-12-15");
  assert.equal(other.get("invoices")[0].paymentDetails, "IBAN 1");

  other.call("applyInvoiceRow", row(h, { dueDate: "", paymentDetails: "" }, 7000));
  assert.equal(other.get("invoices")[0].dueDate, "");
  assert.equal(other.get("invoices")[0].paymentDetails, "");
});

test("reports count the overdue part of what a client owes", () => {
  const h = setup([
    invoice({ dueDate: "2020-01-01" }),
    invoice({ id: 2, total: 40, dueDate: "2999-01-01" }),
    invoice({ id: 3, total: 7, dueDate: "2020-01-01", paid: true }),
  ]);
  const [owed] = h.call("computeOwedByProject");
  assert.equal(owed.unpaid, 140);
  assert.equal(owed.overdue, 100);
});
