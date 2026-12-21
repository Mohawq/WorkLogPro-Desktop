// core/receipt-store.js — expense receipt attachments, kept in IndexedDB.
//
// Receipts used to live inside wt_state (localStorage) as base64 data URLs
// on expenses[].fileData. localStorage has a ~5MB budget and base64 adds
// ~33%, so a few photos filled it and every later save failed. Since
// schema v8 an expense carries only receiptId/fileName/fileType, and the
// raw Blob lives here, keyed by receiptId.
//
// Deliberately a separate database from core/sync-queue.js's
// worklogpro_sync, so the sync queue's schema is never touched by this.
// Native indexedDB API only, no library, same as sync-queue.js.
//
// Platform-agnostic: IndexedDB behaves the same in the Electron renderer
// and a browser, so this does not go through window.platformAdapter.
//
// Fallback: if IndexedDB can't be opened (some private-browsing modes),
// receipts stay as fileData in localStorage exactly as before v8.
// Every reader handles both shapes (see expenseHasReceipt()).

const RECEIPT_DB_NAME = "worklogpro_files";
const RECEIPT_DB_VERSION = 1;
const RECEIPT_STORE = "receipts";

let _receiptDbPromise = null;

function openReceiptDb() {
  if (_receiptDbPromise) return _receiptDbPromise;
  _receiptDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available"));
      return;
    }
    const req = indexedDB.open(RECEIPT_DB_NAME, RECEIPT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(RECEIPT_STORE)) {
        // Entries: { id, blob, name, type, size, savedAt }
        db.createObjectStore(RECEIPT_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IndexedDB open blocked"));
  }).catch((err) => {
    // Don't cache a failure forever — a later call may succeed.
    _receiptDbPromise = null;
    throw err;
  });
  return _receiptDbPromise;
}

function _receiptTx(mode, fn) {
  return openReceiptDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(RECEIPT_STORE, mode);
        let result;
        const req = fn(tx.objectStore(RECEIPT_STORE));
        if (req) req.onsuccess = () => (result = req.result);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
      }),
  );
}

// `flags` (optional): { uploaded: true } when the server already has this
// file (core/sync.js's receipt upload/download), so it isn't sent again.
async function putReceipt(id, blob, name, type, flags) {
  await _receiptTx("readwrite", (store) =>
    store.put({
      id,
      blob,
      name: name || null,
      type: type || blob.type || null,
      size: blob.size,
      savedAt: Date.now(),
      ...(flags || {}),
    }),
  );
}

// Merges flags ({ uploaded } / { uploadRefused }) into a stored entry.
async function markReceiptFlags(id, flags) {
  const entry = await getReceipt(id);
  if (!entry) return;
  await _receiptTx("readwrite", (store) => store.put({ ...entry, ...flags }));
}

// Resolves to the stored entry ({ id, blob, name, type, size }) or null.
async function getReceipt(id) {
  if (!id) return null;
  const entry = await _receiptTx("readonly", (store) => store.get(id));
  return entry || null;
}

async function deleteReceipt(id) {
  if (!id) return;
  await _receiptTx("readwrite", (store) => store.delete(id));
}

// Writes the blob, then reads it back and checks the size before
// returning. Callers only drop their own copy (fileData) once this
// resolves, so a failed or partial write never loses a receipt.
async function putReceiptVerified(id, blob, name, type) {
  await putReceipt(id, blob, name, type);
  const back = await getReceipt(id);
  if (!back || !back.blob || back.blob.size !== blob.size) {
    throw new Error("receipt read-back check failed");
  }
}

// Fire-and-forget delete for callers that are removing an expense. A
// failure just leaves an unreferenced blob behind; it never blocks the
// delete itself.
function discardReceipt(id) {
  if (!id) return;
  deleteReceipt(id).catch((err) =>
    console.error("WorkLog Pro: failed to delete a receipt file:", err),
  );
}

function expenseHasReceipt(exp) {
  return !!(exp && (exp.receiptId || exp.fileData));
}

// "data:<type>;base64,<payload>" -> Blob. Decoded by hand instead of
// fetch(dataUrl) so it can't be affected by any network/CSP setup.
function dataUrlToBlob(dataUrl) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*?),(.*)$/s.exec(String(dataUrl || ""));
  if (!m) throw new Error("not a data URL");
  const type = m[1] || "application/octet-stream";
  const isBase64 = /;base64/i.test(m[2]);
  if (!isBase64) {
    return new Blob([decodeURIComponent(m[3])], { type });
  }
  const bin = atob(m[3]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Returns a data URL for an expense's receipt whichever shape it is in
// (used by backup export), or null if the file can't be found.
async function getReceiptDataUrl(exp) {
  if (!exp) return null;
  if (exp.fileData) return exp.fileData;
  if (!exp.receiptId) return null;
  let entry = await getReceipt(exp.receiptId);
  // Synced from another device and never opened here: fetch it now
  // (core/sync.js), so a backup holds every receipt.
  if ((!entry || !entry.blob) && typeof downloadReceipt === "function") {
    try {
      entry = await downloadReceipt(exp);
    } catch (err) {
      entry = null;
    }
  }
  return entry && entry.blob ? blobToDataUrl(entry.blob) : null;
}

// Moves every expense that still carries fileData (pre-v8 data, a restored
// backup, or an upload made while IndexedDB was unavailable) into the
// store. Per expense: write + read back, and only then swap fileData for
// receiptId and persist. Interrupted runs just continue on the next call,
// so this is safe to run on every launch and after every restore.
let _receiptMigrationRunning = null;
function migrateReceiptsToIndexedDB() {
  if (_receiptMigrationRunning) return _receiptMigrationRunning;
  // The flag is cleared by the .finally() below, never inside the async
  // body: with nothing to move the body finishes synchronously, so a
  // reset in there ran BEFORE this assignment and the flag stayed set
  // forever. Every later call (e.g. after restoring a backup) then got
  // the old "0 moved" result and restored receipts stayed in
  // localStorage, never uploaded, until the next launch (fixed 2026-12-21).
  const run = (async () => {
    let moved = 0;
    try {
      const todo = expenses.filter((e) => e && e.fileData).map((e) => e.id);
      for (const id of todo) {
        const before = expenses.find((e) => e.id === id);
        if (!before || !before.fileData) continue;
        const dataUrl = before.fileData;
        let blob;
        try {
          blob = dataUrlToBlob(dataUrl);
        } catch (err) {
          console.error("WorkLog Pro: unreadable receipt left in place:", id, err);
          continue;
        }
        const receiptId = generateUUID();
        try {
          await putReceiptVerified(receiptId, blob, before.fileName, before.fileType);
        } catch (err) {
          // IndexedDB unusable: keep everything as it is (fallback shape).
          console.error("WorkLog Pro: receipt move to IndexedDB failed, kept in localStorage:", err);
          break;
        }
        // Re-find after the await: a pull or restore may have replaced the
        // object, or the user may have deleted the expense meanwhile.
        const exp = expenses.find((e) => e.id === id);
        if (!exp || exp.fileData !== dataUrl) {
          discardReceipt(receiptId);
          continue;
        }
        const oldReceiptId = exp.receiptId;
        exp.receiptId = receiptId;
        delete exp.fileData;
        if (!exp.fileType) exp.fileType = blob.type || null;
        if (persistState()) {
          moved++;
          if (oldReceiptId && oldReceiptId !== receiptId) discardReceipt(oldReceiptId);
        } else {
          // Couldn't save the new shape — put it back so memory matches
          // what's stored, and drop the copy we just made.
          exp.fileData = dataUrl;
          exp.receiptId = oldReceiptId || null;
          discardReceipt(receiptId);
          break;
        }
      }
    } catch (err) {
      console.error("WorkLog Pro: receipt move failed:", err);
    }
    if (moved > 0) {
      console.info(`WorkLog Pro: moved ${moved} receipt(s) to IndexedDB.`);
      // New local receipts (e.g. a restored backup): send them up too.
      if (typeof queueReceiptUploads === "function") {
        queueReceiptUploads().catch((err) =>
          console.error("WorkLog Pro: couldn't queue receipt uploads:", err),
        );
      }
    }
    return moved;
  })();
  _receiptMigrationRunning = run;
  run.finally(() => {
    if (_receiptMigrationRunning === run) _receiptMigrationRunning = null;
  });
  return run;
}

// Asks the browser not to evict this origin's storage under pressure.
// Best-effort; some browsers ignore or deny it, which changes nothing.
function requestPersistentStorage() {
  try {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      navigator.storage.persist().catch(() => {});
    }
  } catch (e) {}
}
