// platform-web/state-backup.js: the web shell's window.platformAdapter
// saveStateBackup()/loadStateBackup(). Keeps the automatic copy of
// wt_state (see core/storage.js's restoreStateFromBackupIfMissing()) in
// its own IndexedDB database, separate from localStorage and from the
// sync queue and receipt databases. One record, key "wt_state".
// The Electron shell keeps the same copy in a file instead (main.js).

const STATE_BACKUP_DB = "worklogpro_state_backup";
const STATE_BACKUP_STORE = "backups";
const STATE_BACKUP_KEY = "wt_state";

function openStateBackupDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(STATE_BACKUP_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STATE_BACKUP_STORE)) {
        db.createObjectStore(STATE_BACKUP_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function webSaveStateBackup(data) {
  const db = await openStateBackupDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STATE_BACKUP_STORE, "readwrite");
      tx.objectStore(STATE_BACKUP_STORE).put({ data, savedAt: Date.now() }, STATE_BACKUP_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return true;
}

async function webLoadStateBackup() {
  const db = await openStateBackupDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db
        .transaction(STATE_BACKUP_STORE, "readonly")
        .objectStore(STATE_BACKUP_STORE)
        .get(STATE_BACKUP_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}
