// Receipt files syncing through R2 (2026-12-18): the real Worker
// (cloudflare/src/receipts.js) on local SQLite + an R2 stand-in, with two
// devices running the real core/sync.js and core/backend-cloudflare.js.
// IndexedDB isn't available in Node, so each device's receipt store
// (core/receipt-store.js's getReceipt/putReceipt/markReceiptFlags/
// discardReceipt) is replaced by an in-memory Map.
// Needs Node 22.5+ (node:sqlite); skipped on older Node.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createClock, createDevice, DAY } = require("./helpers/fake-backend.js");
const { createCloudflareServer, sqliteAvailable, API } = require("./helpers/cloudflare-server.js");

if (!sqliteAvailable) {
  test("receipt sync tests", { skip: "needs Node 22.5+ (node:sqlite)" }, () => {});
  return;
}

function withReceiptStore(device) {
  const store = new Map();
  const { ctx } = device;
  ctx.getReceipt = async (id) => (id && store.has(id) ? { ...store.get(id) } : null);
  ctx.putReceipt = async (id, blob, name, type, flags) => {
    store.set(id, { id, blob, name: name || null, type: type || blob.type || null, size: blob.size, ...(flags || {}) });
  };
  ctx.markReceiptFlags = async (id, flags) => {
    if (store.has(id)) store.set(id, { ...store.get(id), ...flags });
  };
  ctx.discardReceipt = (id) => store.delete(id);
  device.receipts = store;
  return device;
}

async function setup() {
  const server = await createCloudflareServer({ clock: createClock() });
  const laptop = withReceiptStore(createDevice(server));
  const phone = withReceiptStore(createDevice(server));
  laptop.addProject("School", 20);
  await laptop.sync();
  await phone.sync();
  phone.useProject(laptop.ref("projects")[0].syncId);
  return { server, laptop, phone };
}

const PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);

// An expense with a receipt, the way saveExpense() makes one: the file is
// stored locally first, then the expense is stamped with its receiptId.
async function addExpenseWithReceipt(device, title, bytes = PHOTO) {
  const receiptId = device.ctx.generateUUID();
  await device.ctx.putReceipt(receiptId, new Blob([bytes], { type: "image/png" }), "r.png", "image/png");
  const exp = {
    id: device.now(),
    projectId: device.get("activeProjectId"),
    date: "12/10/2026",
    title,
    amount: 12,
    category: "Travel",
    fileName: "r.png",
    fileType: "image/png",
    receiptId,
  };
  device.ctx.stampAndSync("expenses", exp);
  device.ref("expenses").unshift(exp);
  device.ctx.persistState();
  return exp;
}

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const userKey = (server, receiptId) => `${server.userFor("u1")}/${receiptId}`;

test("a receipt added on one device opens on the other", async () => {
  const { server, laptop, phone } = await setup();
  const exp = await addExpenseWithReceipt(laptop, "Taxi");
  await laptop.sync();

  assert.ok(server.r2.objects.has(userKey(server, exp.receiptId)), "file uploaded to R2");
  const row = server.row("expenses", exp.syncId);
  assert.equal(row.receipt_id, exp.receiptId);
  assert.equal(row.file_name, "r.png");
  assert.equal(row.file_type, "image/png");
  assert.equal(laptop.receipts.get(exp.receiptId).uploaded, true);

  await phone.sync();
  const onPhone = phone.get("expenses")[0];
  assert.equal(onPhone.receiptId, exp.receiptId);
  assert.equal(onPhone.fileName, "r.png");
  assert.equal(phone.receipts.size, 0, "not downloaded until opened");

  const entry = await phone.ctx.downloadReceipt(onPhone);
  assert.deepEqual(await bytesOf(entry.blob), PHOTO);
  assert.equal(phone.receipts.get(exp.receiptId).uploaded, true, "kept locally, never re-uploaded");
});

test("the file is uploaded before the row that names it; offline it waits in the queue", async () => {
  const { server, laptop } = await setup();
  laptop.setOnline(false);
  const exp = await addExpenseWithReceipt(laptop, "Hotel");
  await laptop.sync();
  assert.equal(server.row("expenses", exp.syncId), null);
  assert.equal(server.r2.objects.size, 0);

  laptop.setOnline(true);
  await laptop.sync();
  assert.ok(server.r2.objects.has(userKey(server, exp.receiptId)));
  assert.equal(server.row("expenses", exp.syncId).receipt_id, exp.receiptId);
  assert.equal(laptop.queue().length, 0);
});

test("receipts from before receipt sync are queued once and uploaded", async () => {
  const { server, laptop, phone } = await setup();
  // An expense that synced before this feature: its row has no receipt.
  const exp = await addExpenseWithReceipt(laptop, "Old taxi");
  const realPut = laptop.ctx.backend.putReceipt;
  laptop.ctx.backend.putReceipt = undefined; // an app version without receipt sync
  await laptop.sync();
  assert.equal(server.row("expenses", exp.syncId).receipt_id, null);
  laptop.ctx.backend.putReceipt = realPut;

  assert.equal(await laptop.ctx.queueReceiptUploads(), 1);
  await laptop.sync();
  assert.equal(server.row("expenses", exp.syncId).receipt_id, exp.receiptId);
  assert.ok(server.r2.objects.has(userKey(server, exp.receiptId)));
  assert.equal(await laptop.ctx.queueReceiptUploads(), 0, "already uploaded: not queued again");

  await phone.sync();
  assert.equal(phone.get("expenses")[0].receiptId, exp.receiptId);
});

test("a push without the receipt (older app, or a device that lacks it) never unlinks it", async () => {
  const { server, laptop, phone } = await setup();
  const exp = await addExpenseWithReceipt(laptop, "Taxi");
  await laptop.sync();
  await phone.sync();

  // The phone edits the expense as an older version would: no receipt.
  const onPhone = phone.ref("expenses")[0];
  onPhone.title = "Taxi to school";
  onPhone.receiptId = null;
  phone.ctx.stampAndSync("expenses", onPhone);
  await phone.sync();

  const row = server.row("expenses", exp.syncId);
  assert.equal(row.description, "Taxi to school");
  assert.equal(row.receipt_id, exp.receiptId, "server kept the receipt");

  await laptop.sync();
  const onLaptop = laptop.get("expenses")[0];
  assert.equal(onLaptop.title, "Taxi to school");
  assert.equal(onLaptop.receiptId, exp.receiptId);
  assert.ok(laptop.receipts.has(exp.receiptId), "local file kept");
});

test("the same backup restored on two devices: one receipt id wins, the other copy is dropped", async () => {
  const { server, laptop, phone } = await setup();
  const exp = await addExpenseWithReceipt(laptop, "Taxi");
  const realPut = laptop.ctx.backend.putReceipt;
  laptop.ctx.backend.putReceipt = undefined;
  await laptop.sync(); // row without a receipt
  laptop.ctx.backend.putReceipt = realPut;
  await phone.sync();
  // The phone got the same picture from a backup, under its own id.
  const onPhone = phone.ref("expenses")[0];
  const phoneReceipt = phone.ctx.generateUUID();
  await phone.ctx.putReceipt(phoneReceipt, new Blob([PHOTO], { type: "image/png" }), "r.png", "image/png");
  onPhone.receiptId = phoneReceipt;
  onPhone.fileName = "r.png";
  onPhone.fileType = "image/png";

  await laptop.ctx.queueReceiptUploads();
  await laptop.sync();
  await phone.ctx.queueReceiptUploads(); // newer: wins
  await phone.sync();
  await laptop.sync();

  assert.equal(server.row("expenses", exp.syncId).receipt_id, phoneReceipt);
  assert.equal(laptop.get("expenses")[0].receiptId, phoneReceipt);
  assert.equal(laptop.receipts.has(exp.receiptId), false, "superseded local copy dropped");
  const entry = await laptop.ctx.downloadReceipt(laptop.get("expenses")[0]);
  assert.deepEqual(await bytesOf(entry.blob), PHOTO);
});

test("deleting the expense removes its file from R2 at the weekly purge", async () => {
  const { server, laptop } = await setup();
  const exp = await addExpenseWithReceipt(laptop, "Taxi");
  await laptop.sync();
  const key = userKey(server, exp.receiptId);
  assert.ok(server.r2.objects.has(key));

  const live = laptop.ref("expenses")[0];
  live.deletedAt = laptop.now();
  laptop.ctx.stampAndSync("expenses", live);
  await laptop.sync();
  await server.purge(server.clock.peek() + 3 * DAY);
  assert.ok(server.r2.objects.has(key), "kept during the 7-day window");
  await server.purge(server.clock.peek() + 8 * DAY);
  assert.equal(server.r2.objects.has(key), false);
  assert.equal(server.row("expenses", exp.syncId).receipt_id, null);
});

// --- The Worker's receipt routes directly ------------------------------

async function call(server, method, path, { token, body, type } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (type) headers["Content-Type"] = type;
  return server.worker.handleFetch(new Request(API + path, { method, headers, body }), server.env);
}

async function signUp(server, email) {
  const res = await call(server, "POST", "/v1/auth/signup", {
    body: JSON.stringify({ email, password: "correct horse" }),
    type: "application/json",
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data.session.token;
}

test("Worker: receipts need a session, are per user, and are size-capped", async () => {
  const server = await createCloudflareServer({ clock: createClock() });
  server.env.SIGNUP_ALLOWLIST = "owner@example.com,other@example.com";
  const owner = await signUp(server, "owner@example.com");
  const other = await signUp(server, "other@example.com");
  const id = require("node:crypto").randomUUID();

  assert.equal((await call(server, "PUT", `/v1/receipts/${id}`, { body: PHOTO })).status, 401);
  const put = await call(server, "PUT", `/v1/receipts/${id}`, { token: owner, body: PHOTO, type: "image/png" });
  assert.equal(put.status, 200);

  const got = await call(server, "GET", `/v1/receipts/${id}`, { token: owner });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("Content-Type"), "image/png");
  assert.equal(got.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), PHOTO);

  const otherGet = await call(server, "GET", `/v1/receipts/${id}`, { token: other });
  assert.equal(otherGet.status, 404, "another user's file is invisible");
  assert.equal((await otherGet.json()).error.kind, "not-found");

  assert.equal((await call(server, "PUT", "/v1/receipts/not-a-uuid", { token: owner, body: PHOTO })).status, 400);
  const big = new Uint8Array(20 * 1024 * 1024 + 1);
  const tooBig = await call(server, "PUT", `/v1/receipts/${id}`, { token: owner, body: big });
  assert.equal(tooBig.status, 413);
  assert.equal((await tooBig.json()).error.kind, "too-large");
});

test("Worker: an expense push with receipt_id null keeps the stored receipt", async () => {
  const server = await createCloudflareServer({ clock: createClock() });
  const token = await signUp(server, "owner@example.com");
  const uuid = () => require("node:crypto").randomUUID();
  const id = uuid();
  const receiptId = uuid();
  const push = (row) =>
    call(server, "POST", "/v1/rows/expenses", {
      token,
      body: JSON.stringify({ id, amount: 5, description: "Taxi", ...row }),
      type: "application/json",
    });
  assert.equal((await push({ receipt_id: receiptId, file_name: "r.png", file_type: "image/png", updated_at: 1000 })).status, 200);
  await push({ receipt_id: null, file_name: null, file_type: null, description: "Taxi 2", updated_at: 2000 });
  const row = server.row("expenses", id);
  assert.equal(row.description, "Taxi 2");
  assert.equal(row.receipt_id, receiptId);
  assert.equal(row.file_name, "r.png");
});
