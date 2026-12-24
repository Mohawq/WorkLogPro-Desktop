// core/shift-tracking.js — the live clock/timer/break mechanism only:
// clock in/out, break start/end/adjust, and the setInterval-driven display
// tick. Manual log-entry CRUD (add/edit/delete past shifts) lives in ui.js
// instead — see that file's header for why.

      // Update live header clock
      function updateClock() {
        const now = new Date();
        document.getElementById("liveClock").textContent =
          appTime(now, {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
        document.getElementById("liveDate").textContent =
          now.toLocaleDateString(appLocale(), {
            weekday: "long",
            month: "short",
            day: "numeric",
          });
      }

      // Live shift timer updates
      function startTimer() {
        if (timerInterval) clearInterval(timerInterval);
        updateTimerDisplay();
        timerInterval = setInterval(updateTimerDisplay, 1000);
      }

      function stopTimer() {
        if (timerInterval) clearInterval(timerInterval);
        document.getElementById("shiftTimer").textContent = tx("00h 00m 00s");
      }

      function updateTimerDisplay() {
        if (!currentShift) return;

        const now = Date.now();
        const startTime = getMsTimestamp(currentShift.startTime);
        const breakStart = currentShift.breakStart
          ? getMsTimestamp(currentShift.breakStart)
          : null;
        let accumulatedBreak = Number(currentShift.totalBreakMs) || 0;

        if (breakStart) {
          accumulatedBreak += now - breakStart;
        }

        const elapsedMs = Math.max(0, now - startTime - accumulatedBreak);
        const formatted = formatMs(elapsedMs);

        const activeDurationEl = document.getElementById("activeDuration");
        const shiftTimerEl = document.getElementById("shiftTimer");
        if (activeDurationEl) activeDurationEl.textContent = formatted;
        if (shiftTimerEl) shiftTimerEl.textContent = formatted;

        if (breakStart) {
          const breakDurationText =
            document.getElementById("breakDurationText");
          if (breakDurationText)
            // With hours from 1h on: mm:ss alone showed a forgotten 10h 36m
            // break as "36:00".
            breakDurationText.textContent = formatMs(
              accumulatedBreak,
              accumulatedBreak >= 60 * 60 * 1000,
            );
        }
      }

      // Shift notes. What's typed is saved with the running shift, so it
      // survives a restart, a reload or iOS closing the app, and shows on the
      // other devices. It used to exist only in the field until clock-out.
      const NOTES_SAVE_DELAY_MS = 800;
      let _notesSaveTimer = null;
      // syncId of the shift whose notes the field shows, null for text typed
      // before clocking in.
      let _notesFieldShiftId = null;

      function saveShiftNotes() {
        clearTimeout(_notesSaveTimer);
        if (!currentShift) return;
        const notes = document.getElementById("notesInput").value.trim();
        _notesFieldShiftId = currentShift.syncId;
        if (notes === (currentShift.notes || "")) return;
        currentShift.notes = notes;
        stampAndSync("logs", currentShift);
        saveShift();
      }

      function renderShiftNotes() {
        const input = document.getElementById("notesInput");
        if (!input.dataset.notesWired) {
          input.dataset.notesWired = "1";
          input.addEventListener("input", () => {
            clearTimeout(_notesSaveTimer);
            _notesSaveTimer = setTimeout(saveShiftNotes, NOTES_SAVE_DELAY_MS);
          });
          input.addEventListener("change", saveShiftNotes);
        }
        if (document.activeElement === input) return; // never while typing
        const shiftId = currentShift ? currentShift.syncId : null;
        if (_notesFieldShiftId && _notesFieldShiftId !== shiftId) {
          input.value = ""; // that shift ended or was replaced on another device
          _notesFieldShiftId = null;
        }
        const notes = (currentShift && currentShift.notes) || "";
        if (notes || (shiftId && _notesFieldShiftId === shiftId)) {
          input.value = notes;
          _notesFieldShiftId = shiftId;
        }
      }

      // Clock actions
      let _clockInPending = false;

      async function clockIn() {
        if (!requireActiveProject()) return;
        if (currentShift || _clockInPending) return; // double-tap guard

        // Signed in + online: a shift may already be running from another
        // device that this one hasn't heard about yet — adopt it rather
        // than starting a second, simultaneous one (core/sync.js's
        // adoptServerActiveShift(), bounded to 2s). Offline or signed out
        // it returns false immediately and this behaves exactly as before.
        _clockInPending = true;
        const clockInBtn = document.getElementById("clockInBtn");
        if (clockInBtn) clockInBtn.disabled = true;
        try {
          if (
            typeof adoptServerActiveShift === "function" &&
            (await adoptServerActiveShift())
          ) {
            renderUI();
            return;
          }
        } finally {
          _clockInPending = false;
        }
        // A realtime event may have delivered a running shift while the
        // check above was in flight.
        if (currentShift) {
          renderUI();
          return;
        }

        currentShift = {
          startTime: Date.now(),
          breakStart: null,
          totalBreakMs: 0,
          notes: document.getElementById("notesInput").value.trim(),
          projectId: activeProjectId,
        };
        stampAndSync("logs", currentShift);
        saveShift();
        renderUI();
      }

      function startBreak() {
        if (!currentShift || currentShift.breakStart) return;
        currentShift.breakStart = Date.now();
        stampAndSync("logs", currentShift);
        saveShift();
        renderUI();
      }

      // endedAtMs: when the break really ended, if it was forgotten
      // (core/reminders.js's stopTimerAt(), which validates it). Now if omitted.
      function endBreak(endedAtMs) {
        if (!currentShift || !currentShift.breakStart) return;
        const breakDuration = (endedAtMs || Date.now()) - currentShift.breakStart;
        currentShift.totalBreakMs =
          (Number(currentShift.totalBreakMs) || 0) + breakDuration;
        currentShift.breakStart = null;
        stampAndSync("logs", currentShift);
        saveShift();
        renderUI();
      }

      // Manually correct the active shift's break time, e.g. when the user
      // forgot to click "End Break". Overwrites the accumulated break total
      // and ends any break currently in progress, since specifying the true
      // total implies the break is over.
      function openEditActiveBreakModal() {
        if (!currentShift) return;

        const now = Date.now();
        let accumulatedBreak = Number(currentShift.totalBreakMs) || 0;
        if (currentShift.breakStart) {
          accumulatedBreak += now - getMsTimestamp(currentShift.breakStart);
        }

        const breakInput = document.getElementById("ebBreakMinutes");
        breakInput.value = Math.round(accumulatedBreak / (1000 * 60));
        // Remembered so saving only touches the break when it was changed:
        // moving just the start time must not end a break in progress.
        breakInput.dataset.initial = breakInput.value;
        const start = new Date(getMsTimestamp(currentShift.startTime));
        document.getElementById("ebStartDate").value = localDateInputValue(start);
        document.getElementById("ebStartTime").value = start.toTimeString().substring(0, 5);
        setFieldError(document.getElementById("ebStartTime"), "");
        setFieldError(breakInput, "");

        const modal = document.getElementById("editBreakModal");
        modal.classList.remove("hidden");
        modal.classList.add("flex");
      }

      function closeEditBreakModal() {
        const modal = document.getElementById("editBreakModal");
        modal.classList.add("hidden");
        modal.classList.remove("flex");
      }

      function saveActiveBreakEdit(event) {
        event.preventDefault();
        if (!currentShift) {
          closeEditBreakModal();
          return;
        }

        const breakInput = document.getElementById("ebBreakMinutes");
        const startTimeInput = document.getElementById("ebStartTime");
        setFieldError(startTimeInput, "");
        setFieldError(breakInput, "");

        const minutes = parseInt(breakInput.value);
        if (isNaN(minutes) || minutes < 0) {
          setFieldError(breakInput, tx("Enter a valid number of minutes."));
          return;
        }

        const now = Date.now();
        const sd = document.getElementById("ebStartDate").value;
        const st = startTimeInput.value;
        const oldStart = getMsTimestamp(currentShift.startTime);
        const typedStart = sd && st ? new Date(`${sd}T${st}:00`).getTime() : NaN;
        // An untouched start keeps its exact seconds (the inputs show minutes).
        const unchangedStart =
          new Date(oldStart).toTimeString().substring(0, 5) === st &&
          localDateInputValue(new Date(oldStart)) === sd;
        const newStart = unchangedStart ? oldStart : typedStart;
        if (!Number.isFinite(newStart) || newStart >= now) {
          setFieldError(startTimeInput, tx("The start must be before now."));
          return;
        }

        const breakChanged = breakInput.value !== breakInput.dataset.initial;
        let breakMs = Number(currentShift.totalBreakMs) || 0;
        if (breakChanged) {
          breakMs = minutes * 60 * 1000;
        } else if (currentShift.breakStart) {
          breakMs += now - getMsTimestamp(currentShift.breakStart);
        }
        if (breakMs >= now - newStart) {
          setFieldError(breakInput, tx("The break must be shorter than the shift so far."));
          return;
        }

        currentShift.startTime = newStart;
        if (breakChanged) {
          currentShift.totalBreakMs = minutes * 60 * 1000;
          currentShift.breakStart = null; // Correcting the total implies the break is now over
        }

        stampAndSync("logs", currentShift);
        saveShift();
        renderUI();
        closeEditBreakModal();
      }

      // endedAtMs: when the shift really ended, if the timer was left running
      // (core/reminders.js's stopTimerAt(), which validates it). Now if omitted.
      function clockOut(endedAtMs) {
        if (!currentShift) return;

        const now = endedAtMs || Date.now();
        const startTime = getMsTimestamp(currentShift.startTime);
        const breakStart = currentShift.breakStart
          ? getMsTimestamp(currentShift.breakStart)
          : null;
        let totalBreak = Number(currentShift.totalBreakMs) || 0;

        // A break that started after the real end never counted.
        if (breakStart && now > breakStart) {
          totalBreak += now - breakStart;
        }

        const grossDuration = now - startTime;
        const netDuration = Math.max(0, grossDuration - totalBreak);

        const newLog = {
          id: Date.now(),
          // Carries the same syncId currentShift already had (assigned by
          // stampAndSync() at clockIn) so the eventual push updates the
          // server's shifts row status active -> completed in place,
          // instead of stampAndSync minting a fresh syncId here and
          // leaving a duplicate "active" row stuck server-side forever.
          syncId: currentShift.syncId,
          projectId: currentShift.projectId || activeProjectId,
          date: new Date(startTime).toLocaleDateString(),
          startTimeISO: new Date(startTime).toISOString(),
          endTimeISO: new Date(now).toISOString(),
          breakMs: totalBreak,
          netDurationMs: netDuration,
          hourlyRate: getProjectRate(currentShift.projectId || activeProjectId),
          notes:
            document.getElementById("notesInput").value.trim() ||
            currentShift.notes ||
            "Normal Shift",
        };
        stampAndSync("logs", newLog);

        logs.unshift(newLog);
        currentShift = null;
        document.getElementById("notesInput").value = "";
        _notesFieldShiftId = null;

        consolidateDailyLogs();
        saveShift();
        saveLogs();
        renderUI();
      }

      // Consolidate multiple shift entries on the same date into one assembled daily shift.
      //
      // Runs over the FULL flat `logs` array (all projects), so the grouping
      // key must include projectId, not just the calendar date — otherwise
      // two different projects' shifts on the same day would get merged
      // into one entry, and rewriting `logs = consolidated` at the end would
      // silently destroy the project boundary (and any project not touched
      // by this call would still need to survive unchanged in the result).
      function consolidateDailyLogs() {
        if (!logs || logs.length === 0) return;

        const grouped = {};
        const groupOrder = [];

        logs.forEach((log) => {
          const startObj = new Date(log.startTimeISO || log.date);
          const dateKey = `${startObj.getFullYear()}-${String(startObj.getMonth() + 1).padStart(2, "0")}-${String(startObj.getDate()).padStart(2, "0")}`;
          const groupKey = `${log.projectId || ""}::${dateKey}`;

          if (!grouped[groupKey]) {
            grouped[groupKey] = [];
            groupOrder.push(groupKey);
          }
          grouped[groupKey].push(log);
        });

        const consolidated = groupOrder.map((groupKey) => {
          const group = grouped[groupKey];
          if (group.length === 1) {
            return group[0];
          }

          // Sync identity for the merged result: keep the oldest session's
          // id/syncId (smallest numeric id) rather than group[0] — logs
          // gets unshift()ed on every clockOut/manual entry, so group[0]
          // here is whichever session was added most recently, not
          // necessarily the one already reflected server-side.
          const canonical = group.reduce((a, b) => (a.id < b.id ? a : b));

          // Every discarded (non-canonical) member that already had a
          // syncId gets explicitly soft-deleted here — this used to be a
          // documented known gap ("the other session(s)' server rows are
          // left orphaned rather than cleaned up") that turned out to be
          // an active, confirmed money-affecting bug, not just a cosmetic
          // loose end: an orphaned row that's never deleted can get
          // pulled back down on a LATER sync cycle (its syncId no longer
          // matches anything in local logs[], so applyShiftRow() adds it
          // as a brand-new entry), and the NEXT consolidateDailyLogs()
          // pass silently sums its hours into this same group's total a
          // second time — the exact mechanism confirmed via fresh
          // reproduction (3h+4h genuine total inflating to 11h after one
          // re-pull-and-remerge cycle). Explicitly deleting the discarded
          // rows' server side here closes the loop at its source, instead
          // of only guarding against the symptom downstream.
          group.forEach((item) => {
            if (item === canonical || !item.syncId) return;
            item.deletedAt = getMsTimestamp();
            stampAndSync("logs", item);
            pendingDeletions.push({
              table: "logs",
              id: item.id,
              deletedAt: item.deletedAt,
              synced: false,
              record: { ...item },
            });
          });

          const projectId = group[0].projectId;
          const fallbackRate = getProjectRate(projectId) || hourlyRate || 0;

          let minStartMs = Infinity;
          let maxEndMs = -Infinity;
          let totalNetMs = 0;
          let totalEarnings = 0;
          const notesArr = [];
          // Every real session's syncId this merged record's total
          // represents — a group member that's ITSELF a previous merge
          // already carries its own mergedSyncIds, so that gets unioned
          // in rather than just recording the nested merge's own syncId
          // (which would silently forget which raw sessions it already
          // absorbed). Consulted by applyShiftRow() (core/sync.js) to
          // recognize a re-pulled orphan whose hours are already counted
          // here, instead of quietly summing them in a second time.
          const mergedSyncIds = [];
          const addMergedSyncId = (sid) => {
            if (sid && !mergedSyncIds.includes(sid)) mergedSyncIds.push(sid);
          };

          group.forEach((item) => {
            if (Array.isArray(item.mergedSyncIds) && item.mergedSyncIds.length > 0) {
              item.mergedSyncIds.forEach(addMergedSyncId);
            } else {
              addMergedSyncId(item.syncId);
            }
            const s = new Date(item.startTimeISO).getTime();
            const e = new Date(item.endTimeISO).getTime();
            // Number.isFinite() guards, not a bare comparison — NaN < x and
            // NaN > x are both always false, so a malformed startTimeISO/
            // endTimeISO (e.g. from an old importData() restore, which
            // skips normalizeLogs() entirely) would otherwise silently
            // leave minStartMs/maxEndMs stuck at their Infinity/-Infinity
            // sentinels if EVERY item in the group has an invalid date.
            // new Date(Infinity).toISOString() below then throws a
            // RangeError, which — when this runs during loadStoredData()
            // — aborts that whole synchronous load past this point,
            // including projects[] not having been read yet on an older
            // build that read it later. See CLAUDE.md section 4H.
            if (Number.isFinite(s) && s < minStartMs) minStartMs = s;
            if (Number.isFinite(e) && e > maxEndMs) maxEndMs = e;

            const net = Number(item.netDurationMs) || 0;
            totalNetMs += net;

            const rate = Number(item.hourlyRate) || fallbackRate;
            totalEarnings += (net / (1000 * 60 * 60)) * rate;

            if (
              item.notes &&
              item.notes.trim() &&
              !notesArr.includes(item.notes.trim())
            ) {
              notesArr.push(item.notes.trim());
            }
          });

          if (!Number.isFinite(minStartMs) || !Number.isFinite(maxEndMs)) {
            console.error(
              `WorkLog Pro: consolidateDailyLogs() found a same-day group (key "${groupKey}") where every session has an invalid start/end time — falling back to "now" for the merged entry instead of throwing.`,
            );
            const now = Date.now();
            if (!Number.isFinite(minStartMs)) minStartMs = now;
            if (!Number.isFinite(maxEndMs)) maxEndMs = now;
          }

          const spanMs = Math.max(0, maxEndMs - minStartMs);
          const breakMs = Math.max(0, spanMs - totalNetMs);

          const totalNetHours = totalNetMs / (1000 * 60 * 60);
          const effectiveRate =
            totalNetHours > 0
              ? totalEarnings / totalNetHours
              : group[0].hourlyRate || fallbackRate;

          const sampleStart = new Date(minStartMs);

          const merged = {
            id: canonical.id,
            syncId: canonical.syncId,
            projectId: projectId,
            date: sampleStart.toLocaleDateString(),
            startTimeISO: new Date(minStartMs).toISOString(),
            endTimeISO: new Date(maxEndMs).toISOString(),
            breakMs: breakMs,
            netDurationMs: totalNetMs,
            hourlyRate: parseFloat(effectiveRate.toFixed(2)),
            notes:
              notesArr.length > 0
                ? notesArr.join(" | ")
                : `${group.length} shifts merged`,
            sessionCount: group.length,
            mergedSyncIds,
          };
          // The merge itself changes what this record represents (totals,
          // session count), so it needs its own sync push — reuses
          // canonical's syncId if it had one, mints one if not.
          stampAndSync("logs", merged);
          return merged;
        });

        logs = consolidated;
      }

