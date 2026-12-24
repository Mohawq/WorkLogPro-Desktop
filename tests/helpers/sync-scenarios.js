// The two-device sync scenarios, run against any server that implements
// the window.backend contract (core/backend-supabase.js's header):
//   tests/two-device-sync.test.js   — the in-memory fake (fake-backend.js)
//   tests/cloudflare-backend.test.js — the real Cloudflare Worker on local
//                                     SQLite (cloudflare-server.js)
// Each device runs the real core/ — clockIn()/clockOut(), stampAndSync(),
// the push queue rules, pullChanges(), realtime handling — so these check
// the whole round trip, not single functions.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createClock, createDevice, DAY } = require("./fake-backend.js");

/**
 * @param {object} opts
 * @param {(opts: object) => Promise<object>|object} opts.createServer
 *   server factory taking { clock, firstInvoiceNumber, ... }
 * @param {boolean} [opts.realtime=true] the server has a change feed
 * @param {boolean} [opts.supabaseStates=false] it can simulate Supabase
 *   states (e.g. migration 007 not applied)
 */
function defineSyncScenarios({ createServer, realtime = true, supabaseStates = false }) {
  const realtimeOnly = realtime ? {} : { skip: "no realtime feed on this server yet" };
  const supabaseStateOnly = supabaseStates ? {} : { skip: "simulates a Supabase-only state" };

  const HOUR = 60 * 60 * 1000;

  // A server, a laptop and a phone, both signed in as the same user, both
  // knowing one project.
  async function setup(serverOpts = {}) {
    const clock = createClock();
    const server = await createServer({ clock, ...serverOpts });
    const laptop = createDevice(server);
    const phone = createDevice(server);
    const project = laptop.addProject("School", 20);
    await laptop.sync();
    await phone.sync();
    phone.useProject(project.syncId);
    return { clock, server, laptop, phone, projectSyncId: project.syncId };
  }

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

  const shiftsOnServer = (server) => server.all("shifts").filter((r) => !r.deleted_at);

  test("a project created on one device reaches the other", async () => {
    const { server, phone, projectSyncId } = await setup();
    assert.equal(server.all("projects").length, 1);
    const p = phone.get("projects");
    assert.equal(p.length, 1);
    assert.equal(p[0].syncId, projectSyncId);
    assert.equal(p[0].name, "School");
    assert.equal(p[0].hourlyRate, 20);
  });

  test("clock in on the laptop shows as running on the phone; clock out ends it there", async () => {
    const { clock, server, laptop, phone } = await setup();

    await laptop.ctx.clockIn();
    const running = laptop.get("currentShift");
    assert.ok(running && running.syncId);
    await laptop.sync();
    assert.equal(server.row("shifts", running.syncId).status, "active");

    await phone.sync();
    assert.equal(phone.get("currentShift").syncId, running.syncId);

    clock.advance(3 * HOUR);
    laptop.ctx.clockOut();
    await laptop.sync();
    const row = server.row("shifts", running.syncId);
    assert.equal(row.status, "completed");
    assert.equal(row.hourly_rate, 20);

    await phone.sync();
    assert.equal(phone.get("currentShift"), null);
    const logs = phone.get("logs");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].syncId, running.syncId);
    assert.equal(logs[0].hourlyRate, 20);
    // 3h plus the few ms the shared clock ticked in between
    assert.ok(Math.abs(logs[0].netDurationMs - 3 * HOUR) < 1000);
  });

  test("clockIn() adopts a shift already running on the server instead of starting a second one", async () => {
    const { server, laptop, phone } = await setup();
    await laptop.ctx.clockIn();
    await laptop.sync();

    // The phone hasn't pulled yet, and the user taps Clock In there too.
    await phone.ctx.clockIn();
    assert.equal(phone.get("currentShift").syncId, laptop.get("currentShift").syncId);
    await phone.sync();
    assert.equal(shiftsOnServer(server).length, 1);
    assert.equal(phone.get("syncConflicts").length, 0);
  });

  test("realtime delivers a change without a pull, and this device's own echo is a no-op", realtimeOnly, async () => {
    const { server, laptop, phone } = await setup();
    await laptop.startRealtime();
    await phone.startRealtime();

    const exp = addExpense(laptop, "Taxi", 12.5);
    await laptop.sync(); // push only matters here; phone doesn't run a cycle
    assert.ok(server.deliverRealtime() >= 2); // to both feeds

    const onPhone = phone.get("expenses");
    assert.equal(onPhone.length, 1);
    assert.equal(onPhone[0].syncId, exp.syncId);
    assert.equal(onPhone[0].amount, 12.5);
    // The laptop got its own row back; nothing changed or duplicated.
    assert.equal(laptop.get("expenses").length, 1);
  });

  test("a realtime child row for a project not seen yet asks for a pull instead of orphaning", realtimeOnly, async () => {
    const clock = createClock();
    const server = await createServer({ clock });
    const laptop = createDevice(server);
    const phone = createDevice(server);
    await phone.startRealtime();

    laptop.addProject("New client", 30);
    addExpense(laptop, "Paper", 4);
    await laptop.sync();
    // The project's event is lost; only the expense's arrives.
    server.feeds.forEach((f) => {
      f.pending = f.pending.filter((e) => e.table !== "projects");
    });
    const before = phone.syncRequests();
    server.deliverRealtime();

    assert.equal(phone.get("expenses").length, 0, "not applied as an orphan");
    assert.ok(phone.syncRequests() > before, "a catch-up cycle was requested");
    await phone.sync();
    assert.equal(phone.get("projects").length, 1);
    const e = phone.get("expenses");
    assert.equal(e.length, 1);
    assert.equal(e[0].projectId, phone.get("projects")[0].id);
  });

  test("offline edits of the same expense on both devices: the later edit wins everywhere", async () => {
    const { server, laptop, phone } = await setup();
    const exp = addExpense(laptop, "Lunch", 10);
    await laptop.sync();
    await phone.sync();

    laptop.setOnline(false);
    phone.setOnline(false);
    const onLaptop = laptop.ref("expenses")[0];
    onLaptop.amount = 11;
    laptop.ctx.stampAndSync("expenses", onLaptop);
    const onPhone = phone.ref("expenses")[0];
    onPhone.amount = 22; // edited after the laptop's edit
    phone.ctx.stampAndSync("expenses", onPhone);

    // The later edit reaches the server FIRST; the older one must not win
    // just because it arrives last.
    phone.setOnline(true);
    await phone.sync();
    laptop.setOnline(true);
    await laptop.sync();

    assert.equal(server.row("expenses", exp.syncId).amount, 22);
    assert.equal(laptop.get("expenses")[0].amount, 22, "the laptop adopted the server's newer row");
    assert.equal(laptop.queue().length, 0, "the stale push wasn't left to retry forever");
    await phone.sync();
    assert.equal(phone.get("expenses")[0].amount, 22);
  });

  test("a deletion syncs, and a late echo of the old row can't bring it back", async () => {
    const { server, laptop, phone } = await setup();
    await phone.startRealtime();
    const exp = addExpense(laptop, "Parking", 3);
    await laptop.sync();
    // No change feed (Cloudflare before phase 2): a pull brings it instead.
    if (!server.deliverRealtime()) await phone.sync();
    assert.equal(phone.get("expenses").length, 1);

    // Keep a copy of the pre-deletion row as it was on the server.
    const oldRow = server.row("expenses", exp.syncId);
    phone.ctx.deleteExpense(phone.get("expenses")[0].id);
    await phone.sync();
    assert.ok(server.row("expenses", exp.syncId).deleted_at);

    await laptop.sync();
    assert.equal(laptop.get("expenses").length, 0);

    // The old (pre-delete) event shows up late on the phone.
    phone.ctx.handleRealtimeChange("expenses", oldRow);
    assert.equal(phone.get("expenses").length, 0);
  });

  test("a device whose clock runs behind still gets its late push pulled (server-side cursor)", async () => {
    const clock = createClock();
    const server = await createServer({ clock });
    const laptop = createDevice(server);
    const slowPhone = createDevice(server, { clockOffsetMs: -2 * HOUR });
    const project = laptop.addProject("School", 20);
    await laptop.sync();
    await slowPhone.sync();
    slowPhone.useProject(project.syncId);

    // The laptop pulls (its cursor moves to now). Then the slow phone adds
    // an expense: its updated_at is two hours older than that cursor.
    addExpense(laptop, "Ink", 8);
    await laptop.sync();
    const late = addExpense(slowPhone, "Bus", 2.4);
    await slowPhone.sync();
    assert.ok(
      Date.parse(server.row("expenses", late.syncId).updated_at) < laptop.get("syncCursor"),
      "the row's client time is behind the laptop's cursor",
    );

    await laptop.sync();
    assert.ok(laptop.get("expenses").some((e) => e.syncId === late.syncId));
  });

  async function doubleClockIn() {
    const ctx = await setup();
    const { laptop, phone } = ctx;
    laptop.setOnline(false);
    phone.setOnline(false);
    await laptop.ctx.clockIn();
    await phone.ctx.clockIn(); // later, so the phone's shift wins LWW
    laptop.setOnline(true);
    await laptop.sync();
    phone.setOnline(true);
    await phone.sync(); // push hits the one-active rule, then the pull
    await phone.sync(); // pushes the set-aside shift's soft-delete
    await phone.sync(); // the re-queued winner (scheduleSync() in the app)
    await laptop.sync();
    return ctx;
  }

  test("two devices clocked in while offline: never two active rows, the loser is kept, nothing stalls", async () => {
    const { server, laptop, phone } = await doubleClockIn();
    assert.ok(shiftsOnServer(server).filter((r) => r.status === "active").length <= 1);
    const setAside = phone
      .get("syncConflicts")
      .find((c) => c.table === "shifts" && c.verified && c.shift);
    assert.ok(setAside, "the losing shift is listed on the phone, with its data");
    assert.equal(phone.queue().length, 0);
    assert.equal(laptop.queue().length, 0);
  });

  // Fixed 2026-12-17 (found by this suite): the phone's push of its winning
  // shift is dropped from the queue as a "server-active" conflict, and the
  // phone then soft-deletes the blocker itself. Nothing re-queued the
  // phone's own shift, so no device saw a running shift until clock-out.
  // requeueUnblockedRunningShift() in core/sync.js now pushes it again once
  // the blocker is gone.
  test("two devices clocked in while offline: the winning shift ends up on the server", async () => {
    const { server, laptop, phone } = await doubleClockIn();
    const winner = phone.get("currentShift").syncId;
    const row = server.row("shifts", winner);
    assert.ok(row && row.status === "active" && !row.deleted_at);
    assert.equal(laptop.get("currentShift") && laptop.get("currentShift").syncId, winner);
  });

  test("online invoice numbers come from the server and never collide across devices", async () => {
    const { laptop, phone } = await setup({ firstInvoiceNumber: 100 });
    const a = await laptop.ctx.backend.nextInvoiceNumber();
    const b = await phone.ctx.backend.nextInvoiceNumber();
    const c = await laptop.ctx.backend.nextInvoiceNumber();
    assert.deepEqual([a, b, c], [100, 101, 102]);
  });

  function addInvoice(device, number, { exported }) {
    const inv = {
      id: device.now(),
      projectId: device.get("activeProjectId"),
      invoiceNumber: number,
      numberSource: "local",
      exported,
      lineItems: [],
      total: 50,
      discount: 0,
      language: "en",
    };
    device.ctx.stampAndSync("invoices", inv);
    device.ref("invoices").push(inv);
    device.ctx.persistState();
    return inv;
  }

  test("an unexported offline invoice is renumbered by the server before it can collide", async () => {
    const { server, laptop, phone } = await setup({ firstInvoiceNumber: 7 });
    laptop.setOnline(false);
    phone.setOnline(false);
    const a = addInvoice(laptop, 5, { exported: false });
    const b = addInvoice(phone, 5, { exported: false });
    laptop.setOnline(true);
    phone.setOnline(true);
    await laptop.sync();
    await phone.sync();

    const numbers = [a, b].map((i) => server.row("invoices", i.syncId).invoice_number).sort();
    assert.deepEqual(numbers, [7, 8]);
    assert.equal(laptop.get("invoices")[0].numberSource, "server");
    assert.equal(phone.get("syncConflicts").length, 0);
  });

  test("two EXPORTED invoices with the same number: a conflict, never renumbered", async () => {
    const { server, laptop, phone } = await setup();
    laptop.setOnline(false);
    phone.setOnline(false);
    const a = addInvoice(laptop, 5, { exported: true });
    const b = addInvoice(phone, 5, { exported: true });
    laptop.setOnline(true);
    phone.setOnline(true);
    await laptop.sync();
    await phone.sync();

    assert.equal(server.row("invoices", a.syncId).invoice_number, 5);
    assert.equal(server.row("invoices", b.syncId), null, "the second one wasn't stored");
    assert.equal(phone.get("invoices").find((i) => i.syncId === b.syncId).invoiceNumber, 5);
    const conflict = phone.get("syncConflicts").find((c) => c.table === "invoices");
    assert.ok(conflict);
    assert.equal(phone.queue().length, 0);

    // "Keep both numbers" lets it through (migration 007's flag).
    assert.equal(phone.ctx.keepBothInvoiceNumbers(conflict.id), true);
    await phone.sync();
    assert.equal(server.row("invoices", b.syncId).invoice_number, 5);
    assert.equal(server.row("invoices", b.syncId).allow_duplicate_number, true);
  });

  test("before migration 007, a kept-both invoice waits in the queue without blocking others", supabaseStateOnly, async () => {
    const { server, laptop, phone } = await setup({ allowDuplicateNumberSupported: false });
    laptop.setOnline(false);
    phone.setOnline(false);
    addInvoice(laptop, 5, { exported: true });
    const b = addInvoice(phone, 5, { exported: true });
    laptop.setOnline(true);
    phone.setOnline(true);
    await laptop.sync();
    await phone.sync();
    phone.ctx.keepBothInvoiceNumbers(phone.get("syncConflicts")[0].id);

    const exp = addExpense(phone, "Stamps", 1);
    await phone.sync();
    assert.ok(server.row("expenses", exp.syncId), "the op behind it still pushed");
    assert.equal(server.row("invoices", b.syncId), null);
    assert.deepEqual(phone.queue().map((o) => o.table), ["invoices"]);
  });

  test("the purge empties week-old deletions, and removes them after half a year", async () => {
    const { clock, server, laptop } = await setup();
    const exp = addExpense(laptop, "Old", 1);
    await laptop.sync();
    laptop.ctx.deleteExpense(laptop.get("expenses")[0].id);
    await laptop.sync();
    assert.ok(server.row("expenses", exp.syncId).deleted_at);

    clock.advance(7 * DAY - HOUR);
    assert.equal(await server.purge(), 0, "not yet 7 days");
    clock.advance(2 * HOUR);
    assert.equal(await server.purge(), 1);
    const row = server.row("expenses", exp.syncId);
    assert.ok(row.deleted_at, "the deletion is still known");
    assert.equal(row.description ?? null, null, "its content is gone");
    assert.equal(row.amount ?? null, null);
    assert.equal(await server.purge(), 0, "done once");
    assert.equal(laptop.get("pendingDeletions").filter((d) => d.table === "expenses").length, 1);
    clock.advance(174 * DAY);
    assert.equal(await server.purge(), 1);
    assert.equal(server.row("expenses", exp.syncId), null);
  });

  // The server used to forget a deletion after 7 days. A device that was
  // off for longer then found its copy missing on the server at the next
  // start, uploaded it again, and the deleted record came back everywhere.
  test("a device that was off for a month doesn't bring a deleted record back", async () => {
    const { clock, server, laptop, phone } = await setup();
    const exp = addExpense(laptop, "Deleted", 1);
    await laptop.sync();
    await phone.sync();
    assert.equal(phone.get("expenses").length, 1);

    laptop.ctx.deleteExpense(laptop.get("expenses")[0].id);
    await laptop.sync();
    clock.advance(30 * DAY);
    await server.purge();

    await phone.ctx.reconcileLocalWithServer();
    await phone.sync();
    await laptop.sync();
    assert.equal(phone.get("expenses").length, 0);
    assert.equal(laptop.get("expenses").length, 0);
    assert.ok(server.row("expenses", exp.syncId).deleted_at);
  });

  test("one record the server refuses doesn't hold up the ones behind it", async () => {
    const { server, laptop } = await setup();
    const bad = addExpense(laptop, "Refused", 1);
    const good = addExpense(laptop, "Fine", 2);
    const BackendError = laptop.ctx.__get("BackendError");
    const real = laptop.ctx.backend.upsert;
    laptop.ctx.backend.upsert = (table, row) =>
      row.id === bad.syncId ? Promise.reject(new BackendError("other", "refused")) : real(table, row);
    await laptop.sync();
    laptop.ctx.backend.upsert = real;
    assert.ok(server.row("expenses", good.syncId), "the good one got through");
    assert.deepEqual(laptop.queue().map((o) => o.recordSyncId), [bad.syncId], "the refused one waits");
    await laptop.sync();
    assert.ok(server.row("expenses", bad.syncId));
  });

  test("the project on screen is deleted on another device: this one leaves it", async () => {
    const { laptop, phone } = await setup();
    const id = phone.get("activeProjectId");
    assert.ok(id);
    laptop.ctx.deleteProject(laptop.get("activeProjectId"));
    await laptop.sync();
    await phone.sync();
    assert.equal(phone.get("projects").some((p) => p.id === id), false);
    assert.notEqual(phone.get("activeProjectId"), id);
  });

  test("an edit from another device keeps which sessions a merged day contains", async () => {
    const { laptop, phone } = await setup();
    const projectId = laptop.get("activeProjectId");
    const day = (h) => new Date(Date.UTC(2026, 11, 9, h)).toISOString();
    [[8, 9], [10, 12]].forEach(([from, to], i) => {
      const log = {
        id: i + 1,
        projectId,
        startTimeISO: day(from),
        endTimeISO: day(to),
        breakMs: 0,
        netDurationMs: (to - from) * HOUR,
        hourlyRate: 20,
        notes: "",
      };
      laptop.ctx.stampAndSync("logs", log);
      laptop.ref("logs").push(log);
    });
    laptop.ctx.consolidateDailyLogs();
    const before = laptop.get("logs")[0];
    assert.equal(before.sessionCount, 2);
    await laptop.sync();
    await phone.sync();
    const edited = phone.ref("logs")[0];
    edited.notes = "edited";
    phone.ctx.stampAndSync("logs", edited);
    await phone.sync();
    await laptop.sync();
    const after = laptop.get("logs")[0];
    assert.equal(after.notes, "edited");
    assert.equal(after.sessionCount, 2);
    assert.deepEqual(after.mergedSyncIds, before.mergedSyncIds);
  });

  // Fixed 2026-12-17 (found by this suite). The queue keeps one op per
  // record: a re-queue reuses the op's id (core/sync-queue.js). An edit made
  // while the previous version was being pushed used to be removed with it
  // and never synced. pushPendingOps() now uses removePendingOpIfUnchanged().
  // Realistic case: Start Break tapped while the Clock In push is in flight.
  test("an edit made while that record's push is in flight is not lost", async () => {
    const { server, laptop } = await setup();
    const exp = addExpense(laptop, "Fuel", 30);
    const realUpsert = laptop.ctx.backend.upsert;
    laptop.ctx.backend.upsert = async (table, row) => {
      const res = await realUpsert(table, row);
      if (table === "expenses" && row.amount === 30) {
        const live = laptop.ref("expenses")[0];
        live.amount = 35; // edited during the push
        laptop.ctx.stampAndSync("expenses", live);
      }
      return res;
    };
    await laptop.sync();
    laptop.ctx.backend.upsert = realUpsert;
    await laptop.sync();
    assert.equal(server.row("expenses", exp.syncId).amount, 35);
  });

  // Incident 2026-11-22/23: invoice #15 was made offline with a local number
  // and exported, then pushed. The server counter isn't advanced by local
  // numbers, so the next day get_next_invoice_number() handed out 15 again.
  // Two different invoices sent to the customer as #15.
  async function setupWithOfflineInvoice15() {
    const env = await setup({ firstInvoiceNumber: 15 });
    env.laptop.setOnline(false);
    addInvoice(env.laptop, 15, { exported: true });
    env.laptop.setOnline(true);
    await env.laptop.sync();
    await env.phone.sync();
    return env;
  }

  test("invoice #15 incident: a server number already used by a local-numbered invoice is skipped", async () => {
    const { laptop, phone } = await setupWithOfflineInvoice15();
    assert.equal(await phone.ctx.claimServerInvoiceNumber(), 16);
    assert.equal(await laptop.ctx.claimServerInvoiceNumber(), 17);
  });

  test("invoice #15 incident: an offline draft is renumbered past numbers already in use, no conflict", async () => {
    const { server, phone } = await setupWithOfflineInvoice15();
    phone.setOnline(false);
    const draft = addInvoice(phone, 15, { exported: false });
    phone.setOnline(true);
    await phone.sync();
    assert.equal(server.row("invoices", draft.syncId).invoice_number, 16);
    assert.equal(phone.get("syncConflicts").length, 0);
  });

  test("the offline fallback number never goes below an invoice this device already has", async () => {
    const { phone } = await setupWithOfflineInvoice15();
    // Pulled invoices don't move the local counter (a restored desktop had it at 1).
    assert.ok(phone.get("nextInvoiceNumber") <= 15);
    assert.equal(phone.ctx.getNextLocalInvoiceNumber(), 16);
  });

  // Renumbering a synced invoice (the fix for the second #15). The server
  // never updates invoice_number after the first insert, so the old row is
  // soft-deleted and the invoice saved again under a new syncId.
  test("renumbering an exported, paid invoice reaches the server and the other device", async () => {
    const { server, laptop, phone } = await setup();
    const old = addInvoice(laptop, 15, { exported: true });
    old.paid = true;
    old.paidAt = "2026-11-25T10:00:00.000Z";
    old.allowDuplicateNumber = true;
    laptop.ctx.persistState();
    await laptop.sync();
    await phone.sync();

    laptop.ctx.reopenInvoice(old.id);
    const draft = laptop.ctx.__get("invoiceDraft");
    draft.invoiceNumber = "17";
    laptop.ctx.saveInvoiceRecord(laptop.ctx.buildInvoiceSnapshot(draft), { exported: true });
    await laptop.sync();
    await phone.sync();

    assert.ok(server.row("invoices", old.syncId).deleted_at, "old row soft-deleted");
    const live = server.all("invoices").filter((r) => !r.deleted_at);
    assert.deepEqual(live.map((r) => r.invoice_number), [17]);
    for (const device of [laptop, phone]) {
      const invs = device.get("invoices");
      assert.equal(invs.length, 1);
      assert.equal(String(invs[0].invoiceNumber), "17");
      assert.equal(invs[0].paid, true);
      assert.equal(invs[0].allowDuplicateNumber, false);
    }
    assert.equal(laptop.get("invoices")[0].numberSource, "manual");
  });

  // 2026-12-17: a test invoice took #17 and was deleted. The live unique
  // index still counts deleted rows, so renumbering the Starlink invoice to
  // 17 was reported as a sync conflict. A number held only by deleted
  // invoices is resolved automatically; a live duplicate still isn't.
  async function setupDeletedInvoice17() {
    const env = await setup({ uniqueNumberIncludesDeleted: true });
    const test17 = addInvoice(env.laptop, 17, { exported: true });
    await env.laptop.sync();
    env.laptop.ctx.deleteInvoice(test17.id);
    await env.laptop.sync();
    await env.phone.sync();
    assert.ok(env.server.row("invoices", test17.syncId).deleted_at);
    return env;
  }

  test("a number held only by a deleted invoice: pushed with the flag, no conflict", async () => {
    const { server, phone } = await setupDeletedInvoice17();
    const starlink = addInvoice(phone, 17, { exported: true });
    await phone.sync(); // 23505 -> lookup -> flagged and re-queued
    await phone.sync();
    const row = server.row("invoices", starlink.syncId);
    assert.ok(row && !row.deleted_at);
    assert.equal(row.invoice_number, 17);
    assert.equal(phone.get("syncConflicts").length, 0);
    assert.equal(phone.queue().length, 0);
  });

  test("a conflict recorded before this fix is cleared on the next sync", async () => {
    const { server, phone } = await setupDeletedInvoice17();
    const starlink = addInvoice(phone, 17, { exported: true });
    // As if its push had already failed under the old code: conflict
    // recorded, op dropped from the queue.
    await phone.ctx.clearAllPendingOps();
    phone.set("syncConflicts", [{ table: "invoices", id: starlink.id, detectedAt: 1 }]);
    await phone.sync();
    await phone.sync();
    assert.equal(phone.get("syncConflicts").length, 0);
    assert.equal(server.row("invoices", starlink.syncId).invoice_number, 17);
  });

  test("a number held by a LIVE invoice is still a conflict for the user", async () => {
    const { server, laptop, phone } = await setup({ uniqueNumberIncludesDeleted: true });
    laptop.setOnline(false);
    phone.setOnline(false);
    addInvoice(laptop, 17, { exported: true });
    const b = addInvoice(phone, 17, { exported: true });
    laptop.setOnline(true);
    phone.setOnline(true);
    await laptop.sync();
    await phone.sync();
    await phone.sync();
    assert.equal(server.row("invoices", b.syncId), null);
    assert.equal(phone.get("syncConflicts").length, 1);
  });

  // Endless-sync report, 2026-12-17. If the server keeps refusing the number
  // even with the keep-both flag, the deleted-number fix used to flag,
  // re-stamp and re-queue the same invoice every cycle, so sync never
  // settled. Now a flagged invoice that's still refused becomes a normal
  // conflict and the queue empties.
  test("a flagged invoice the server still refuses doesn't make sync loop forever", async () => {
    const { phone } = await setupDeletedInvoice17();
    const realUpsert = phone.ctx.backend.upsert;
    const BackendError = phone.ctx.__get("BackendError");
    phone.ctx.backend.upsert = async (table, row) => {
      if (table === "invoices" && row.invoice_number === 17 && !row.deleted_at) {
        throw new BackendError("duplicate-invoice-number", "still taken");
      }
      return realUpsert(table, row);
    };
    addInvoice(phone, 17, { exported: true });
    let requested = true;
    let cycles = 0;
    phone.ctx.scheduleSync = () => {
      requested = true;
    };
    while (requested && cycles < 10) {
      requested = false;
      cycles++;
      await phone.sync();
    }
    assert.ok(cycles < 10, `sync kept asking for another cycle (${cycles})`);
    assert.equal(phone.queue().length, 0);
    assert.equal(phone.get("syncConflicts").filter((c) => c.table === "invoices").length, 1);
  });

  // 2026-12-18, desktop: localStorage was empty at launch, so wt_state was
  // rebuilt from the server and every project got a new local id. The push
  // queue (IndexedDB) survived with ops naming the old local id, and they
  // were deferred forever ("2 changes waiting to sync").
  test("queued edits still push after local project ids are rebuilt (2026-12-18 incident)", async () => {
    const { server, laptop, projectSyncId } = await setup();
    const exp = addExpense(laptop, "Lunch", 10);
    await laptop.sync();

    laptop.setOnline(false);
    const queued = laptop.ref("expenses")[0];
    queued.amount = 15;
    laptop.ctx.stampAndSync("expenses", queued);
    assert.equal(laptop.queue()[0].record.projectSyncId, projectSyncId, "the queued copy names the server project");
    assert.equal(laptop.ref("expenses")[0].projectSyncId, undefined, "wt_state's record is unchanged");

    // The rebuild: same project (same syncId), a new local id, and the
    // local records re-tagged with it. The queue is untouched.
    const project = laptop.ref("projects")[0];
    const newId = laptop.ctx.generateId() + "-rebuilt";
    project.id = newId;
    laptop.ref("expenses").forEach((e) => (e.projectId = newId));
    laptop.set("activeProjectId", newId);

    laptop.setOnline(true);
    await laptop.sync();
    assert.equal(laptop.queue().length, 0, "nothing left deferred");
    const row = server.row("expenses", exp.syncId);
    assert.equal(row.amount, 15);
    assert.equal(row.project_id, projectSyncId);
  });
}

module.exports = { defineSyncScenarios };
