// core/storage.js — read/write wt_state.
// wt_state is still backed by localStorage. Receipt files are the one
// exception: since schema v8 they live in IndexedDB (core/receipt-store.js).
// persistState()/loadStoredData() are the only functions that touch
// wt_state in localStorage directly; everything else in core/ goes
// through them.

      // Export & Import Data Features
      //
      // Backup format 2.0 carries everything needed to rebuild this device:
      // projects, every shift/expense (receipts included, as data URLs)/
      // invoice with all their fields, the running shift, business name,
      // signature, the invoice counter and open sync conflicts. Format 1.0
      // (before 2026-12-02) held only hourlyRate, currentShift, logs and
      // expenses: no projects, no invoices, no business name, signature or
      // invoice counter.
      const BACKUP_FORMAT_VERSION = "2.0";

      // Receipts live in IndexedDB since schema v8 (core/receipt-store.js).
      // A backup file must stand on its own, so each expense's receipt is
      // read back out and embedded as fileData (a data URL) — the same
      // shape every older backup already used — and the device-local
      // receiptId is left out. If a file can't be read, the expense is
      // still exported, just without its attachment, and the count is
      // returned so the user can be told.
      async function buildBackupExpenses() {
        let missing = 0;
        const out = [];
        for (const exp of expenses) {
          if (!exp || typeof exp !== "object") continue;
          const { receiptId, ...rest } = exp;
          if (receiptId && !rest.fileData) {
            try {
              const dataUrl = await getReceiptDataUrl(exp);
              if (dataUrl) rest.fileData = dataUrl;
              else missing++;
            } catch (err) {
              console.error("WorkLog Pro: couldn't read a receipt for backup:", err);
              missing++;
            }
          }
          out.push(rest);
        }
        return { list: out, missing };
      }

      function buildBackupPayload(expenseList) {
        return {
          app: "WorkLogPro",
          version: BACKUP_FORMAT_VERSION,
          schemaVersion: SCHEMA_VERSION,
          exportDate: new Date().toISOString(),
          projects,
          activeProjectId,
          currentShift,
          logs,
          expenses: expenseList || expenses,
          invoices,
          nextInvoiceNumber,
          businessName,
          signatureImage,
          syncConflicts,
          hourlyRate, // legacy global rate, kept for older restore code
        };
      }

      async function exportData() {
        const { list, missing } = await buildBackupExpenses();
        const jsonStr = JSON.stringify(buildBackupPayload(list), null, 2);
        const blob = new Blob([jsonStr], { type: "application/json" });
        const url = URL.createObjectURL(blob);

        const a = document.createElement("a");
        a.href = url;
        a.download = `WorkLogPro_Backup_${new Date().toISOString().split("T")[0]}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        if (missing) {
          alert(
            txCount(
              missing,
              "Backup saved, but {n} receipt file couldn't be read from this device and isn't in it. The expenses themselves are included.",
              "Backup saved, but {n} receipt files couldn't be read from this device and aren't in it. The expenses themselves are included.",
            ),
          );
        }
      }

      // Merges a backup into the current data. It never removes or blanks
      // anything that isn't in the file. It used to REPLACE logs/expenses
      // wholesale (losing every entry made after the backup) and to push the
      // file's legacy hourlyRate into the active project's rate.
      //  - A record is matched by syncId, else by local id. A record only in
      //    the file is added; one on both sides takes the file's copy only
      //    if that copy is newer (updatedAt); otherwise the local one stays.
      //  - A record deleted on this device after the backup's copy was made
      //    stays deleted (same rule as the sync tombstones).
      //  - The running shift is restored only if none is running here.
      //    Business name/signature are filled only if empty here. The
      //    invoice counter takes the higher value. Sync conflicts are merged.
      //  - Format 1.0 records without a projectId go to the active project.
      //  - Restored records are queued for sync unchanged (their own
      //    updatedAt), so the server's last-write-wins decides, exactly as
      //    for an edit that was made offline.
      function applyBackupData(data) {
        if (!data || typeof data !== "object") {
          throw new Error("not a backup object");
        }
        const hasArrays = ["logs", "expenses", "invoices", "projects"].some(
          (k) => Array.isArray(data[k]),
        );
        if (!hasArrays) throw new Error("no logs, expenses, invoices or projects in file");

        const summary = { added: 0, updated: 0, keptLocal: 0, skippedDeleted: 0, unknownProject: 0, invalid: 0, perTable: {} };
        // Everything that can throw on bad data runs BEFORE anything is
        // changed, so a broken file can't leave a half-applied restore.
        const safeLogs = Array.isArray(data.logs)
          ? data.logs
              .map((l) => {
                if (!l || typeof l !== "object") return null;
                try {
                  const n = normalizeLogs([l])[0];
                  return isNaN(new Date(n.startTimeISO).getTime()) ? null : n;
                } catch (e) {
                  return null;
                }
              })
              .filter((l) => l || (summary.invalid++, false))
          : null;
        const tombstoneFor = (syncId) =>
          syncId
            ? (pendingDeletions || []).find(
                (p) => p.record && p.record.syncId === syncId,
              )
            : null;
        const usedIds = new Set(
          [...projects, ...logs, ...expenses, ...invoices].map((r) => String(r.id)),
        );
        let idSeq = 0;
        const freshNumericId = () => {
          let id;
          do { id = Date.now() + ++idSeq; } while (usedIds.has(String(id)));
          usedIds.add(String(id));
          return id;
        };
        const queue = (table, rec) => {
          if (!rec.syncId || !rec.updatedAt) stampAndSync(table, rec);
          else if (typeof enqueueSyncOp === "function") {
            enqueueAndScheduleSync(syncTableNameFor(table), rec);
          }
        };

        const mergeArray = (table, list, incoming) => {
          const counts = { added: 0, updated: 0 };
          for (const raw of incoming) {
            if (!raw || typeof raw !== "object" || raw.deletedAt) continue;
            const rec = JSON.parse(JSON.stringify(raw));
            const idx = list.findIndex((r) =>
              rec.syncId ? r.syncId === rec.syncId : String(r.id) === String(rec.id),
            );
            if (idx !== -1) {
              if ((Number(rec.updatedAt) || 0) > (Number(list[idx].updatedAt) || 0)) {
                rec.id = list[idx].id; // keep the local id other code refers to
                list[idx] = rec;
                queue(table, rec);
                counts.updated++;
              } else {
                summary.keptLocal++;
              }
              continue;
            }
            const tomb = tombstoneFor(rec.syncId);
            if (tomb && (Number(tomb.deletedAt) || 0) >= (Number(rec.updatedAt) || 0)) {
              summary.skippedDeleted++;
              continue;
            }
            if (rec.id === undefined || usedIds.has(String(rec.id))) {
              rec.id = table === "projects" ? generateId() : freshNumericId();
            }
            usedIds.add(String(rec.id));
            list.push(rec);
            queue(table, rec);
            counts.added++;
          }
          summary.added += counts.added;
          summary.updated += counts.updated;
          summary.perTable[table] = counts;
        };

        if (Array.isArray(data.projects)) mergeArray("projects", projects, data.projects);
        if (!activeProjectId || !projects.some((p) => p.id === activeProjectId)) {
          const fromFile = data.activeProjectId && projects.find((p) => p.id === data.activeProjectId);
          activeProjectId = fromFile ? fromFile.id : projects[0] ? projects[0].id : null;
        }

        const tagProject = (arr) =>
          (arr || []).map((r) =>
            r && typeof r === "object" && !r.projectId && activeProjectId
              ? { ...r, projectId: activeProjectId }
              : r,
          );
        if (safeLogs) mergeArray("logs", logs, tagProject(safeLogs));
        if (Array.isArray(data.expenses)) {
          // A backup's receiptId (only possible in a hand-edited or very
          // unusual file — exports never write one) points at another
          // device's IndexedDB. The data URL in fileData is the portable
          // copy; migrateReceiptsToIndexedDB() moves it after the restore.
          const cleaned = tagProject(data.expenses).map((r) => {
            if (!r || typeof r !== "object") return r;
            const { receiptId, ...rest } = r;
            return rest;
          });
          const receiptsBefore = new Set(expenses.map((e) => e && e.receiptId).filter(Boolean));
          mergeArray("expenses", expenses, cleaned);
          // A newer copy from the file replaces the local record wholesale,
          // taking its receiptId with it: drop the now-unreferenced file.
          const receiptsAfter = new Set(expenses.map((e) => e && e.receiptId).filter(Boolean));
          receiptsBefore.forEach((id) => {
            if (!receiptsAfter.has(id)) summary.replacedReceipts = (summary.replacedReceipts || []).concat(id);
          });
        }
        if (Array.isArray(data.invoices)) mergeArray("invoices", invoices, tagProject(data.invoices));
        // Newest first, the order the tables expect.
        const startMs = (l) => new Date(l.startTimeISO || l.date || 0).getTime() || 0;
        logs.sort((a, b) => startMs(b) - startMs(a));
        invoices.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

        const knownProjects = new Set(projects.map((p) => p.id));
        summary.unknownProject = [...logs, ...expenses, ...invoices].filter(
          (r) => r.projectId && !knownProjects.has(r.projectId),
        ).length;

        if (!currentShift && data.currentShift && data.currentShift.startTime) {
          const alreadyLogged =
            data.currentShift.syncId &&
            logs.some((l) => l.syncId === data.currentShift.syncId);
          if (!alreadyLogged) {
            currentShift = normalizeShift({
              ...data.currentShift,
              projectId: data.currentShift.projectId || activeProjectId,
            });
            if (currentShift) {
              queue("logs", currentShift);
              summary.restoredShift = true;
            }
          }
        }

        const fileNext = parseInt(data.nextInvoiceNumber, 10);
        if (!isNaN(fileNext) && fileNext > nextInvoiceNumber) nextInvoiceNumber = fileNext;

        let settingsChanged = false;
        if (!businessName && data.businessName) { businessName = data.businessName; settingsChanged = true; }
        if (!signatureImage && data.signatureImage) { signatureImage = data.signatureImage; settingsChanged = true; }
        if (settingsChanged) stampAndSyncSettings();

        if (Array.isArray(data.syncConflicts)) {
          for (const c of data.syncConflicts) {
            if (!c || !c.table) continue;
            const dup = syncConflicts.some(
              (x) => x.table === c.table && String(x.id) === String(c.id) && (x.kind || "") === (c.kind || ""),
            );
            if (!dup) syncConflicts.push(c);
          }
        }

        persistState();
        return summary;
      }

      function importData(event) {
        const file = event.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = function (e) {
          let summary;
          try {
            summary = applyBackupData(JSON.parse(e.target.result));
          } catch (err) {
            console.error("WorkLog Pro: restore failed:", err);
            alert(tx("Invalid backup file structure. Restoration failed. Nothing was changed."));
            return;
          } finally {
            event.target.value = ""; // allow picking the same file again
          }
          if (typeof initProjectFlow === "function" && !activeProjectId) initProjectFlow();
          renderUI();
          // Restored receipts arrive as fileData; move them into IndexedDB,
          // then delete files only after that (so a failed move can't
          // leave an expense with neither copy).
          if (typeof migrateReceiptsToIndexedDB === "function") {
            migrateReceiptsToIndexedDB()
              .then(() => {
                // Only once every restored receipt is safely stored (no
                // fileData left), i.e. the new state has been persisted.
                if (!expenses.some((e) => e && e.fileData)) {
                  (summary.replacedReceipts || []).forEach(discardReceipt);
                }
              })
              .then(() => renderUI());
          }
          const t = summary.perTable;
          const line = (name, k) =>
            t[k] ? tx("{name}: {added} added, {updated} updated", { name: tx(name), added: t[k].added, updated: t[k].updated }) + "\n" : "";
          alert(
            tx("WorkLog Pro data restored.") + "\n\n" +
              line("Projects", "projects") +
              line("Time entries", "logs") +
              line("Expenses", "expenses") +
              line("Invoices", "invoices") +
              (summary.restoredShift ? tx("The running shift was restored.") + "\n" : "") +
              (summary.keptLocal ? tx("{n} record(s) were newer on this device and were kept.", { n: summary.keptLocal }) + "\n" : "") +
              (summary.skippedDeleted ? tx("{n} record(s) you deleted on this device stayed deleted.", { n: summary.skippedDeleted }) + "\n" : "") +
              (summary.invalid ? tx("{n} time entries with an unreadable date were skipped.", { n: summary.invalid }) + "\n" : "") +
              (summary.unknownProject ? tx("{n} record(s) belong to a project that isn't on this device.", { n: summary.unknownProject }) + "\n" : "") +
              "\n" + tx("Nothing on this device was removed."),
          );
        };
        reader.readAsText(file);
      }

      // Helpers & Persistence
      //
      // All state lives in one versioned localStorage envelope (STORAGE_KEY) instead of
      // four independent keys, so future changes to the stored shape can be migrated in
      // one place (see loadStoredData) instead of silently corrupting old users' data.
      let persistErrorAlerted = false;
      // Set by loadStoredData() when the stored wt_state envelope exists
      // but couldn't be read all the way through (unparseable JSON, or an
      // exception partway through loading). null after a clean load.
      //
      // Why this matters: after a failed load the in-memory state is empty
      // or partial, and the very next persistState() would write that over
      // the original in one shot. A parse failure looks exactly like a
      // fresh install (no projects, no logs), so the forced "create your
      // first project" picker made that next save almost certain. So, on a
      // failed load, an exact copy of the original string is first kept
      // under its own localStorage key (UNREADABLE_BACKUP_PREFIX + time) —
      // a standalone key like ONBOARDING_DISMISSED_KEY, not a wt_state
      // field, so no schema bump. If that copy can't be written (storage
      // full), persistState() refuses to write at all for this session:
      // losing this session's edits beats destroying everything saved.
      // Shape: { message, backupKey (string, or null if no copy could be
      // kept), detectedAt }.
      let loadFailure = null;
      const UNREADABLE_BACKUP_PREFIX = "wt_state_unreadable_";
      let persistBlockedAlerted = false;

      // Keeps an exact copy of `raw` under its own key and returns that key,
      // or null if it couldn't be stored. Reuses an existing copy with the
      // same content, so relaunching on the same unreadable data doesn't
      // pile up duplicates.
      function backUpUnreadableState(raw) {
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (
              key &&
              key.startsWith(UNREADABLE_BACKUP_PREFIX) &&
              localStorage.getItem(key) === raw
            ) {
              return key;
            }
          }
          const key = UNREADABLE_BACKUP_PREFIX + Date.now();
          localStorage.setItem(key, raw);
          return localStorage.getItem(key) === raw ? key : null;
        } catch (e) {
          console.error("[storage] Could not keep a copy of the unreadable data:", e);
          return null;
        }
      }

      // Called from loadStoredData()'s catch. Only acts when there's an
      // original envelope to protect.
      function handleLoadFailure(error) {
        let raw = null;
        try {
          raw = localStorage.getItem(STORAGE_KEY);
        } catch (e) {
          raw = null;
        }
        if (raw === null) return;

        const backupKey = backUpUnreadableState(raw);
        loadFailure = {
          message: (error && error.message) || String(error),
          backupKey,
          detectedAt: Date.now(),
        };
        console.error(
          backupKey
            ? `[storage] Saved data could not be fully read. The original was copied to localStorage key "${backupKey}".`
            : "[storage] Saved data could not be fully read, and no copy could be kept. Saving is turned OFF for this session so the original is not overwritten.",
          error,
        );
        try {
          alert(
            backupKey
              ? tx("WorkLog Pro could not fully read the data saved on this device ({error}).", { error: loadFailure.message }) + "\n\n" +
                  tx('Nothing was deleted: an exact copy of the original was kept on this device (storage key "{key}").', { key: backupKey }) + "\n\n" +
                  tx("Some or all of your projects, shifts, expenses or invoices may be missing from the screen. Avoid creating new projects or records until the data is recovered.")
              : tx("WorkLog Pro could not fully read the data saved on this device ({error}), and there was no room to keep a copy.", { error: loadFailure.message }) + "\n\n" +
                  tx("To protect the original, saving is turned OFF until you restart the app. Changes you make now will NOT be stored. Free up space or get the data recovered before continuing."),
          );
        } catch (e) {
          // alert() unavailable (e.g. tests) — the console.error above stands.
        }
      }

      function getLoadFailure() {
        return loadFailure;
      }

      function persistState() {
        if (loadFailure && !loadFailure.backupKey) {
          // See loadFailure above: the original couldn't be backed up, so
          // writing now would destroy it.
          console.error(
            "[storage] Not saving: the stored data could not be read or backed up, and saving would overwrite it.",
          );
          if (!persistBlockedAlerted) {
            persistBlockedAlerted = true;
            try {
              alert(
                tx("This change was NOT saved. WorkLog Pro could not read the data stored on this device, so saving is off to avoid overwriting it. Restart the app after freeing up space."),
              );
            } catch (e) {
              // alert() unavailable — logged above.
            }
          }
          return false;
        }
        try {
          localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
              schemaVersion: SCHEMA_VERSION,
              hourlyRate,
              currentShift,
              logs,
              expenses,
              invoices,
              nextInvoiceNumber,
              businessName,
              signatureImage,
              projects,
              activeProjectId,
              pendingDeletions,
              syncCursor,
              userSettingsUpdatedAt,
              syncConflicts,
            }),
          );
          persistErrorAlerted = false;
          scheduleStateBackup();
          return true;
        } catch (e) {
          // Used to be swallowed silently, so a full localStorage (usually
          // from large receipt attachments) lost every later change with no
          // sign anything was wrong. Now it's always logged and the user is
          // told once. The alert re-arms only after a save succeeds, so a
          // failure on every keystroke can't pop a dialog each time.
          console.error(
            "[storage] Saving failed. Your latest changes are NOT stored on this device:",
            e,
          );
          if (!persistErrorAlerted) {
            persistErrorAlerted = true;
            const full =
              e &&
              (e.name === "QuotaExceededError" ||
                e.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
                e.code === 22);
            try {
              alert(
                full
                  ? tx("Your device storage for WorkLog Pro is full, so your latest changes could NOT be saved.") + "\n\n" +
                      tx("Export a backup now (Backup/Restore), then remove large receipt attachments to free space.")
                  : tx("Your latest changes could NOT be saved on this device ({error}).", { error: (e && e.message) || String(e) }) + "\n\n" +
                      tx("Export a backup now (Backup/Restore) so nothing is lost."),
              );
            } catch (alertErr) {}
          }
          return false;
        }
      }

      // Maps a wt_state array name to the Supabase table it syncs to —
      // only "logs" differs (the server table is "shifts", covering both
      // completed logs and the single in-progress currentShift via
      // status). Exported as a function (not a bare object literal at
      // module scope) so core/sync.js can reuse the exact same mapping
      // rather than hardcoding its own copy that could drift.
      function syncTableNameFor(localTable) {
        return localTable === "logs" ? "shifts" : localTable;
      }

      // Called at every mutation site that creates or edits a
      // project/shift/expense/invoice record — see CLAUDE.md section 5 for
      // the full rule. Deliberately explicit per call site rather than
      // diffing the envelope automatically: a forgotten stampAndSync() call
      // means the feature visibly never syncs during testing, instead of
      // silently missing updatedAt for reasons that surface weeks later.
      //
      // Does NOT call persistState() — callers still do that themselves
      // exactly as before. This stamps the timestamp, enqueues the local
      // (IndexedDB) sync-queue write, and — once that write has landed —
      // asks core/sync.js's scheduleSync() for a debounced push, so the
      // edit reaches the server (and other devices, via realtime) within
      // about half a second. Signed out / offline, that call is a no-op
      // and the op just stays queued, exactly like before.
      //
      // record.syncId is assigned here the first time a record is stamped
      // (i.e. at creation) and left untouched on every later edit — see
      // generateUUID()'s comment in state.js for why this is a separate
      // field from the local `id`.
      function stampAndSync(table, record) {
        if (!record.syncId) record.syncId = generateUUID();
        record.updatedAt = getMsTimestamp();
        if (typeof enqueueSyncOp === "function") {
          enqueueAndScheduleSync(syncTableNameFor(table), record);
        }
      }

      // Chained (not fire-and-forget + a parallel timer) so the push
      // never runs before the op it's meant to carry is in the queue.
      function enqueueAndScheduleSync(table, record) {
        enqueueSyncOp(table, record)
          .then(() => {
            if (typeof scheduleSync === "function") scheduleSync();
          })
          .catch((err) =>
            console.error("WorkLog Pro: failed to queue a sync op:", err),
          );
      }

      // Sibling to stampAndSync() for businessName/signatureImage — the
      // two global (not per-project, not array-item) fields that also have
      // server-side sync support via user_settings (see
      // migrations/002_worklogpro_sync_rpc.sql's upsert_user_settings).
      // Not in the original mutation-site list, added because skipping a
      // feature the applied schema already supports would silently leave
      // it unsynced forever. Call sites: handleSignatureUpload(),
      // removeSignature(), and saveInvoiceRecord()'s businessName update
      // (all in core/invoicing.js).
      function stampAndSyncSettings() {
        userSettingsUpdatedAt = getMsTimestamp();
        if (typeof enqueueSyncOp === "function") {
          enqueueAndScheduleSync("user_settings", {
            // Sentinel syncId used only for local queue coalescing — the
            // server row is a singleton keyed by auth.uid(), and
            // upsert_user_settings takes no p_id param at all.
            syncId: "__user_settings__",
            businessName,
            signatureImage,
            updatedAt: userSettingsUpdatedAt,
          });
        }
      }

      function saveShift() {
        persistState();
      }

      function saveLogs() {
        persistState();
      }

      function saveExpenses() {
        persistState();
      }

      // Automatic copy of wt_state outside localStorage (2026-12-18).
      // Twice that day the desktop app's whole localStorage folder was
      // recreated empty while an installer replaced the running app, and
      // the app came up as a fresh install. Anything not yet on the server
      // would have been lost. So after every successful save, the same
      // JSON is also handed to window.platformAdapter.saveStateBackup()
      // (Electron: a file in userData; web: its own IndexedDB database),
      // and at startup restoreStateFromBackupIfMissing() puts it back
      // before loadStoredData() runs, if wt_state is missing.
      // Rules:
      //  - A state with no records is never backed up, so a wiped/empty
      //    app can't overwrite the good copy before it's restored.
      //  - Nothing is backed up after a failed load (loadFailure): the
      //    in-memory state is partial.
      //  - Restore only when wt_state is absent. An unreadable wt_state
      //    keeps its own handling (handleLoadFailure()).
      // The copy is the same envelope, so loadStoredData()'s migrations
      // apply to it unchanged, and its syncCursor makes the next pull fetch
      // everything changed on the server since the copy was taken.
      const STATE_BACKUP_DELAY_MS = 2000;
      let stateBackupTimer = null;
      // Set when this launch restored wt_state from the copy:
      // { savedAt } (ms, or null if unknown).
      let restoredFromStateBackup = null;

      function envelopeHasRecords(env) {
        if (!env || typeof env !== "object") return false;
        return (
          ["projects", "logs", "expenses", "invoices"].some(
            (k) => Array.isArray(env[k]) && env[k].length > 0,
          ) || !!env.currentShift
        );
      }

      function scheduleStateBackup() {
        const adapter = typeof window !== "undefined" ? window.platformAdapter : null;
        if (!adapter || typeof adapter.saveStateBackup !== "function") return;
        if (stateBackupTimer) clearTimeout(stateBackupTimer);
        stateBackupTimer = setTimeout(() => {
          stateBackupTimer = null;
          writeStateBackupNow();
        }, STATE_BACKUP_DELAY_MS);
      }

      // Resolves true if a copy was written. Never throws.
      async function writeStateBackupNow() {
        try {
          const adapter = window.platformAdapter;
          if (!adapter || typeof adapter.saveStateBackup !== "function") return false;
          if (loadFailure) return false;
          const raw = localStorage.getItem(STORAGE_KEY);
          if (!raw) return false;
          if (!envelopeHasRecords(JSON.parse(raw))) return false;
          await adapter.saveStateBackup(raw);
          return true;
        } catch (e) {
          console.error("[storage] Automatic backup copy failed (data is still saved locally):", e);
          return false;
        }
      }

      // Called by the bootstrap before loadStoredData(). Resolves true if
      // wt_state was restored from the copy. Never throws.
      async function restoreStateFromBackupIfMissing() {
        try {
          if (localStorage.getItem(STORAGE_KEY)) return false;
          const adapter = typeof window !== "undefined" ? window.platformAdapter : null;
          if (!adapter || typeof adapter.loadStateBackup !== "function") return false;
          const backup = await adapter.loadStateBackup();
          if (!backup || typeof backup.data !== "string") return false;
          if (!envelopeHasRecords(JSON.parse(backup.data))) return false;
          // Checked again: nothing may have written wt_state meanwhile.
          if (localStorage.getItem(STORAGE_KEY)) return false;
          localStorage.setItem(STORAGE_KEY, backup.data);
          restoredFromStateBackup = { savedAt: Number(backup.savedAt) || null };
          console.warn(
            "[storage] wt_state was missing; restored it from the automatic backup copy saved at",
            restoredFromStateBackup.savedAt
              ? new Date(restoredFromStateBackup.savedAt).toISOString()
              : "an unknown time",
          );
          return true;
        } catch (e) {
          console.error("[storage] Could not restore from the automatic backup copy:", e);
          return false;
        }
      }

      function getRestoredFromStateBackup() {
        return restoredFromStateBackup;
      }

      function loadStoredData() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);

          if (!raw) {
            migrateLegacyKeys();
          } else {
            const parsed = JSON.parse(raw);
            const storedVersion = Number(parsed.schemaVersion) || 1;

            hourlyRate = parseFloat(parsed.hourlyRate) || 20.0;

            // projects[]/activeProjectId are read as early as possible —
            // deliberately BEFORE logs/expenses/consolidateDailyLogs()
            // below, which can throw (see consolidateDailyLogs()'s own
            // hardening comment) on malformed date data. This whole
            // function is one try/catch with a silent console.error and no
            // recovery (see the bottom of this function) — if anything
            // downstream of this point throws, execution stops right
            // there. initProjectFlow() runs immediately afterward with no
            // success/failure signal in between, so if projects[] hadn't
            // been read yet at that point, it would still be sitting at
            // the empty [] state.js declares it with — indistinguishable
            // from a genuine fresh install, even though logs/expenses/
            // invoices might already be fully loaded. That's exactly what
            // caused a duplicate project + orphaned history in production
            // (see CLAUDE.md section 4H) — reading projects here first is
            // the fix, and initProjectFlow() has its own defense-in-depth
            // check as a second layer.
            projects = Array.isArray(parsed.projects) ? parsed.projects : [];
            activeProjectId =
              typeof parsed.activeProjectId === "string"
                ? parsed.activeProjectId
                : null;

            currentShift = normalizeShift(parsed.currentShift);
            logs = normalizeLogs(parsed.logs);
            expenses = Array.isArray(parsed.expenses) ? parsed.expenses : [];
            // Before the merge below, which adds a deletion for every
            // session it absorbs. Read after it, the stored list used to
            // replace those entries.
            pendingDeletions = Array.isArray(parsed.pendingDeletions)
              ? parsed.pendingDeletions
              : [];
            const logCountBefore = logs.length;
            consolidateDailyLogs();
            const mergedOnLoad = logs.length !== logCountBefore;

            // v1 -> v2: added invoicing. Old state objects simply lack these
            // fields, so default them in here and persist once below to
            // stamp the envelope as schemaVersion 2 without touching
            // anything else that was already stored.
            invoices = Array.isArray(parsed.invoices) ? parsed.invoices : [];
            nextInvoiceNumber = Number.isFinite(parsed.nextInvoiceNumber)
              ? parsed.nextInvoiceNumber
              : 1;
            businessName =
              typeof parsed.businessName === "string"
                ? parsed.businessName
                : "";
            // Added alongside v2 but needs no version bump of its own — a
            // missing field on old state objects just defaults to null,
            // same as a user who's never uploaded a signature.
            signatureImage =
              typeof parsed.signatureImage === "string"
                ? parsed.signatureImage
                : null;

            // v2 -> v3: added multi-project support (migration only —
            // projects[]/activeProjectId themselves are already read
            // above). Reaching this branch at all means a wt_state
            // envelope already existed, so this is unconditionally an
            // "existing user" — even one with zero history yet still gets
            // a (possibly empty) default project.
            if (storedVersion < 3) {
              migrateToProjectModel();
            }

            // v3 -> v4: added Supabase sync. Reaching this branch means a
            // wt_state envelope already existed, so pendingDeletions (read
            // above)/syncCursor just default to "nothing pending yet" / "never
            // synced" for an existing install — same treatment as every
            // other new-field-on-old-state case above.
            syncCursor = Number.isFinite(parsed.syncCursor)
              ? parsed.syncCursor
              : null;
            userSettingsUpdatedAt = Number.isFinite(parsed.userSettingsUpdatedAt)
              ? parsed.userSettingsUpdatedAt
              : null;

            if (storedVersion < 4) {
              migrateV3ToV4();
            }

            // v4 -> v5: invoice numbering reconciliation + syncConflicts.
            syncConflicts = Array.isArray(parsed.syncConflicts)
              ? parsed.syncConflicts
              : [];

            if (storedVersion < 5) {
              migrateV4ToV5();
            }

            // v5 -> v6: invoice paid/paidAt (see migrateV5ToV6()).
            if (storedVersion < 6) {
              migrateV5ToV6();
            }

            // v6 -> v7: logs[] mergedSyncIds (see migrateV6ToV7()).
            if (storedVersion < 7) {
              migrateV6ToV7();
            }

            // v7 -> v8: receipts to IndexedDB (see migrateV7ToV8()). The
            // actual byte move is async and runs after load — see
            // migrateReceiptsToIndexedDB() in core/receipt-store.js.
            if (storedVersion < 8) {
              migrateV7ToV8();
            }

            // v8 -> v9: invoice due date + payment details (see migrateV8ToV9()).
            if (storedVersion < 9) {
              migrateV8ToV9();
            }

            if (storedVersion < SCHEMA_VERSION || mergedOnLoad) {
              persistState();
            }
          }
        } catch (e) {
          console.error("Error loading stored data:", e);
          handleLoadFailure(e);
        }
      }

