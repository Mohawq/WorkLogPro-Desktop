// core/sync-queue.js — local IndexedDB queue of not-yet-pushed sync
// operations. Knows nothing about Supabase or the network; core/sync.js is
// the only file that reads from this queue and talks to the server. Native
// indexedDB API only, no library — consistent with the rest of this repo
// (Tailwind/FontAwesome load via CDN, no bundler exists here).

const SYNC_DB_NAME = "worklogpro_sync";
const SYNC_DB_VERSION = 1;
const PENDING_OPS_STORE = "pending_ops";

let _syncDbPromise = null;

function openSyncDb() {
  if (_syncDbPromise) return _syncDbPromise;
  _syncDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(SYNC_DB_NAME, SYNC_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PENDING_OPS_STORE)) {
        const store = db.createObjectStore(PENDING_OPS_STORE, {
          keyPath: "opId",
          autoIncrement: true,
        });
        // Coalescing key is table + record.syncId, not the local record
        // `id` — some record shapes (an in-progress currentShift) never
        // get a local `id` at all, while syncId is always present once
        // storage.js's stampAndSync() has touched the record.
        store.createIndex("table_syncId", ["table", "recordSyncId"], {
          unique: false,
        });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _syncDbPromise;
}

// Writes { table, record, recordSyncId, queuedAt }, replacing (rather than
// duplicating) any existing queued op for the same table + record.syncId —
// so rapid edits to one record (clock in -> start break -> end break ->
// clock out are all the same shift row) coalesce into a single push
// instead of piling up duplicate ops.
async function enqueueSyncOp(table, record) {
  // The queued copy also carries the project's server id (core/sync.js's
  // queuedRecordFor()), so it still pushes if local ids are rebuilt.
  if (typeof queuedRecordFor === "function") record = queuedRecordFor(table, record);
  const db = await openSyncDb();
  const tx = db.transaction(PENDING_OPS_STORE, "readwrite");
  const store = tx.objectStore(PENDING_OPS_STORE);
  const index = store.index("table_syncId");

  const existingKey = await new Promise((resolve, reject) => {
    const req = index.getKey([table, record.syncId]);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const entry = {
    table,
    record,
    recordSyncId: record.syncId,
    queuedAt: getMsTimestamp(),
    // New on every enqueue, so removePendingOpIfUnchanged() can tell
    // whether the entry was replaced by a newer edit after it was read.
    rev: `${getMsTimestamp()}-${Math.random().toString(36).slice(2, 10)}`,
  };
  if (existingKey !== undefined) entry.opId = existingKey;
  store.put(entry);

  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Oldest-first (insertion order — a coalesced op keeps its original
// opId/position, so this reflects when a record was FIRST queued, not when
// it was last edited).
async function getAllPendingOps() {
  const db = await openSyncDb();
  const tx = db.transaction(PENDING_OPS_STORE, "readonly");
  const store = tx.objectStore(PENDING_OPS_STORE);
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

// Just the number of queued ops, without loading them. Queued records can
// be large (expense receipts are base64 data URLs), and the status
// indicator asks for this on every edit and every resume.
async function countPendingOps() {
  const db = await openSyncDb();
  const tx = db.transaction(PENDING_OPS_STORE, "readonly");
  const store = tx.objectStore(PENDING_OPS_STORE);
  return new Promise((resolve, reject) => {
    const req = store.count();
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => reject(req.error);
  });
}

async function removePendingOp(opId) {
  const db = await openSyncDb();
  const tx = db.transaction(PENDING_OPS_STORE, "readwrite");
  tx.objectStore(PENDING_OPS_STORE).delete(opId);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Removes a pushed op, but only if the queue still holds the version that
// was pushed. A re-queue of the same record keeps the op's id (see
// enqueueSyncOp()), so an edit made while its previous version was being
// pushed lives under the same opId — removing by id alone would drop that
// newer edit and it would never sync (found by tests/two-device-sync.test.js,
// 2026-12-17: e.g. Start Break tapped while the Clock In push is in flight).
// Entries queued before `rev` existed have none; those compare equal to an
// op read without one. Resolves true if the op was removed.
async function removePendingOpIfUnchanged(op) {
  const db = await openSyncDb();
  const tx = db.transaction(PENDING_OPS_STORE, "readwrite");
  const store = tx.objectStore(PENDING_OPS_STORE);
  let removed = false;
  const req = store.get(op.opId);
  req.onsuccess = () => {
    const current = req.result;
    if (!current) return; // already gone
    if (current.rev !== op.rev) return; // replaced by a newer edit: keep it
    store.delete(op.opId);
    removed = true;
  };
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(removed);
    tx.onerror = () => reject(tx.error);
  });
}

// "Reset local sync state" escape hatch — see core/sync.js.
async function clearAllPendingOps() {
  const db = await openSyncDb();
  const tx = db.transaction(PENDING_OPS_STORE, "readwrite");
  tx.objectStore(PENDING_OPS_STORE).clear();
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
