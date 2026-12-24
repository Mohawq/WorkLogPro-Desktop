// core/ui.js — shared render/DOM update functions, plus record CRUD that
// is fundamentally about rendering tables and handling modal forms (manual
// shift-log entry, expense entry) rather than the live clock mechanism
// itself. Also owns the app's DOMContentLoaded bootstrap, since it's the
// natural top of the dependency stack (references functions from every
// other core file). Not Electron-specific — safe to reuse from any shell.

      function showStartupSyncIndicator() {
        const el = document.getElementById("startupSyncIndicator");
        if (!el) return;
        el.classList.remove("hidden");
        el.classList.add("flex");
      }

      function hideStartupSyncIndicator() {
        const el = document.getElementById("startupSyncIndicator");
        if (!el) return;
        el.classList.add("hidden");
        el.classList.remove("flex");
      }

      // Gates initProjectFlow()'s picker behind two things for a
      // signed-in user: the (unchanged) first-run-screen decision for a
      // brand-new never-decided user, and — new — a brief, timeout-bounded
      // sync pull so a project/shift added on another device shows up
      // before the picker/timer screen ever renders, instead of waiting
      // for the next 5-minute periodic cycle or a manual "Sync Now".
      // Extracted into its own function, same as
      // initProjectFlow()/initAuthUI(), rather than inlined in the
      // DOMContentLoaded handler below.
      async function runStartupGate() {
        if (typeof backendReady !== "function" || !backendReady()) {
          // Nothing to sign into — proceed immediately, exactly as
          // before this feature existed.
          initProjectFlow();
          return;
        }

        const session = await getSession();

        if (!session) {
          // Signed-out path is completely unchanged: respect whatever
          // first-run choice was already made, or show that screen if
          // none has been yet. No sync attempt — there's no session to
          // sync with.
          const alreadyDecided =
            localStorage.getItem(ONBOARDING_DISMISSED_KEY) === "true";
          if (alreadyDecided) {
            initProjectFlow();
          } else {
            showFirstRunScreen();
          }
          return;
        }

        // Signed in — nothing to ask (the first-run screen never applies
        // to a returning signed-in user), but worth a bounded sync
        // attempt first. runSyncCycle() pushes anything locally queued
        // from a previous session, then pulls — bounded by
        // STARTUP_SYNC_TIMEOUT_MS (core/sync.js) so a slow/offline
        // connection can never delay startup beyond a few seconds; on
        // timeout, initProjectFlow() still proceeds against whatever
        // local data already exists, same as today's behavior, and the
        // regular periodic/online-triggered sync (unaffected by any of
        // this) picks up the rest later.
        localStorage.setItem(ONBOARDING_DISMISSED_KEY, "true");

        showStartupSyncIndicator();
        await withTimeout(() => runSyncCycle(), STARTUP_SYNC_TIMEOUT_MS);
        hideStartupSyncIndicator();

        initProjectFlow();
      }

      // Load persisted state on startup
      window.addEventListener("DOMContentLoaded", async () => {
        // If localStorage lost wt_state, put back the automatic copy kept
        // outside it first (core/storage.js). Resolves at once otherwise.
        const restored = await restoreStateFromBackupIfMissing();
        loadStoredData();
        if (restored) {
          const at = getRestoredFromStateBackup().savedAt;
          alert(
            tx("WorkLog Pro's saved data on this device was missing, so it was restored from the automatic backup copy{when}.", {
              when: at ? tx(" (saved {time})", { time: appDateTime(new Date(at)) }) : "",
            }) +
              "\n\n" +
              tx("If you use cloud sync, sign in again: anything changed on your other devices since then will sync back."),
          );
        }
        // Receipts still in localStorage (pre-v8 data) move to IndexedDB in
        // the background; nothing waits on it. See core/receipt-store.js.
        requestPersistentStorage();
        migrateReceiptsToIndexedDB().then((moved) => {
          if (moved) renderUI();
        });
        await runStartupGate();
        initAuthUI(); // async — checks session, renders settings-sheet auth state, kicks off first sync cycle if already signed in
        updateClock();
        setInterval(updateClock, 1000);
        renderUI();
        initReminders();

        // Set default dates in inputs
        const today = localDateInputValue(new Date()); // local day, not UTC
        document.getElementById("mStartDate").value = today;
        document.getElementById("mEndDate").value = today;
        document.getElementById("eDate").value = today;
      });

      // Render UI state based on currentShift and stored logs
      function renderUI() {
        const statusBadge = document.getElementById("statusBadge");
        const clockInBtn = document.getElementById("clockInBtn");
        const startBreakBtn = document.getElementById("startBreakBtn");
        const endBreakBtn = document.getElementById("endBreakBtn");
        const clockOutBtn = document.getElementById("clockOutBtn");
        const timerDisplay = document.getElementById("timerDisplay");
        const breakDurationSub = document.getElementById("breakDurationSub");

        if (!currentShift) {
          // Clocked Out State
          statusBadge.className =
            "flex items-center justify-center gap-2 p-3 rounded-xl bg-slate-100 text-slate-600 font-medium text-sm";
          statusBadge.innerHTML = `<span class="w-3 h-3 rounded-full bg-slate-400"></span> ${tx("Current Status:")} <strong>${tx("Clocked Out")}</strong>`;

          clockInBtn.disabled = false;
          startBreakBtn.disabled = true;
          endBreakBtn.disabled = true;
          clockOutBtn.disabled = true;

          timerDisplay.classList.add("hidden");
          stopTimer();
        } else if (currentShift.breakStart) {
          // On Break State
          statusBadge.className =
            "flex items-center justify-center gap-2 p-3 rounded-xl bg-amber-50 text-amber-700 border border-amber-200 font-medium text-sm pulse-subtle";
          statusBadge.innerHTML = `<span class="w-3 h-3 rounded-full bg-amber-500 animate-ping"></span> ${tx("Current Status:")} <strong>${tx("On Break")}</strong>`;

          clockInBtn.disabled = true;
          startBreakBtn.disabled = true;
          endBreakBtn.disabled = false;
          clockOutBtn.disabled = false;

          timerDisplay.classList.remove("hidden");
          breakDurationSub.classList.remove("hidden");
          startTimer();
        } else {
          // Working State
          statusBadge.className =
            "flex items-center justify-center gap-2 p-3 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium text-sm";
          statusBadge.innerHTML = `<span class="w-3 h-3 rounded-full bg-emerald-500"></span> ${tx("Current Status:")} <strong>${tx("Working")}</strong>`;

          clockInBtn.disabled = true;
          startBreakBtn.disabled = false;
          endBreakBtn.disabled = true;
          clockOutBtn.disabled = false;

          timerDisplay.classList.remove("hidden");
          breakDurationSub.classList.add("hidden");
          startTimer();
        }

        renderShiftNotes();
        renderProjectBadge();
        renderLogsTable();
        renderExpensesTable();
        renderStats();
        renderInvoiceHistory();
        renderSignatureSettings();
        renderAuthSettings();
        renderReports();
        checkTimer();
      }

      // Render shift logs table (active project only)
      function renderLogsTable() {
        const tbody = document.getElementById("logsTableBody");
        const emptyState = document.getElementById("emptyState");
        const activeLogs = getActiveLogs();

        emptyState.classList.toggle("hidden", activeLogs.length > 0);

        renderHistory("logs", tbody, activeLogs, (log) => {
          const startObj = new Date(log.startTimeISO);
          const endObj = new Date(log.endTimeISO);

          // A merged/assembled row's time range must never be able to
          // silently contradict its own computed duration the way the
          // original incident did — a bare time-of-day range (e.g.
          // "12:52 PM - 11:58 PM") looks like a normal same-day ~11h
          // window regardless of how many real calendar days actually
          // fed into it. Whenever start and end land on different
          // calendar days, show the date alongside each time instead of
          // hiding that a multi-day span is involved.
          const spansMultipleDays =
            startObj.toDateString() !== endObj.toDateString();
          const shortDate = (d) =>
            d.toLocaleDateString(appLocale(), { month: "numeric", day: "numeric" });
          const startTimeStr =
            (spansMultipleDays ? shortDate(startObj) + " " : "") +
            appTime(startObj, {
              hour: "2-digit",
              minute: "2-digit",
            });
          const endTimeStr =
            (spansMultipleDays ? shortDate(endObj) + " " : "") +
            appTime(endObj, {
              hour: "2-digit",
              minute: "2-digit",
            });

          const netMs = Number(log.netDurationMs) || 0;
          const netHours = (netMs / (1000 * 60 * 60)).toFixed(2);
          const breakMins = Math.round(
            (Number(log.breakMs) || 0) / (1000 * 60),
          );
          const pay = logPay(log).toFixed(2);

          const sessionBadge =
            log.sessionCount && log.sessionCount > 1
              ? `<span class="ms-2 px-1.5 py-0.5 text-[10px] bg-indigo-100 text-indigo-700 font-semibold rounded-md">${tx("{n} shifts assembled", { n: log.sessionCount })}</span>`
              : "";

          const tr = document.createElement("tr");
          tr.className = "hover:bg-slate-50/80 transition";
          tr.innerHTML = `
                    <td class="px-6 py-4 font-medium text-slate-800 whitespace-nowrap">${escapeHtml(log.date || "N/A")}${sessionBadge}</td>
                    <td class="px-6 py-4 whitespace-nowrap">
                        <div class="font-medium text-slate-700">${startTimeStr} - ${endTimeStr}</div>
                        <div class="text-xs text-slate-400">${escapeHtml(displayNote(log.notes))}</div>
                    </td>
                    <td class="px-6 py-4 whitespace-nowrap"><span class="px-2 py-1 text-xs rounded-lg font-medium bg-amber-50 text-amber-700 border border-amber-200">${tx("{n} mins", { n: breakMins })}</span></td>
                    <td class="px-6 py-4 font-semibold text-slate-800 whitespace-nowrap">${tx("{n} hrs", { n: netHours })}</td>
                    <td class="px-6 py-4 font-semibold text-emerald-600 whitespace-nowrap">$${pay}</td>
                    <td class="px-6 py-4 text-end whitespace-nowrap">
                        <div class="flex items-center justify-end gap-1">
                            <button onclick="editLog(${log.id})" class="text-slate-400 hover:text-indigo-600 transition px-2 py-1" title="${tx("Edit Entry")}">
                                <i class="fa-solid fa-pen"></i>
                            </button>
                            <button onclick="confirmDeleteLog(${log.id})" class="text-slate-400 hover:text-rose-600 transition px-2 py-1" title="${tx("Delete Entry")}">
                                <i class="fa-solid fa-trash-can"></i>
                            </button>
                        </div>
                    </td>
                `;
          return tr;
        });
      }

      // Manual Shift Add/Edit Modal
      //
      // Start and end are independent date+time pairs (not one shared date)
      // so an overnight entry (e.g. 11:50 PM -> 2:00 AM) can be represented
      // directly — the end date simply differs from the start date. This
      // mirrors how clockIn()/clockOut() already store real Date-derived
      // timestamps rather than assuming same-day start/end.
      function showManualEntryError(message) {
        const el = document.getElementById("mDateTimeError");
        if (!el) return;
        el.textContent = message;
        el.classList.remove("hidden");
      }

      function clearManualEntryError() {
        setFieldError(document.getElementById("mBreak"), "");
        const el = document.getElementById("mDateTimeError");
        if (!el) return;
        el.textContent = "";
        el.classList.add("hidden");
      }

      // ---- Manual entry form: work time + live summary (2026-12-21) ----
      // Break stays the stored value; "Work Time" is the same thing seen
      // the other way round (span - break). Editing Work recomputes Break,
      // editing start/end/break recomputes Work, and #mSummary shows the
      // result before saving. Reason: changing the end time of a shift
      // (forgot to clock out) left the old break in place, so a 16/12
      // shift saved as 134 min with a 173-min break = 0 hours.

      // yyyy-mm-dd in LOCAL time (toISOString() gives the UTC date, which
      // is the previous day for a shift that started just after midnight).
      function localDateInputValue(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      }

      function formatMinutesHM(mins) {
        const m = Math.max(0, Math.round(mins));
        return tx("{h}h {m}m", { h: Math.floor(m / 60), m: String(m % 60).padStart(2, "0") });
      }

      function getManualEntrySpanMs() {
        const sd = document.getElementById("mStartDate").value;
        const st = document.getElementById("mStartTime").value;
        const ed = document.getElementById("mEndDate").value;
        const et = document.getElementById("mEndTime").value;
        if (!sd || !st || !ed || !et) return null;
        const start = new Date(`${sd}T${st}:00`).getTime();
        const end = new Date(`${ed}T${et}:00`).getTime();
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
        return end - start;
      }

      function wireManualEntryForm() {
        const ids = ["mStartDate", "mStartTime", "mEndDate", "mEndTime", "mBreak", "mRate"];
        ids.forEach((id) => {
          const el = document.getElementById(id);
          if (el && !el.dataset.summaryWired) {
            el.dataset.summaryWired = "1";
            el.addEventListener("input", () => updateManualEntrySummary());
          }
        });
        const work = document.getElementById("mWork");
        if (work && !work.dataset.summaryWired) {
          work.dataset.summaryWired = "1";
          work.addEventListener("input", () => updateManualEntrySummary("work"));
        }
      }

      // source "work": the user typed Work Time, so Break = span - work.
      // Otherwise Work Time is recomputed from span - break.
      function updateManualEntrySummary(source) {
        const breakInput = document.getElementById("mBreak");
        const workInput = document.getElementById("mWork");
        const summary = document.getElementById("mSummary");
        const spanMs = getManualEntrySpanMs();
        const spanMins = spanMs === null ? null : Math.round(spanMs / 60000);
        if (workInput) setFieldError(workInput, "");

        if (source === "work" && workInput && spanMins !== null) {
          const work = parseInt(workInput.value);
          if (Number.isFinite(work)) {
            if (work < 0) {
              setFieldError(workInput, tx("Work time can't be negative."));
            } else if (work > spanMins) {
              setFieldError(
                workInput,
                tx("Work can't be longer than the shift ({time}). Move the start or end time instead.", { time: formatMinutesHM(spanMins) }),
              );
            } else {
              breakInput.value = spanMins - work;
              setFieldError(breakInput, "");
            }
          }
        }

        const breakMins = parseInt(breakInput.value) || 0;
        const workMins = spanMins === null ? null : Math.max(0, spanMins - breakMins);
        if (workInput && source !== "work") {
          workInput.value = workMins === null ? "" : String(workMins);
        }
        if (!summary) return;
        if (spanMins === null) {
          summary.textContent = tx("Set the start and end to see the work time.");
          summary.classList.remove("text-destructive");
          return;
        }
        const rate = parseFloat(document.getElementById("mRate").value) || getActiveRate();
        const pay = ((workMins / 60) * rate).toFixed(2);
        const tooLong = breakMins >= spanMins;
        const times = {
          shift: formatMinutesHM(spanMins),
          breakTime: formatMinutesHM(breakMins),
          work: formatMinutesHM(workMins),
          pay,
        };
        summary.textContent = tooLong
          ? tx("Shift {shift} · Break {breakTime} — the break covers the whole shift, so there's no work time.", times)
          : tx("Shift {shift} · Break {breakTime} · Work {work} · ${pay}", times);
        summary.classList.toggle("text-destructive", tooLong);
      }

      // Another log of the same project whose time range overlaps [start, end).
      // Both would be summed by consolidateDailyLogs(), counting the overlap
      // twice (10:30-11:00 added onto a 10:00-11:00 shift = 90 min of work).
      function findOverlappingLog(projectId, startMs, endMs, excludeId) {
        return logs.find((l) => {
          if (l.id === excludeId || l.projectId !== projectId) return false;
          const s = new Date(l.startTimeISO).getTime();
          const e = new Date(l.endTimeISO).getTime();
          if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
          // Under a minute is just rounding (the form has no seconds).
          return Math.min(endMs, e) - Math.max(startMs, s) >= 60000;
        });
      }

      function toggleManualEntryModal() {
        const modal = document.getElementById("manualEntryModal");
        const isOpening = modal.classList.contains("hidden");
        if (isOpening) {
          if (!requireActiveProject()) return;
          editingLogId = null;
          document.getElementById("modalTitle").textContent =
            tx("Add Past Work Entry");
          document.getElementById("manualForm").reset();
          clearManualEntryError();
          // End date defaults to the same day as start — the common case
          // needs no extra input; the user only changes it for a shift
          // that actually crosses midnight.
          const todayStr = localDateInputValue(new Date());
          document.getElementById("mStartDate").value = todayStr;
          document.getElementById("mEndDate").value = todayStr;
          document.getElementById("mRate").value = getActiveRate();
          wireManualEntryForm();
          updateManualEntrySummary();
        }
        modal.classList.toggle("hidden");
        modal.classList.toggle("flex");
      }

      function editLog(id) {
        const log = logs.find((l) => l.id === id);
        if (!log) return;

        editingLogId = id;
        document.getElementById("modalTitle").textContent = tx("Edit Work Entry");
        clearManualEntryError();

        const startObj = new Date(log.startTimeISO);
        const endObj = new Date(log.endTimeISO);

        document.getElementById("mStartDate").value = localDateInputValue(startObj);
        document.getElementById("mStartTime").value = startObj
          .toTimeString()
          .substring(0, 5);
        document.getElementById("mEndDate").value = localDateInputValue(endObj);
        document.getElementById("mEndTime").value = endObj
          .toTimeString()
          .substring(0, 5);
        document.getElementById("mBreak").value = Math.round(
          log.breakMs / (1000 * 60),
        );
        document.getElementById("mRate").value =
          log.hourlyRate || getActiveRate();
        document.getElementById("mNotes").value = log.notes || "";
        wireManualEntryForm();
        updateManualEntrySummary();

        const modal = document.getElementById("manualEntryModal");
        modal.classList.remove("hidden");
        modal.classList.add("flex");
      }

      // A span this long is far more likely a typo (wrong AM/PM, wrong end
      // date) than a real single shift — flagged with a confirmation
      // instead of a hard block, since a legitimate long/split entry should
      // still be possible.
      const LONG_SHIFT_WARNING_MS = 24 * 60 * 60 * 1000;

      function handleManualSubmit(e) {
        e.preventDefault();
        clearManualEntryError();
        const breakInput = document.getElementById("mBreak");

        const startDateVal = document.getElementById("mStartDate").value;
        const startTimeVal = document.getElementById("mStartTime").value;
        const endDateVal = document.getElementById("mEndDate").value;
        const endTimeVal = document.getElementById("mEndTime").value;
        const breakMins =
          parseInt(document.getElementById("mBreak").value) || 0;
        const rateVal =
          parseFloat(document.getElementById("mRate").value) ||
          getActiveRate();
        const notesVal = document.getElementById("mNotes").value.trim();

        if (!startDateVal || !startTimeVal || !endDateVal || !endTimeVal)
          return;

        const startISO = new Date(
          `${startDateVal}T${startTimeVal}:00`,
        ).toISOString();
        const endISO = new Date(
          `${endDateVal}T${endTimeVal}:00`,
        ).toISOString();

        const startMs = new Date(startISO).getTime();
        const endMs = new Date(endISO).getTime();

        if (endMs <= startMs) {
          showManualEntryError(
            tx("End date/time must be after the start date/time."),
          );
          return;
        }

        const grossMs = endMs - startMs;

        // A break as long as the whole shift (or negative) is a typo, not a
        // real entry: it used to be saved silently as 0 hours (2026-12-16:
        // 09:16-11:30 with a 173-minute break, billed as 0h on invoice #20).
        const breakMinsTyped = parseInt(breakInput && breakInput.value);
        if (Number.isFinite(breakMinsTyped) && breakMinsTyped < 0) {
          setFieldError(breakInput, tx("Break can't be negative."));
          return;
        }
        if (breakMins * 60 * 1000 >= grossMs) {
          const shiftMins = Math.round(grossMs / 60000);
          setFieldError(
            breakInput,
            tx("Break ({n} min) must be shorter than the shift ({shift} min).", { n: breakMins, shift: shiftMins }),
          );
          return;
        }

        const projectIdForEntry = editingLogId
          ? (logs.find((l) => l.id === editingLogId) || {}).projectId || activeProjectId
          : activeProjectId;
        const overlap = findOverlappingLog(projectIdForEntry, startMs, endMs, editingLogId);
        if (overlap) {
          const fmt = (iso) => new Date(iso).toTimeString().substring(0, 5);
          showManualEntryError(
            tx("This overlaps your entry on {date} ({start}–{end}), so that time would be counted twice. To add forgotten work, edit that entry and raise its Work Time instead.", {
              date: overlap.date,
              start: fmt(overlap.startTimeISO),
              end: fmt(overlap.endTimeISO),
            }),
          );
          return;
        }

        if (grossMs > LONG_SHIFT_WARNING_MS) {
          const hours = (grossMs / (1000 * 60 * 60)).toFixed(1);
          if (
            !confirm(
              tx("This entry spans {n} hours, which is unusually long for a single shift. Save it anyway?", { n: hours }),
            )
          ) {
            return;
          }
        }

        const breakMs = breakMins * 60 * 1000;
        const netMs = Math.max(0, grossMs - breakMs);

        if (editingLogId) {
          const index = logs.findIndex((l) => l.id === editingLogId);
          if (index !== -1) {
            logs[index] = {
              ...logs[index],
              date: new Date(startISO).toLocaleDateString(),
              startTimeISO: startISO,
              endTimeISO: endISO,
              breakMs: breakMs,
              netDurationMs: netMs,
              hourlyRate: rateVal,
              notes: notesVal || "Manual Entry",
            };
            stampAndSync("logs", logs[index]);
            showInHistory("logs", logs[index]);
          }
        } else {
          const newLog = {
            id: Date.now(),
            projectId: activeProjectId,
            date: new Date(startISO).toLocaleDateString(),
            startTimeISO: startISO,
            endTimeISO: endISO,
            breakMs: breakMs,
            netDurationMs: netMs,
            hourlyRate: rateVal,
            notes: notesVal || "Manual Entry",
          };
          stampAndSync("logs", newLog);
          logs.unshift(newLog);
          showInHistory("logs", newLog);
        }

        consolidateDailyLogs();
        saveLogs();
        renderUI();
        toggleManualEntryModal();
      }

      // The trash buttons used to delete on a single click, right next to
      // the edit button (the 11/29 shift was removed that way 10 s after
      // clock-out). Same style as confirmDeleteProject(): name exactly what
      // goes, say it can't be undone. deleteLog()/deleteExpense() stay
      // unconfirmed for internal callers.
      function confirmDeleteLog(id) {
        const log = logs.find((l) => l.id === id);
        if (!log) return;
        const hours = (Number(log.netDurationMs) || 0) / (1000 * 60 * 60);
        const pay = logPay(log);
        const coverage = getInvoiceCoverage(log.projectId);
        const invoice = coverage.logs.get(id) || (coverage.partial.get(id) || {}).invoice;
        const fmt = (iso) => {
          const d = iso ? new Date(iso) : null;
          return d && !isNaN(d.getTime())
            ? appTime(d, { hour: "2-digit", minute: "2-digit" })
            : "?";
        };
        const confirmed = confirm(
          tx("Delete the time entry for {date}?", { date: log.date || tx("this day") }) + "\n\n" +
            tx("{start} – {end}, {n} hours (${pay}). This cannot be undone.", {
              start: fmt(log.startTimeISO),
              end: fmt(log.endTimeISO),
              n: hours.toFixed(2),
              pay: pay.toFixed(2),
            }) +
            (invoice
              ? "\n\n" + tx("It's already on invoice {number}, which stays as it is.", { number: `#${invoice.invoiceNumber}` })
              : ""),
        );
        if (!confirmed) return;
        deleteLog(id);
      }

      function confirmDeleteExpense(id) {
        const exp = expenses.find((e) => e.id === id);
        if (!exp) return;
        const confirmed = confirm(
          tx('Delete the expense "{title}"?', { title: exp.title || tx("Untitled") }) + "\n\n" +
            tx(
              exp.fileName
                ? "${amount} on {date}, including its attached receipt. This cannot be undone."
                : "${amount} on {date}. This cannot be undone.",
              { amount: (Number(exp.amount) || 0).toFixed(2), date: exp.date || tx("an unknown date") },
            ),
        );
        if (!confirmed) return;
        deleteExpense(id);
      }

      function deleteLog(id) {
        const record = logs.find((l) => l.id === id);
        if (record) {
          record.deletedAt = getMsTimestamp();
          // Deletion is just an upsert with deleted_at set (see
          // migrations/002_worklogpro_sync_rpc.sql's header comment) — the
          // actual push payload is this stamped record, not the
          // pendingDeletions entry below (that's local bookkeeping only).
          stampAndSync("logs", record);
          // Full snapshot (post-stampAndSync) rather than just {table, id,
          // deletedAt} — needed so reconcileLocalWithServer() (core/sync.js)
          // can rebuild and re-enqueue this deletion if the queued op is
          // lost before it pushes (e.g. signOut() clearing the queue); the
          // upsert_shift RPC has no separate delete-by-id form.
          pendingDeletions.push({
            table: "logs",
            id,
            deletedAt: record.deletedAt,
            synced: false,
            record: { ...record },
          });
        }
        logs = logs.filter((l) => l.id !== id);
        saveLogs();
        renderUI();
      }

      // Expenses Logic
      function toggleExpenseModal() {
        const modal = document.getElementById("expenseModal");
        const isOpening = modal.classList.contains("hidden");
        if (isOpening) {
          if (!requireActiveProject()) return;
          clearFieldError("eAmount");
          document.getElementById("expenseForm").reset();
          document.getElementById("eDate").value = localDateInputValue(new Date()); // local day, not UTC
        }
        modal.classList.toggle("hidden");
        modal.classList.toggle("flex");
      }

      // Storing a receipt takes a moment: a second tap on Save meanwhile
      // would add the expense twice.
      let _expenseSaving = false;

      function handleExpenseSubmit(e) {
        e.preventDefault();
        if (_expenseSaving) return;

        const dateVal = document.getElementById("eDate").value;
        const titleVal = document.getElementById("eTitle").value.trim();
        const amountVal =
          parseFloat(document.getElementById("eAmount").value) || 0;
        const categoryVal = document.getElementById("eCategory").value;
        const fileInput = document.getElementById("eFile");

        if (!dateVal || !titleVal) return;
        if (amountVal <= 0) {
          setFieldError(document.getElementById("eAmount"), tx("Enter an amount above 0."));
          return;
        }

        const newExpense = {
          id: Date.now(),
          projectId: activeProjectId,
          date: new Date(dateVal + "T00:00:00").toLocaleDateString(),
          title: titleVal,
          amount: amountVal,
          category: categoryVal,
          fileName: null,
          fileType: null,
          receiptId: null,
        };

        const finish = () => {
          _expenseSaving = false;
          stampAndSync("expenses", newExpense);
          expenses.unshift(newExpense);
          showInHistory("expenses", newExpense);
          saveExpenses();
          renderUI();
          // Closed by hand while the receipt was being stored: leave it so.
          if (!document.getElementById("expenseModal").classList.contains("hidden")) toggleExpenseModal();
        };

        if (fileInput.files && fileInput.files[0]) {
          const file = fileInput.files[0];
          newExpense.fileName = file.name;
          newExpense.fileType = file.type || null;
          // Receipt goes to IndexedDB (core/receipt-store.js), not into
          // wt_state. If IndexedDB can't take it, fall back to the old
          // data-URL-in-localStorage shape so the upload is never lost.
          const receiptId = generateUUID();
          _expenseSaving = true;
          putReceiptVerified(receiptId, file, file.name, file.type)
            .then(() => {
              newExpense.receiptId = receiptId;
              finish();
            })
            .catch((err) => {
              console.error("WorkLog Pro: receipt not stored in IndexedDB, keeping it in localStorage:", err);
              const reader = new FileReader();
              reader.onload = function (evt) {
                newExpense.fileData = evt.target.result;
                finish();
              };
              reader.onerror = () => {
                _expenseSaving = false;
                alert(tx("The receipt could not be read. The expense was not saved."));
              };
              reader.readAsDataURL(file);
            });
        } else {
          finish();
        }
      }

      function renderExpensesTable() {
        const tbody = document.getElementById("expensesTableBody");
        const emptyState = document.getElementById("emptyExpensesState");
        const activeExpenses = getActiveExpenses();

        emptyState.classList.toggle("hidden", activeExpenses.length > 0);

        renderHistory("expenses", tbody, activeExpenses, (item) => {
          const tr = document.createElement("tr");
          tr.className = "hover:bg-slate-50/80 transition";

          let fileButtonHtml =
            `<span class="text-slate-300 text-xs">${tx("No attachment")}</span>`;
          if (expenseHasReceipt(item)) {
            fileButtonHtml = `
                        <button onclick="viewAttachment(${item.id})" class="inline-flex items-center gap-1.5 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium rounded-lg border border-indigo-200 transition">
                            <i class="fa-solid fa-paperclip"></i> ${tx("View File")}
                        </button>
                    `;
          }

          tr.innerHTML = `
                    <td class="px-6 py-4 font-medium text-slate-800 whitespace-nowrap">${escapeHtml(item.date || "")}</td>
                    <td class="px-6 py-4 font-medium text-slate-700">${escapeHtml(item.title)}</td>
                    <td class="px-6 py-4"><span class="px-2.5 py-1 text-xs rounded-lg font-medium bg-slate-100 text-slate-600">${escapeHtml(tx(item.category))}</span></td>
                    <td class="px-6 py-4 font-semibold text-purple-600 whitespace-nowrap">$${(Number(item.amount) || 0).toFixed(2)}</td>
                    <td class="px-6 py-4 whitespace-nowrap">${fileButtonHtml}</td>
                    <td class="px-6 py-4 text-end whitespace-nowrap">
                        <button onclick="confirmDeleteExpense(${item.id})" class="text-slate-400 hover:text-rose-600 transition px-2 py-1" title="${tx("Delete Expense")}">
                            <i class="fa-solid fa-trash-can"></i>
                        </button>
                    </td>
                `;
          return tr;
        });
      }

      function deleteExpense(id) {
        const record = expenses.find((e) => e.id === id);
        if (record) {
          record.deletedAt = getMsTimestamp();
          stampAndSync("expenses", record);
          // Full snapshot — see deleteLog()'s comment for why. Minus the
          // receipt: the deletion push never needs it (see migrateV7ToV8()).
          const { fileData, ...snapshot } = record;
          pendingDeletions.push({
            table: "expenses",
            id,
            deletedAt: record.deletedAt,
            synced: false,
            record: snapshot,
          });
          discardReceipt(record.receiptId);
        }
        expenses = expenses.filter((e) => e.id !== id);
        saveExpenses();
        renderUI();
      }

      // Object URL for the receipt currently open in the viewer; revoked on
      // close so the Blob can be freed.
      let fileViewerObjectUrl = null;

      async function viewAttachment(id) {
        const item = expenses.find((e) => e.id === id);
        if (!expenseHasReceipt(item)) return;

        let src = item.fileData || null;
        let type = item.fileType;
        if (!src) {
          let entry = null;
          try {
            entry = await getReceipt(item.receiptId);
          } catch (err) {
            console.error("WorkLog Pro: couldn't open receipt:", err);
          }
          // Synced from another device and not opened here yet: download
          // it from the server (core/sync.js), which also keeps a copy.
          if ((!entry || !entry.blob) && typeof downloadReceipt === "function") {
            try {
              entry = await downloadReceipt(item);
            } catch (err) {
              console.error("WorkLog Pro: couldn't download receipt:", err);
              alert(tx("This receipt is on your other device. Couldn't download it right now; check your connection and try again."));
              return;
            }
          }
          if (!entry || !entry.blob) {
            alert(tx("This receipt file couldn't be found on this device."));
            return;
          }
          if (fileViewerObjectUrl) URL.revokeObjectURL(fileViewerObjectUrl);
          fileViewerObjectUrl = URL.createObjectURL(entry.blob);
          src = fileViewerObjectUrl;
          type = type || entry.type || entry.blob.type;
        }

        const modal = document.getElementById("fileViewerModal");
        const container = document.getElementById("fileViewerContent");
        const title = document.getElementById("fileViewerTitle");
        const downloadBtn = document.getElementById("fileDownloadBtn");

        title.textContent = tx("Receipt: {title} ({file})", { title: item.title, file: item.fileName || tx("Attachment") });
        downloadBtn.href = src;
        downloadBtn.download = item.fileName || "invoice_receipt";

        container.innerHTML = "";

        if (type && type.startsWith("image/")) {
          const img = document.createElement("img");
          img.src = src;
          img.className =
            "max-h-[60vh] max-w-full rounded-lg shadow-sm object-contain";
          container.appendChild(img);
        } else if (type === "application/pdf") {
          const embed = document.createElement("iframe");
          embed.src = src;
          embed.className =
            "w-full h-[60vh] rounded-lg border border-slate-200";
          container.appendChild(embed);
        } else {
          container.innerHTML = `
                    <div class="text-center p-6">
                        <i class="fa-solid fa-file-lines text-5xl text-indigo-400 mb-3"></i>
                        <p class="text-sm font-medium text-slate-700">${escapeHtml(item.fileName || tx("Document File"))}</p>
                        <p class="text-xs text-slate-400 mt-1">${tx("Preview not available directly for this file format.")}</p>
                    </div>
                `;
        }

        modal.classList.remove("hidden");
        modal.classList.add("flex");
      }

      function closeFileViewer() {
        const modal = document.getElementById("fileViewerModal");
        modal.classList.add("hidden");
        modal.classList.remove("flex");
        document.getElementById("fileViewerContent").innerHTML = "";
        if (fileViewerObjectUrl) {
          URL.revokeObjectURL(fileViewerObjectUrl);
          fileViewerObjectUrl = null;
        }
      }

      // Day key for matching an invoice line's date to a log's date. Both
      // normally come from toLocaleDateString() on the same device (e.g.
      // "11/21/2026"); pulled records and other locales are normalized so
      // "11/21/2026", "21.11.2026" and "2026-11-21" all agree.
      // Same reading as expenseDayKey() (core/sync.js): this device's own
      // day/month order, so a day-first Windows reads 15/12/2026 right.
      function invoiceDayKey(value) {
        const s = String(value || "").trim();
        return expenseDayKey(s) || s;
      }

      // Which invoice (if any) covers each of a project's shifts/expenses.
      // The single matching rule shared by Total Payout Due
      // (computeUnbilledPayout(), paid invoices only) and the Create
      // Invoice picker (loadInvoiceRecordsForRange(), every exported
      // invoice), so the two can never disagree about what an invoice
      // covers.
      //
      // Which invoices count:
      //  - never a deleted one (deletedAt set);
      //  - paidOnly: only paid ones;
      //  - otherwise every exported one, paid or not. Never-exported drafts
      //    (exported === false) don't count, so an abandoned draft can't
      //    hide items from the picker forever.
      //
      // Coverage, per invoice line:
      //  - work line with sourceLogSyncId (invoices saved since that field
      //    exists): covers exactly that log.
      //  - older work line without it: covers every log of that project on
      //    the line's date (invoices never recorded which log a line came
      //    from, only its date — after same-day merging there's one log
      //    per project per day anyway). Known ambiguity: a day billed
      //    mid-day counts as fully covered.
      //  - expense line with sourceExpenseSyncId: covers that expense.
      //  - older expense line: covers one not-yet-covered expense with the
      //    same title and amount. The auto-generated product line
      //    ("Services Rendered") and other manual lines match nothing.
      //
      // A shift can keep growing after it was billed: work later the same
      // day is merged into the same entry (consolidateDailyLogs()), or its
      // Work Time is raised by hand. Lines saved since 2026-12-24 record how
      // much of the shift they billed (sourceHours/sourceRate), so only that
      // part is covered and the rest is still owed ("partial" below).
      // Before, the whole day counted as covered and the extra hours were
      // never offered on an invoice nor shown as owed. Older lines can't
      // tell, so they still cover the whole entry.
      //
      // Returns { logs: Map(log.id -> invoice), expenses: Map(expense.id ->
      // invoice), partial: Map(log.id -> { invoice, billedHours, hours,
      // rate }) } — logs/expenses hold only fully covered records; partial
      // gives the hours still to bill and their rate. First matching invoice
      // (in invoices[] order) wins.
      const UNBILLED_REST_MIN_HOURS = 2 / 60; // re-saving an entry rounds its times to minutes

      function getInvoiceCoverage(projectId, { paidOnly = false } = {}) {
        const projectLogs = logs.filter((l) => l.projectId === projectId);
        const projectExpenses = expenses.filter((e) => e.projectId === projectId);
        const linesByLogSyncId = new Map();
        const dayOwner = new Map();
        const expenseSyncIdOwner = new Map();
        const legacyExpenseLines = [];

        invoices
          .filter(
            (inv) =>
              inv.projectId === projectId &&
              !inv.deletedAt &&
              (paidOnly ? inv.paid : inv.exported !== false),
          )
          .forEach((inv) => {
            (inv.lineItems || []).forEach((li) => {
              if (li.type === "work") {
                if (li.sourceLogSyncId) {
                  if (!linesByLogSyncId.has(li.sourceLogSyncId))
                    linesByLogSyncId.set(li.sourceLogSyncId, []);
                  linesByLogSyncId.get(li.sourceLogSyncId).push({ li, inv });
                } else if (li.date) {
                  const day = invoiceDayKey(li.date);
                  if (!dayOwner.has(day)) dayOwner.set(day, inv);
                }
              } else if (li.sourceExpenseSyncId) {
                if (!expenseSyncIdOwner.has(li.sourceExpenseSyncId))
                  expenseSyncIdOwner.set(li.sourceExpenseSyncId, inv);
              } else if (!li.isAutoGenerated) {
                legacyExpenseLines.push({ li, inv });
              }
            });
          });

        const coveredLogs = new Map();
        const partialLogs = new Map();
        projectLogs.forEach((l) => {
          // A billed session merged into a longer day keeps its own syncId
          // only in the merged entry's mergedSyncIds.
          const syncIds = new Set([l.syncId, ...(l.mergedSyncIds || [])].filter(Boolean));
          const lines = [...syncIds].flatMap((id) => linesByLogSyncId.get(id) || []);
          const dayInvoice = dayOwner.get(invoiceDayKey(l.date));
          if (dayInvoice || lines.some(({ li }) => !Number.isFinite(li.sourceHours))) {
            coveredLogs.set(l.id, lines.length ? lines[0].inv : dayInvoice);
            return;
          }
          if (lines.length === 0) return;
          const billedHours = lines.reduce((sum, { li }) => sum + li.sourceHours, 0);
          const hours = logHours(l) - billedHours;
          if (hours < UNBILLED_REST_MIN_HOURS) {
            coveredLogs.set(l.id, lines[0].inv);
            return;
          }
          // A merged entry has one average rate. If the billed part had
          // another one, the rest is what remains of the entry's pay.
          const logRate = Number(l.hourlyRate) || getProjectRate(projectId);
          const billedPay = lines.reduce((sum, { li }) => sum + li.sourceHours * (Number(li.sourceRate) || 0), 0);
          const sameRate = lines.every(({ li }) => Math.abs((Number(li.sourceRate) || 0) - logRate) < 0.005);
          const restRate = roundCents((logHours(l) * logRate - billedPay) / hours);
          partialLogs.set(l.id, {
            invoice: lines[0].inv,
            billedHours,
            hours,
            rate: sameRate || !(restRate > 0) ? logRate : restRate,
          });
        });

        const coveredExpenses = new Map();
        const usedLines = new Set();
        projectExpenses.forEach((e) => {
          if (e.syncId && expenseSyncIdOwner.has(e.syncId)) {
            coveredExpenses.set(e.id, expenseSyncIdOwner.get(e.syncId));
            return;
          }
          const idx = legacyExpenseLines.findIndex(
            ({ li }, i) =>
              !usedLines.has(i) &&
              String(li.description || "").trim() === String(e.title || "").trim() &&
              Math.abs((Number(li.amount) || 0) - (Number(e.amount) || 0)) < 0.005,
          );
          if (idx === -1) return;
          usedLines.add(idx);
          coveredExpenses.set(e.id, legacyExpenseLines[idx].inv);
        });

        return { logs: coveredLogs, expenses: coveredExpenses, partial: partialLogs };
      }

      // The hours of a shift that an invoice made now should bill: all of
      // it, or only what an earlier invoice left out.
      function billableLogTime(log, coverage) {
        const rest = coverage.partial.get(log.id);
        return rest
          ? { hours: rest.hours, rate: rest.rate }
          : { hours: logHours(log), rate: Number(log.hourlyRate) || getProjectRate(log.projectId) };
      }

      // What a shift still owes under the given coverage.
      function unbilledLogPay(log, coverage) {
        if (coverage.logs.has(log.id)) return 0;
        const { hours, rate } = billableLogTime(log, coverage);
        return roundCents(hours * rate);
      }

      // Which of a project's shifts/expenses no PAID invoice covers (Total
      // Payout Due). Matching rules: getInvoiceCoverage().
      // Returns { total, logs, expenses } — the records not (fully) covered.
      function computeUnbilledPayout(projectId) {
        const coverage = getInvoiceCoverage(projectId, { paidOnly: true });
        const unbilledLogs = logs.filter(
          (l) => l.projectId === projectId && !coverage.logs.has(l.id),
        );
        const unbilledExpenses = expenses.filter(
          (e) => e.projectId === projectId && !coverage.expenses.has(e.id),
        );

        let total = 0;
        unbilledLogs.forEach((l) => {
          total += unbilledLogPay(l, coverage);
        });
        unbilledExpenses.forEach((e) => {
          total += Number(e.amount) || 0;
        });
        return { total, logs: unbilledLogs, expenses: unbilledExpenses };
      }

      // Render summary statistics
      function renderStats() {
        let totalWorkedMs = 0;
        let totalWorkEarnings = 0;
        let totalExpenses = 0;

        getActiveLogs().forEach((log) => {
          totalWorkedMs += Number(log.netDurationMs) || 0;
          totalWorkEarnings += logPay(log);
        });

        getActiveExpenses().forEach((exp) => {
          totalExpenses += Number(exp.amount) || 0;
        });

        const totalWorkedHours = (totalWorkedMs / (1000 * 60 * 60)).toFixed(2);
        const grandTotalPayout = totalWorkEarnings + totalExpenses;

        // Total Payout Due = the shifts and expenses NOT covered by any paid
        // invoice (item-based) — see computeUnbilledPayout(). It used to be
        // "everything earned minus paid invoice totals", which went to
        // $0.00 (clamped) as soon as paid totals exceeded what's recorded:
        // product invoices store a doubled total, invoices bill manual
        // lines, and a log edited after invoicing changes the earned side
        // only. Work Earnings/Expenses above stay historical totals.
        const outstandingPayout = computeUnbilledPayout(activeProjectId).total;
        const displayedOutstanding = isNaN(outstandingPayout)
          ? 0
          : outstandingPayout;

        document.getElementById("statWorkedHours").textContent =
          tx("{n} hrs", { n: isNaN(totalWorkedHours) ? "0.00" : totalWorkedHours });
        document.getElementById("statEarnings").textContent =
          `$${(isNaN(totalWorkEarnings) ? 0 : totalWorkEarnings).toFixed(2)}`;
        document.getElementById("statExpenses").textContent =
          `$${(isNaN(totalExpenses) ? 0 : totalExpenses).toFixed(2)}`;
        document.getElementById("statTotalPayout").textContent =
          `$${displayedOutstanding.toFixed(2)}`;
      }

      function formatMs(ms, includeHours = true) {
        if (isNaN(ms) || ms === null || ms === undefined || ms < 0) {
          return includeHours ? "00:00:00" : "00:00";
        }
        const seconds = Math.floor((ms / 1000) % 60);
        const minutes = Math.floor((ms / (1000 * 60)) % 60);
        const hours = Math.floor(ms / (1000 * 60 * 60));

        const pad = (num) => String(num).padStart(2, "0");

        if (includeHours) {
          return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
        }
        return `${pad(minutes)}:${pad(seconds)}`;
      }

      function escapeHtml(str) {
        if (!str) return "";
        return str.replace(/[&<>"']/g, (match) => {
          const escapeMap = {
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;",
          };
          return escapeMap[match];
        });
      }
