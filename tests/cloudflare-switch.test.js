// Switching the app from Supabase to the Cloudflare Worker (phase 5).
// There is no server-to-server data copy: each device keeps everything in
// wt_state, so on its first sign-in to the new (empty) server,
// reconcileLocalWithServer() queues every record the server lacks and the
// next cycle pushes it. These tests check that this really carries a whole
// account over: data built on the old server (the in-memory fake standing
// in for Supabase), then each device's wt_state loaded against the real
// Worker on local SQLite.
// Needs Node 22.5+ (node:sqlite); skipped on older Node.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createClock, createFakeServer, createDevice } = require("./helpers/fake-backend.js");
const { createCloudflareServer, sqliteAvailable } = require("./helpers/cloudflare-server.js");

if (!sqliteAvailable) {
  test("Cloudflare switch tests", { skip: "needs Node 22.5+ (node:sqlite)" }, () => {});
  return;
}

const HOUR = 60 * 60 * 1000;

function addExpense(device, title, amount) {
  const exp = {
    id: device.now(),
    projectId: device.get("activeProjectId"),
    date: "12/10/2026",
    title,
    amount,
    category: "Travel",
    receiptId: null,
  };
  device.ctx.stampAndSync("expenses", exp);
  device.ref("expenses").unshift(exp);
  device.ctx.persistState();
  return exp;
}

function addInvoice(device, number, extra = {}) {
  const inv = {
    id: device.now(),
    projectId: device.get("activeProjectId"),
    invoiceNumber: number,
    numberSource: "server",
    exported: true,
    paid: false,
    paidAt: null,
    lineItems: [],
    total: 50,
    discount: 0,
    language: "en",
    ...extra,
  };
  device.ctx.stampAndSync("invoices", inv);
  device.ref("invoices").push(inv);
  device.ctx.persistState();
  return inv;
}

// A laptop and a phone with a real history on the old server.
async function oldWorld() {
  const clock = createClock();
  const old = createFakeServer({ clock, firstInvoiceNumber: 15 });
  const laptop = createDevice(old);
  const phone = createDevice(old);

  const school = laptop.addProject("School", 20);
  const other = laptop.addProject("Starlink", 35);
  laptop.useProject(school.syncId);

  await laptop.ctx.clockIn();
  clock.advance(3 * HOUR);
  laptop.ctx.clockOut();
  addExpense(laptop, "Taxi", 12.5);
  const gone = addExpense(laptop, "Wrong entry", 99);
  addInvoice(laptop, 15, { paid: true, paidAt: "2026-11-30T10:00:00.000Z" });
  laptop.useProject(other.syncId);
  addInvoice(laptop, 17);
  laptop.set("businessName", "Mohammad Al Masri");
  laptop.ctx.stampAndSyncSettings();
  await laptop.sync();
  laptop.ctx.deleteExpense(gone.id);
  await laptop.sync();

  await phone.sync();
  phone.useProject(school.syncId);
  await phone.ctx.clockIn(); // still running when the app switches
  await phone.sync();
  await laptop.sync();

  assert.equal(laptop.queue().length, 0);
  assert.equal(phone.queue().length, 0);
  return { clock, old, laptop, phone, school, other };
}

// The same device after the update: its wt_state, the new backend, and a
// fresh sign-in (the device harness signs it in on the new server).
function switchDevice(cf, before) {
  const after = createDevice(cf);
  after.localStorage.setItem("wt_state", before.localStorage.getItem("wt_state"));
  after.ctx.loadStoredData();
  return after;
}

async function firstSignIn(device) {
  await device.ctx.reconcileLocalWithServer();
  await device.sync();
}

const live = (rows) => rows.filter((r) => !r.deleted_at);

test("first sign-in to the new server carries the whole account over, from both devices", async () => {
  const { clock, laptop, phone, school } = await oldWorld();
  const cf = await createCloudflareServer({ clock });

  const laptop2 = switchDevice(cf, laptop);
  const phone2 = switchDevice(cf, phone);
  assert.equal(laptop2.get("projects").length, 2, "wt_state survived the update");

  await firstSignIn(laptop2);
  await firstSignIn(phone2);
  await laptop2.sync();

  // Every live record is on the new server exactly once, with its own id.
  assert.deepEqual(
    cf.all("projects").map((r) => r.name).sort(),
    ["School", "Starlink"],
  );
  const shifts = live(cf.all("shifts"));
  assert.equal(shifts.filter((r) => r.status === "completed").length, 1);
  assert.equal(shifts.filter((r) => r.status === "active").length, 1);
  assert.equal(shifts.find((r) => r.status === "completed").hourly_rate, 20);
  assert.deepEqual(live(cf.all("expenses")).map((r) => r.description || r.title), ["Taxi"]);
  const invoices = live(cf.all("invoices"));
  assert.deepEqual(invoices.map((r) => r.invoice_number).sort((a, b) => a - b), [15, 17]);
  for (const local of laptop.get("invoices")) {
    assert.ok(cf.row("invoices", local.syncId), `invoice ${local.invoiceNumber} kept its id`);
  }

  // The running shift from the phone is still running on both devices.
  const running = phone.get("currentShift");
  assert.equal(phone2.get("currentShift").syncId, running.syncId);
  assert.equal(laptop2.get("currentShift").syncId, running.syncId);
  assert.equal(cf.row("shifts", running.syncId).status, "active");

  // Nothing was duplicated or lost locally either.
  for (const d of [laptop2, phone2]) {
    assert.equal(d.get("projects").length, 2);
    assert.equal(d.get("logs").length, 1);
    assert.equal(d.get("expenses").length, 1);
    assert.equal(d.get("invoices").length, 2);
    assert.equal(d.get("syncConflicts").length, 0);
    assert.equal(d.queue().length, 0, "everything pushed");
  }

  // Business name / signature live in user_settings, not in a table.
  const settings = await laptop2.ctx.backend.getUserSettings();
  assert.equal(settings && settings.business_name, "Mohammad Al Masri");

  // The new invoice counter continues after the highest copied number.
  laptop2.useProject(school.syncId);
  assert.equal(await laptop2.ctx.backend.nextInvoiceNumber(), 18);
});

test("a deletion made on the old server stays deleted (it isn't pushed back as a live row)", async () => {
  const { clock, laptop } = await oldWorld();
  const cf = await createCloudflareServer({ clock });
  const laptop2 = switchDevice(cf, laptop);
  await firstSignIn(laptop2);
  assert.ok(!cf.all("expenses").some((r) => r.description === "Wrong entry" && !r.deleted_at));
  assert.equal(laptop2.get("expenses").length, 1);
});
