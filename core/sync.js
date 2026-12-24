// core/sync.js — push/pull/realtime sync logic. Since backend-adapter
// phase 3 it never touches the Supabase client: every server call goes
// through window.backend (core/backend-supabase.js today), and server
// errors arrive as BackendError kinds, not Postgres/PostgREST codes. Rows
// in and out are the snake_case wire rows of the backend contract.
// core/sync-queue.js knows nothing about the server; this file reads its
// queue and pushes/pulls against the tables and upserts defined in
// migrations/001_worklogpro_schema.sql and
// migrations/002_worklogpro_sync_rpc.sql — treated here as a fixed,
// already-applied contract, not re-derived.
//
// Three gaps between the local wt_state shape and that schema, resolved
// here rather than by touching the (already-applied) migrations:
//   1. Local record ids (Date.now() numbers, or generateId()'s
//      timestamp-random strings) are not uuids, but every table's primary
//      key is. Every synced record gets a separate `syncId` (a real uuid,
//      see generateUUID() in state.js) assigned once by stampAndSync() and
//      left untouched after — `id` keeps meaning what it always has
//      locally (DOM lookups, onclick handlers, array filters).
//   2. shifts.project_id / expenses.project_id / invoices.project_id are
//      uuid FKs against projects.id — but locally a record only knows the
//      other project's local `id`. resolveProjectSyncId()/
//      resolveLocalProjectId() translate between the two schemes on every
//      push/pull.
//   3. invoices has no clientDetails/dateIssued columns, and expenses has
//      no attachment columns. clientDetails/dateIssued/businessName-at-
//      creation-time are folded into the existing line_items jsonb
//      column's `meta` key (see invoiceToParams/applyInvoiceRow) so they
//      still round-trip; a receipt attachment (core/receipt-store.js) has
//      nowhere to go server-side at all and simply stays device-local — see
//      applyExpenseRow's comment.

// The backend (window.backend, defined in core/backend-supabase.js, loaded
// just before this file) owns the server connection. See that file's
// header for the server contract any backend must meet.
function backendReady() {
  return !!(
    typeof window !== "undefined" &&
    window.backend &&
    window.backend.isConfigured()
  );
}

function msToISO(ms) {
  if (ms === null || ms === undefined) return null;
  return new Date(ms).toISOString();
}

function resolveProjectSyncId(localProjectId) {
  if (localProjectId === null || localProjectId === undefined) return null;
  const project = projects.find((p) => p.id === localProjectId);
  if (project) return project.syncId || null;
  // deleteProject() removes the project from projects[] before its
  // children's deletion ops push — its pendingDeletions snapshot still
  // knows the server id, so those deletions don't get stuck forever.
  const deleted = pendingDeletions.find(
    (pd) => pd.table === "projects" && pd.id === localProjectId && pd.record,
  );
  return deleted ? deleted.record.syncId || null : null;
}

// The server project id a shift/expense/invoice push should carry, or null
// if it can't be determined. record.projectSyncId is a hint set only on
// synthetic records built straight from a server row (applyShiftRow()'s
// absorbed-orphan re-delete), where the row's own project_id is known even
// if that project never reached this device.
function projectSyncIdForPush(record) {
  return record.projectSyncId || resolveProjectSyncId(record.projectId);
}

// The copy of a shift/expense/invoice that goes into the push queue also
// carries its project's server id (projectSyncId), read when it's queued.
// Called by enqueueSyncOp() (core/sync-queue.js). Only the queued copy
// gets it, never the wt_state record, so there's no schema change.
// Why: a local project id isn't stable. On 2026-12-18 the desktop started
// with an empty localStorage and rebuilt everything from the server, so
// every project got a new local id. The queue (IndexedDB) survived, and
// its two ops still named the old local id, so they were "deferred"
// forever ("2 changes waiting to sync"). The server id never changes.
function queuedRecordFor(table, record) {
  if (table !== "shifts" && table !== "expenses" && table !== "invoices") return record;
  if (!record || record.projectSyncId) return record;
  const projectSyncId = resolveProjectSyncId(record.projectId);
  return projectSyncId ? { ...record, projectSyncId } : record;
}

function resolveLocalProjectId(projectSyncId) {
  const project = projects.find((p) => p.syncId === projectSyncId);
  return project ? project.id : null;
}

function localTableNameFor(serverTable) {
  return serverTable === "shifts" ? "logs" : serverTable;
}

// Local ids for records synthesized from a pulled row must stay plain
// numbers, matching the Date.now()-based scheme every existing onclick
// handler / Number(checkbox.value) comparison in ui.js and invoicing.js
// already assumes (unlike projects, whose local id is already a string —
// generateId() is fine there). A bare Date.now() risks colliding when a
// pull applies many rows inside one tight loop, so each id is above the last.
let _lastPullId = 0;
function nextLocalNumericId() {
  _lastPullId = Math.max(Date.now(), _lastPullId + 1);
  return _lastPullId;
}

// expense.date is stored via toLocaleDateString() with no parallel ISO
// field (unlike logs' startTimeISO) — a locale-dependent, genuinely
// ambiguous format (this predates sync; not something this task's scope
// covers fixing). Best-effort parse for the server's `date` column, with a
// same-device round trip being the common case this actually needs to
// work for.
//
// Always the LOCAL calendar day (fixed 2026-12-21). It used toISOString(),
// i.e. the UTC day: in Berlin "12/15/2026" (local midnight) became
// "2026-12-14", and the pull side read "2026-12-14" as UTC midnight, so an
// expense moved one day earlier on every round trip between devices.
// "21.12.2026" (de-DE) used to fall through to today's date.
function expenseDateToISO(localeDateStr) {
  const key = expenseDayKey(localeDateStr);
  if (key) return key;
  try {
    const parsed = new Date(localeDateStr);
    if (!isNaN(parsed.getTime())) return localDayKey(parsed);
  } catch (e) {}
  return localDayKey(new Date());
}

function localDayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// The order this device's toLocaleDateString() writes day, month and
// year in, e.g. "mdy" (en-US 12/15/2026), "dmy" (en-GB 15/12/2026, de-DE
// 15.12.2026), "ymd". expenses[].date is written by this same device's
// toLocaleDateString() (pulled rows are re-formatted locally too), so this
// is the order to read "/" dates in. A fixed month-first reading turned
// 15/12/2026 into the impossible "2026-15-12" on a day-first Windows.
let _localeDateOrder = null;
function localeDateOrder() {
  if (_localeDateOrder) return _localeDateOrder;
  let order = "mdy";
  try {
    const parts = new Intl.DateTimeFormat().formatToParts(new Date(2026, 11, 15));
    const found = parts
      .filter((p) => p.type === "day" || p.type === "month" || p.type === "year")
      .map((p) => p.type[0])
      .join("");
    if (found.length === 3) order = found;
  } catch (e) {}
  _localeDateOrder = order;
  return order;
}

function validDayKey(y, mo, d) {
  if (!(y >= 1000 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// A stored expense/log date ("12/15/2026", "15/12/2026", "15.12.2026",
// "2026-12-15...") -> "YYYY-MM-DD", read in this device's own order
// (`order` is only passed by tests). If that order gives an impossible
// date, the other day/month order is tried. null when nothing fits.
function expenseDayKey(value, order) {
  // Bidi marks: Arabic locales write "15\u200f/12\u200f/2026".
  const s = String(value || "").replace(/[\u200e\u200f\u061c]/g, "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return validDayKey(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,4})[\/.\-](\d{1,2})[\/.\-](\d{1,4})\.?$/);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3])];
  let ord = order || localeDateOrder();
  if (m[1].length === 4) ord = "ymd";
  else if (m[3].length !== 4) return null;
  else if (ord[0] === "y") ord = s.includes(".") ? "dmy" : "mdy";
  const pick = (o) => ({ y: nums[o.indexOf("y")], mo: nums[o.indexOf("m")], d: nums[o.indexOf("d")] });
  const a = pick(ord);
  const swapped = ord.replace("m", "x").replace("d", "m").replace("x", "d");
  const b = pick(swapped);
  return validDayKey(a.y, a.mo, a.d) || validDayKey(b.y, b.mo, b.d);
}

// A server `date` ("YYYY-MM-DD") as a local Date at midnight of that day.
function serverDayToLocalDate(value) {
  const key = expenseDayKey(value);
  if (key) return new Date(`${key}T00:00:00`);
  return new Date(value);
}

// ---------------------------------------------------------------------
// Per-table param builders (local record -> RPC params) and row appliers
// (pulled server row -> local record), keyed by SERVER table name.
// ---------------------------------------------------------------------

function projectToParams(record) {
  return {
    id: record.syncId,
    name: record.name,
    hourly_rate: Number(record.hourlyRate) || 0,
    created_at: record.createdAt || null,
    updated_at: msToISO(record.updatedAt),
    deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
  };
}

// Every apply*Row() below returns true when it actually changed local
// state, false when the row was a no-op (LWW-stale, already gone, an echo
// of this device's own push) — lets realtime/pull callers skip a
// persistState()/renderUI() for the common echo case.
// Set when another device deleted the project this one is showing and there
// isn't exactly one left to switch to; see pickProjectIfDeleted().
let _pickProjectAfterSync = false;

function pickProjectIfDeleted() {
  if (!_pickProjectAfterSync) return;
  _pickProjectAfterSync = false;
  if (!activeProjectId && typeof initProjectFlow === "function") initProjectFlow();
}

function applyProjectRow(row) {
  const rowUpdated = getMsTimestamp(row.updated_at);
  const idx = projects.findIndex((p) => p.syncId === row.id);

  if (row.deleted_at) {
    if (idx === -1) return false;
    const [gone] = projects.splice(idx, 1);
    if (gone.id === activeProjectId) {
      // Staying on a deleted project would tag new records with an id no
      // server project has, so they'd never sync.
      activeProjectId = projects.length === 1 ? projects[0].id : null;
      _pickProjectAfterSync = !activeProjectId;
    }
    return true;
  }
  if (idx !== -1 && rowUpdated <= (projects[idx].updatedAt || 0)) return false;

  const merged = {
    id: idx !== -1 ? projects[idx].id : generateId(),
    syncId: row.id,
    name: row.name,
    hourlyRate: Number(row.hourly_rate) || 0,
    createdAt: row.created_at,
    updatedAt: rowUpdated,
    lastProductInvoiceDescription:
      idx !== -1 ? projects[idx].lastProductInvoiceDescription : undefined,
  };
  if (idx !== -1) projects[idx] = merged;
  else projects.push(merged);
  return true;
}

// currentShift ({startTime, breakStart, totalBreakMs, ...}) and a
// completed logs[] entry ({startTimeISO, endTimeISO, breakMs, ...}) are
// different local shapes for the same server table — status distinguishes
// them server-side; presence of startTimeISO distinguishes them here.
function shiftToParams(record) {
  const isActive = record.startTimeISO === undefined;
  return {
    id: record.syncId,
    project_id: projectSyncIdForPush(record),
    status: isActive ? "active" : "completed",
    clock_in: isActive ? msToISO(record.startTime) : record.startTimeISO,
    clock_out: isActive ? null : record.endTimeISO,
    break_start:
      isActive && record.breakStart ? msToISO(record.breakStart) : null,
    total_break_ms: isActive
      ? Number(record.totalBreakMs) || 0
      : Number(record.breakMs) || 0,
    notes: record.notes || null,
    created_at: isActive ? msToISO(record.startTime) : record.startTimeISO,
    updated_at: msToISO(record.updatedAt),
    deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
    // The rate a completed shift was actually billed at, preserved as its
    // own column rather than re-derived from the project's rate at pull
    // time (see applyShiftRow()'s comment for why that silently corrupted
    // history whenever a rate ever changed). Not meaningful for an
    // in-progress shift — clockOut() reuses this same syncId for the
    // completed row, which pushes the real rate right after.
    hourly_rate: isActive ? null : Number(record.hourlyRate) || 0,
  };
}

function shiftRowToActiveShift(row) {
  return {
    syncId: row.id,
    projectId: resolveLocalProjectId(row.project_id),
    startTime: getMsTimestamp(row.clock_in),
    breakStart: row.break_start ? getMsTimestamp(row.break_start) : null,
    totalBreakMs: Number(row.total_break_ms) || 0,
    notes: row.notes || "",
    updatedAt: getMsTimestamp(row.updated_at),
  };
}

function isSyncIdAbsorbedIntoMerge(syncId) {
  return logs.some(
    (l) => Array.isArray(l.mergedSyncIds) && l.mergedSyncIds.includes(syncId),
  );
}

// Two devices both clocked in (typically while one was offline) — two
// different `status: 'active'` rows exist. Only one can be currentShift
// (an in-progress shift belongs to exactly one project, and the UI has one
// timer). The newer updatedAt wins (caller decides); the loser is NOT
// silently dropped — it's recorded here as an UNVERIFIED shifts conflict,
// with enough data to re-enter it by hand. verifyShiftConflicts() then
// checks the loser's CURRENT server state before doing anything
// destructive: if it was actually already clocked out/deleted (this was
// just an out-of-order delivery, not a real double clock-in), the entry is
// dropped and the completed row applied normally; only a loser that's
// still genuinely active gets soft-deleted server-side and shown to the
// user. Without that check, an out-of-order pull could delete a
// legitimately completed shift.
function recordActiveShiftConflict(loser, winner) {
  if (!loser || !loser.syncId || hasSyncConflict("shifts", loser.syncId)) {
    return false;
  }
  console.warn(
    "WorkLog Pro: two active shifts detected (both devices clocked in) — keeping the most recently updated one, the other is held for review in syncConflicts:",
    { kept: winner && winner.syncId, discarded: loser.syncId },
  );
  syncConflicts.push({
    table: "shifts",
    id: loser.syncId,
    detectedAt: getMsTimestamp(),
    verified: false,
    keptSyncId: winner ? winner.syncId : null,
    shift: {
      projectId: loser.projectId || null,
      startTime: loser.startTime,
      breakStart: loser.breakStart || null,
      totalBreakMs: Number(loser.totalBreakMs) || 0,
      notes: loser.notes || "",
    },
  });
  return true;
}

// A remote active shift whose clock-in is older than this is never adopted
// as the running shift automatically. A real shift doesn't run for a day;
// one that "does" is a leftover (a lost local clock-out, an abandoned
// device, an old queued push finally landing). Adopting it silently is
// what produced the 1181-hour running shift on 2026-12-02. It's surfaced
// in Sync Conflicts instead, with Resume / Discard.
const STALE_ACTIVE_SHIFT_MS = 24 * 60 * 60 * 1000;

function isStaleActiveShiftRow(row) {
  const clockIn = Date.parse(row && row.clock_in);
  return (
    Number.isFinite(clockIn) && getMsTimestamp() - clockIn > STALE_ACTIVE_SHIFT_MS
  );
}

// Every soft-delete of a shift this file issues (a set-aside double
// clock-in, a discarded stale shift, a discarded server-side blocker)
// pushes the row as COMPLETED + deleted, not active + deleted. A deleted
// row's other columns don't matter to anyone (receivers just remove it),
// but a row left with status 'active' can keep tripping the server's
// one-active-shift-per-user unique index if that index doesn't exclude
// deleted rows. clock_out = clock_in keeps it a zero-length shift.
function buildShiftTombstone(syncId, shift, deletedAt) {
  const s = shift || {};
  const startISO = msToISO(getMsTimestamp(s.startTime));
  return {
    id: syncId,
    syncId,
    projectId: s.projectId || null,
    startTimeISO: startISO,
    endTimeISO: startISO,
    breakMs: 0,
    netDurationMs: 0,
    hourlyRate: null,
    notes: s.notes || "",
    deletedAt,
  };
}

function softDeleteShiftBySyncId(syncId, shift) {
  const now = getMsTimestamp();
  const tombstone = buildShiftTombstone(syncId, shift, now);
  stampAndSync("logs", tombstone);
  pendingDeletions = pendingDeletions.filter(
    (pd) => !(pd.table === "logs" && pd.record && pd.record.syncId === syncId),
  );
  pendingDeletions.push({
    table: "logs",
    id: syncId,
    deletedAt: tombstone.deletedAt,
    synced: false,
    record: { ...tombstone },
  });
}

function shiftSnapshot(shift) {
  return {
    projectId: shift.projectId || null,
    startTime: shift.startTime,
    breakStart: shift.breakStart || null,
    totalBreakMs: Number(shift.totalBreakMs) || 0,
    notes: shift.notes || "",
  };
}

// kind "stale": a remote active shift older than STALE_ACTIVE_SHIFT_MS
// that this device refused to adopt. Verified from the start (nothing to
// look up: it IS active on the server, that's how it got here).
function recordStaleShiftConflict(incoming) {
  if (!incoming || !incoming.syncId || hasSyncConflict("shifts", incoming.syncId)) {
    return false;
  }
  console.warn(
    "WorkLog Pro: not adopting a remote running shift that started more than 24h ago — listed in Sync Conflicts instead:",
    incoming.syncId,
  );
  syncConflicts.push({
    table: "shifts",
    kind: "stale",
    id: incoming.syncId,
    detectedAt: getMsTimestamp(),
    verified: true,
    shift: shiftSnapshot(incoming),
  });
  return true;
}

function applyShiftRow(row) {
  const rowUpdated = getMsTimestamp(row.updated_at);
  // A stale-shift or server-blocker conflict about this row is moot once
  // the row is no longer an active shift (another device clocked it out
  // or discarded it).
  if (row.deleted_at || row.status !== "active") {
    const before = syncConflicts.length;
    const unblocked = syncConflicts.filter(
      (c) =>
        c.table === "shifts" &&
        c.kind === "server-active" &&
        c.otherId === row.id,
    );
    syncConflicts = syncConflicts.filter(
      (c) =>
        !(
          c.table === "shifts" &&
          ((c.kind === "stale" && c.id === row.id) ||
            (c.kind === "server-active" && c.otherId === row.id))
        ),
    );
    requeueUnblockedRunningShift(unblocked);
    if (syncConflicts.length !== before) {
      applyShiftRowCore(row, rowUpdated);
      return true;
    }
  }
  return applyShiftRowCore(row, rowUpdated);
}

// A "server-active" conflict means this device's running shift was never
// pushed: the server refused it while another active row was in the way,
// and the op was removed from the queue. Once that blocker is gone
// (completed or deleted — by another device, by "Discard the server's
// shift", or by this device's own double clock-in handling), push the
// running shift again. Without this, after a double clock-in the winning
// shift stayed off the server until clock-out, so no other device saw a
// running shift (found by tests/two-device-sync.test.js, 2026-12-17).
// Only ever the shift that is STILL this device's currentShift, so a
// stale or discarded shift can't come back (see the 2026-12-02 incident
// in pushOneOp()). Queued as-is, without restamping updatedAt.
function requeueUnblockedRunningShift(unblockedConflicts) {
  if (!currentShift || !currentShift.syncId) return;
  if (!unblockedConflicts.some((c) => c.id === currentShift.syncId)) return;
  enqueueSyncOp("shifts", currentShift).then(() => scheduleSync());
}

function applyShiftRowCore(row, rowUpdated) {
  const localProjectId = resolveLocalProjectId(row.project_id);
  const matchesCurrentShift = !!(
    currentShift && currentShift.syncId === row.id
  );
  const logIdx = logs.findIndex((l) => l.syncId === row.id);

  if (row.deleted_at) {
    if (matchesCurrentShift) currentShift = null;
    if (logIdx !== -1) logs.splice(logIdx, 1);
    return matchesCurrentShift || logIdx !== -1;
  }

  const localUpdated = matchesCurrentShift
    ? currentShift.updatedAt || 0
    : logIdx !== -1
      ? logs[logIdx].updatedAt || 0
      : 0;
  if ((matchesCurrentShift || logIdx !== -1) && rowUpdated <= localUpdated)
    return false;

  if (row.status === "active") {
    // A session already folded into a same-day merge on this device — its
    // hours live in that merged log now. Adopting it as currentShift would
    // resurrect a shift that's already been clocked out (this is exactly
    // what a late realtime echo of the original clock-in looks like).
    if (logIdx === -1 && isSyncIdAbsorbedIntoMerge(row.id)) return false;

    const incoming = shiftRowToActiveShift(row);

    // Never silently adopt a shift that's been "running" for over a day
    // (see STALE_ACTIVE_SHIFT_MS). Updates to the shift this device is
    // already running are still applied — that one is ours.
    if (!matchesCurrentShift && isStaleActiveShiftRow(row)) {
      return recordStaleShiftConflict(incoming);
    }

    // A DIFFERENT local currentShift already exists (two devices both
    // think they clocked in) — LWW picks the winner, the loser is held
    // for verification instead of vanishing (see
    // recordActiveShiftConflict()).
    if (currentShift && currentShift.syncId !== row.id) {
      if (rowUpdated <= (currentShift.updatedAt || 0)) {
        // true only if syncConflicts actually gained an entry (a repeat
        // pull of the same losing row is a no-op)
        return recordActiveShiftConflict(incoming, currentShift);
      }
      recordActiveShiftConflict({ ...currentShift }, incoming);
    }
    // Was completed locally but the server says active again (a pulled
    // edit reopening it, or this device's own earlier completion hasn't
    // reached the server yet) — trust the newer server row (LWW already
    // confirmed above).
    if (logIdx !== -1) logs.splice(logIdx, 1);
    currentShift = incoming;
    // A shift this device had listed as "discarded" is running again
    // (another device chose "Keep this one instead") — its conflict entry
    // no longer describes reality. Caller persists.
    syncConflicts = syncConflicts.filter(
      (c) => !(c.table === "shifts" && c.id === row.id),
    );
    // Land the app in the shift's project, not just adopt the shift data —
    // an active shift pulled from another device (or adopted after a push
    // conflict via pushOneOp()'s "adopted-server" path) should open
    // straight into its project's timer. initProjectFlow() skips the
    // picker whenever currentShift is set, so this is what makes that land
    // on the right project.
    if (localProjectId) activeProjectId = localProjectId;
    return true;
  } else {
    // Remote clock-out of the shift this device is showing as running.
    // Deliberately does NOT run consolidateDailyLogs() here: the device
    // that clocked out already ran it and pushed the merged row + the
    // soft-deletes of the absorbed sessions, which arrive as their own
    // rows. Merging again on the receiving side would race that — the
    // canonical session is chosen by smallest LOCAL numeric id, and
    // pulled rows get fresh local ids, so two devices could each pick a
    // different canonical row and soft-delete the other's, losing both.
    if (matchesCurrentShift) currentShift = null;

    // Defense-in-depth against the orphaned-duplicate sync gap (see
    // consolidateDailyLogs()'s cleanup at merge time — the primary fix,
    // which stops this from happening going forward). This branch only
    // matters for a row that predates that fix, or slips through some
    // other race: logIdx === -1 means this syncId isn't tracked by any
    // local record on its own, but if it's already listed inside some
    // OTHER record's mergedSyncIds, its hours are already counted there
    // — accepting it as a new entry would double-count them the next
    // time consolidateDailyLogs() runs (confirmed via fresh reproduction:
    // a genuine 3h+4h/7h total silently inflated to 11h after exactly
    // this kind of re-pull). Re-push its deletion instead of adding it
    // locally, so the server stops offering it up on future pulls too.
    if (logIdx === -1 && isSyncIdAbsorbedIntoMerge(row.id)) {
      enqueueSyncOp("shifts", {
        syncId: row.id,
        projectId: localProjectId,
        projectSyncId: row.project_id, // see projectSyncIdForPush()
        startTimeISO: row.clock_in,
        endTimeISO: row.clock_out,
        breakMs: Number(row.total_break_ms) || 0,
        notes: row.notes || "",
        deletedAt: rowUpdated + 1,
        updatedAt: rowUpdated + 1,
      }).then(() => scheduleSync());
      return matchesCurrentShift;
    }

    const clockInMs = getMsTimestamp(row.clock_in);
    const clockOutMs = getMsTimestamp(row.clock_out);
    const breakMs = Number(row.total_break_ms) || 0;
    const merged = {
      id: logIdx !== -1 ? logs[logIdx].id : nextLocalNumericId(),
      syncId: row.id,
      projectId: localProjectId,
      date: new Date(clockInMs).toLocaleDateString(),
      startTimeISO: row.clock_in,
      endTimeISO: row.clock_out,
      breakMs,
      netDurationMs: Math.max(0, clockOutMs - clockInMs - breakMs),
      // Prefer the rate this specific shift was actually billed at
      // (row.hourly_rate, now a real column) over the project's CURRENT
      // rate — falling back to the latter only for a row pushed before
      // this column existed (hourly_rate is null there). Unconditionally
      // using getProjectRate() here used to silently overwrite a shift's
      // true historical rate with whatever the project charges today on
      // every single pull, corrupting already-correct local data the
      // moment a project's rate ever changed and ANY row synced again.
      hourlyRate:
        row.hourly_rate != null
          ? Number(row.hourly_rate)
          : getProjectRate(localProjectId),
      notes: row.notes || "",
      updatedAt: rowUpdated,
    };
    // Not on the server, so an edit from another device doesn't carry them.
    // Losing mergedSyncIds would drop the guard above.
    if (logIdx !== -1) {
      ["sessionCount", "mergedSyncIds"].forEach((k) => {
        if (logs[logIdx][k] !== undefined) merged[k] = logs[logIdx][k];
      });
    }
    if (logIdx !== -1) logs[logIdx] = merged;
    else logs.unshift(merged);
    return true;
  }
}

function expenseToParams(record) {
  return {
    id: record.syncId,
    project_id: projectSyncIdForPush(record),
    amount: Number(record.amount) || 0,
    description: record.title || null,
    expense_date: expenseDateToISO(record.date),
    // Receipt metadata, only when there is one: an omitted key leaves the
    // server's value alone, and the server also ignores a null (it's
    // null-safe), so a device that lacks the receipt never unlinks it.
    // The file itself is uploaded first, by ensureReceiptUploaded().
    receipt_id: record.receiptId || undefined,
    file_name: record.receiptId ? record.fileName || null : undefined,
    file_type: record.receiptId ? record.fileType || null : undefined,
    created_at: null,
    updated_at: msToISO(record.updatedAt),
    deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
  };
}

function applyExpenseRow(row) {
  const rowUpdated = getMsTimestamp(row.updated_at);
  const idx = expenses.findIndex((e) => e.syncId === row.id);

  if (row.deleted_at) {
    if (idx !== -1) {
      // Receipts are local-only, so a remote delete also drops this
      // device's file (core/receipt-store.js).
      if (typeof discardReceipt === "function") discardReceipt(expenses[idx].receiptId);
      expenses.splice(idx, 1);
    }
    return idx !== -1;
  }
  if (idx !== -1 && rowUpdated <= (expenses[idx].updatedAt || 0)) return false;

  const merged = {
    id: idx !== -1 ? expenses[idx].id : nextLocalNumericId(),
    syncId: row.id,
    projectId: resolveLocalProjectId(row.project_id),
    date: serverDayToLocalDate(row.expense_date).toLocaleDateString(),
    title: row.description || "",
    amount: Number(row.amount) || 0,
    category: idx !== -1 ? expenses[idx].category : "Other",
    // Receipt: keep whatever is local unless the row names a different
    // receipt (synced via R2 since 2026-12-18). A null/missing receipt_id
    // never removes a local receipt: older app versions and devices that
    // haven't uploaded yet send none. The file itself is downloaded when
    // first opened (downloadReceipt()).
    fileName: idx !== -1 ? expenses[idx].fileName : null,
    fileType: idx !== -1 ? expenses[idx].fileType : null,
    receiptId: idx !== -1 ? expenses[idx].receiptId || null : null,
    updatedAt: rowUpdated,
  };
  if (row.receipt_id && row.receipt_id !== merged.receiptId) {
    // The server's receipt replaces this device's copy. Safe to drop the
    // old local file: a receipt_id only reaches the server after its file
    // was uploaded, and two ids for one expense only happen when the same
    // backup was restored on two devices (the same picture twice).
    if (merged.receiptId && typeof discardReceipt === "function") discardReceipt(merged.receiptId);
    merged.receiptId = row.receipt_id;
    merged.fileName = row.file_name || merged.fileName || null;
    merged.fileType = row.file_type || merged.fileType || null;
  }
  // Pre-v8 / fallback receipts still in localStorage — keep them too.
  if (idx !== -1 && expenses[idx].fileData) merged.fileData = expenses[idx].fileData;
  if (idx !== -1) expenses[idx] = merged;
  else expenses.unshift(merged);
  return true;
}

function invoiceToParams(record) {
  return {
    id: record.syncId,
    project_id: projectSyncIdForPush(record),
    invoice_number: parseInt(record.invoiceNumber, 10) || 0,
    language: record.language || "en",
    discount: Number(record.discount) || 0,
    include_signature: !!record.includeSignature,
    // invoices has no clientDetails/dateIssued/businessName columns — see
    // this file's header comment. Folded into the existing line_items
    // jsonb column instead of losing them on every sync.
    line_items: {
      meta: {
        clientDetails: record.clientDetails || "",
        dateIssued: record.dateIssued || "",
        dueDate: record.dueDate ?? null,
        paymentDetails: record.paymentDetails ?? null,
        businessName: record.businessName || "",
        isProductInvoice: !!record.isProductInvoice,
        productAmountMode: record.productAmountMode || "calculated",
        // paid/paidAt — no dedicated columns either (same reasoning as
        // the rest of this meta object, see this file's header comment).
        paid: !!record.paid,
        paidAt: record.paidAt || null,
        // numberSource/exported are facts about the invoice itself (how
        // its number was assigned, whether it's actually been sent) —
        // not per-device UI state — so they need to round-trip the same
        // way, e.g. reconcileInvoiceNumberIfNeeded() flipping
        // numberSource local -> server on one device must reach a
        // second device rather than staying stale there forever. Also
        // fixes applyInvoiceRow() previously never receiving these at
        // all, which left every pulled invoice with numberSource/
        // exported === undefined.
        numberSource: record.numberSource || "local",
        exported: record.exported !== undefined ? !!record.exported : true,
        // The invoice's own saved total. invoices has no total column, and
        // re-deriving it from line items on pull can't tell a product
        // invoice's covered shift rows apart for older records. Older
        // pushes don't carry it; applyInvoiceRow() then falls back.
        total: Number.isFinite(Number(record.total)) ? Number(record.total) : null,
      },
      items: record.lineItems || [],
    },
    created_at: record.createdAt || null,
    updated_at: msToISO(record.updatedAt),
    deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
    // Migration 007's parameter. Sent ONLY when the user chose "Keep both
    // numbers" for this invoice: before 007 is applied the RPC has no such
    // parameter, and always sending it would break every invoice push
    // (PostgREST PGRST202). Omitted, 007's upsert_invoice keeps the stored
    // value (coalesce), so it's never cleared by accident either.
    ...(record.allowDuplicateNumber ? { allow_duplicate_number: true } : {}),
  };
}

function applyInvoiceRow(row) {
  const rowUpdated = getMsTimestamp(row.updated_at);
  const idx = invoices.findIndex((inv) => inv.syncId === row.id);

  if (row.deleted_at) {
    if (idx !== -1) invoices.splice(idx, 1);
    return idx !== -1;
  }
  if (idx !== -1 && rowUpdated <= (invoices[idx].updatedAt || 0)) return false;

  const payload = row.line_items || {};
  const meta = payload.meta || {};
  const items = Array.isArray(payload.items) ? payload.items : [];
  const discount = Number(row.discount) || 0;
  const itemsTotal = items.reduce(
    (sum, li) => sum + (Number(li.amount) || 0),
    0,
  );

  // Fields below that fall back to `existing` (rather than a bare
  // default) are local-only facts that a row from a PRE-fix client won't
  // carry in meta at all — merge into the current local record instead
  // of replacing it wholesale, so a pull that simply doesn't happen to
  // carry one of these never silently wipes what's already trusted
  // locally (this is what caused numberSource/exported to revert to
  // undefined on every pull before this fix — see this function's
  // header). meta's own value always wins when present, since the LWW
  // check above already confirmed this row is newer than what's local.
  const existing = idx !== -1 ? invoices[idx] : null;

  const merged = {
    id: idx !== -1 ? invoices[idx].id : nextLocalNumericId(),
    syncId: row.id,
    projectId: resolveLocalProjectId(row.project_id),
    invoiceNumber: row.invoice_number,
    clientDetails: meta.clientDetails || "",
    businessName: meta.businessName || businessName,
    dateIssued: meta.dateIssued || "",
    // null/absent = the sender never had one (an older app version), so the
    // local value stays. "" = deliberately emptied.
    dueDate: meta.dueDate ?? (existing ? existing.dueDate ?? null : null),
    paymentDetails: meta.paymentDetails ?? (existing ? existing.paymentDetails ?? null : null),
    language: row.language || "en",
    isProductInvoice: !!meta.isProductInvoice,
    productAmountMode: meta.productAmountMode || "calculated",
    paid:
      meta.paid !== undefined
        ? !!meta.paid
        : existing
          ? !!existing.paid
          : false,
    paidAt:
      meta.paidAt !== undefined
        ? meta.paidAt || null
        : existing
          ? existing.paidAt || null
          : null,
    // numberSource/exported: same "meta wins when present, else preserve
    // what's already local, else fall back to migrateV4ToV5()'s own
    // established defaults for equally-ambiguous legacy data" pattern —
    // exported defaults true (a legacy row's mere existence implies it
    // was already sent, same reasoning as that migration), numberSource
    // defaults "local" (worst case triggers one harmless extra
    // reconciliation attempt, never actual data loss).
    numberSource: meta.numberSource || (existing && existing.numberSource) || "local",
    exported:
      meta.exported !== undefined
        ? !!meta.exported
        : existing
          ? !!existing.exported
          : true,
    lineItems: items,
    discount,
    subtotal: itemsTotal,
    total:
      meta.total !== undefined && meta.total !== null && Number.isFinite(Number(meta.total))
        ? Number(meta.total)
        : Math.max(0, itemsTotal - discount),
    // Migration 007's column; absent before it's applied (keep what's local).
    allowDuplicateNumber:
      row.allow_duplicate_number !== undefined
        ? !!row.allow_duplicate_number
        : existing
          ? !!existing.allowDuplicateNumber
          : false,
    includeSignature: !!row.include_signature,
    createdAt: row.created_at,
    updatedAt: rowUpdated,
  };
  if (idx !== -1) invoices[idx] = merged;
  else invoices.unshift(merged);
  return true;
}

const TABLE_SYNC_CONFIG = {
  projects: {
    rpcName: "upsert_project",
    toParams: projectToParams,
    applyRow: applyProjectRow,
  },
  shifts: {
    rpcName: "upsert_shift",
    toParams: shiftToParams,
    applyRow: applyShiftRow,
  },
  expenses: {
    rpcName: "upsert_expense",
    toParams: expenseToParams,
    applyRow: applyExpenseRow,
  },
  invoices: {
    rpcName: "upsert_invoice",
    toParams: invoiceToParams,
    applyRow: applyInvoiceRow,
  },
};

// A record this device deleted locally is already gone from its array, so
// the per-table LWW guard above can't see it — a late-arriving row for it
// (most often a realtime echo of an EARLIER push of the same record, e.g.
// the clock-in event landing after a same-day merge already absorbed and
// soft-deleted that session) would otherwise be re-added as brand new.
// pendingDeletions' full record snapshot (Rule 9) carries the deletion's
// updatedAt: a row no newer than that is stale, a genuinely newer row
// still wins per normal LWW.
function isLocallyDeleted(serverTable, row) {
  const localTable = localTableNameFor(serverTable);
  const rowUpdated = getMsTimestamp(row.updated_at);
  return pendingDeletions.some(
    (pd) =>
      pd.table === localTable &&
      pd.record &&
      pd.record.syncId === row.id &&
      rowUpdated <= (pd.record.updatedAt || pd.deletedAt || 0),
  );
}

// The single per-row apply path for every source of server rows — the
// cursor pull, a realtime event, a push the server rejected as stale, and
// the clock-in active-shift check. Same LWW guard, same project-id
// mapping, same applyInvoiceRow() merge, regardless of where the row came
// from. Returns whether local state changed.
function applyRemoteRow(table, row) {
  const config = TABLE_SYNC_CONFIG[table];
  if (!config || !row || !row.id) return false;
  if (!row.deleted_at && isLocallyDeleted(table, row)) return false;
  return !!config.applyRow(row);
}

// ---------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------

function markPendingDeletionSynced(serverTable, localId) {
  const localTable = localTableNameFor(serverTable);
  pendingDeletions.forEach((pd) => {
    if (pd.table === localTable && pd.id === localId) pd.synced = true;
  });
}

// pendingDeletions doubles as the local tombstone list isLocallyDeleted()
// checks. Bounded here: 8 days after a synced deletion no late echo of the
// record is still on its way, and the server itself remembers the deletion
// for much longer (cloudflare/src/data.js, TOMBSTONE_MS), so this entry
// has nothing left to guard. Unsynced entries are kept regardless of age:
// they ARE the deletion (reconcileLocalWithServer() re-pushes from their
// snapshot), not just a guard, and dropping one would let the deleted
// record come back from the server on the next pull.
const TOMBSTONE_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;

function prunePendingDeletions() {
  const now = getMsTimestamp();
  const before = pendingDeletions.length;
  pendingDeletions = pendingDeletions.filter(
    (pd) => !(pd.synced && now - pd.deletedAt > TOMBSTONE_RETENTION_MS),
  );
  return pendingDeletions.length !== before;
}

// A2 (invoice numbering reconciliation): a locally-numbered, not-yet-sent
// invoice (numberSource "local", exported false — see the provisional save
// in core/invoicing.js's handleCreateInvoiceSubmit()) gets a
// server-authoritative number right before its first push, instead of only
// ever being checked once it's already been emailed to a client. Mutates
// BOTH the live `invoices[]` entry (so persistState()/renderInvoiceHistory()
// see the correction) and op.record (so the push right after this uses the
// new number) — they're separate objects (op.record came out of
// IndexedDB's structured clone, not a live reference).
//
// Already-exported invoices are left alone here on purpose: renumbering
// something that may already be in a client's inbox is exactly the wrong
// move — those fall through to the normal push, which is where a genuine
// same-number collision from two offline devices surfaces (see A3 in
// pushOneOp() below).
async function reconcileInvoiceNumberIfNeeded(op) {
  const liveIdx = invoices.findIndex((inv) => inv.id === op.record.id);
  const liveRecord = liveIdx !== -1 ? invoices[liveIdx] : op.record;

  if (liveRecord.numberSource !== "local" || liveRecord.exported === true) {
    return;
  }

  // Throws on any failure: leave it as a local number for now — better to
  // retry the whole op next cycle than push under a number that was never
  // actually reconciled.
  // claimServerInvoiceNumber() (core/invoicing.js) skips numbers this
  // device already has, since the server counter isn't advanced by
  // invoices pushed with a local number.
  const newNumber = String(
    typeof claimServerInvoiceNumber === "function"
      ? await claimServerInvoiceNumber(op.record.id)
      : await window.backend.nextInvoiceNumber(),
  );
  if (liveIdx !== -1) {
    invoices[liveIdx].invoiceNumber = newNumber;
    invoices[liveIdx].numberSource = "server";
  }
  op.record.invoiceNumber = newNumber;
  op.record.numberSource = "server";

  // The editor/preview may still be open and showing the stale local
  // number if the user hasn't closed it — this is what CLAUDE.md's sync
  // section means by "any open UI... reflect the corrected number."
  if (invoiceDraft && invoiceDraft.savedInvoiceId === op.record.id) {
    invoiceDraft.invoiceNumber = newNumber;
    invoiceDraft.numberSource = "server";
    const pvInput = document.getElementById("pvInvoiceNumber");
    if (pvInput) pvInput.value = newNumber;
    if (typeof renderInvoiceEditor === "function") renderInvoiceEditor();
  }
  if (typeof renderInvoiceHistory === "function") renderInvoiceHistory();

  persistState();
}

// A syncConflicts entry is a terminal, manually-resolved state (see
// pushOneOp()'s A3 comment below) — these two helpers are the single
// source of truth for checking/clearing one, used both to stop
// re-enqueueing a known-conflicting invoice (reconcileLocalWithServer())
// and to dedupe the notification itself (pushOneOp()), rather than each
// call site re-deriving the same `table`+`id` match separately.
function hasSyncConflict(table, id) {
  return syncConflicts.some((c) => c.table === table && c.id === id);
}

function clearSyncConflict(table, id) {
  const before = syncConflicts.length;
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === table && c.id === id),
  );
  if (syncConflicts.length !== before) {
    persistState();
    if (typeof renderSyncConflicts === "function") renderSyncConflicts();
  }
}

// One warning per record per session — the deferred op is retried every
// cycle (every 30s while visible), and repeating the same warning that
// often would just bury everything else in the console.
const _unresolvedProjectWarned = new Set();
function warnUnresolvedProjectOnce(table, record) {
  const key = `${table}:${record.syncId}`;
  if (_unresolvedProjectWarned.has(key)) return;
  _unresolvedProjectWarned.add(key);
  console.warn(
    `WorkLog Pro: not pushing ${table} record ${record.syncId} — its project (local id ${record.projectId}) can't be resolved to a server id. Keeping it queued; it will push once the project is known.`,
  );
}

const _migration007Warned = new Set();
function warnMissingMigration007Once(record) {
  if (_migration007Warned.has(record.syncId)) return;
  _migration007Warned.add(record.syncId);
  console.warn(
    `WorkLog Pro: invoice #${record.invoiceNumber} is set to "keep both numbers", but the server doesn't support that yet (run migrations/007_invoice_allow_duplicate_number.sql). Keeping it queued; it will push once 007 is applied.`,
  );
}

// "Keep both numbers" on an invoice-number conflict (#15 EN and #15 AR on
// 2026-12-02): the user confirms that this invoice may share its number,
// typically because the document was already sent and must not be
// renumbered. Sets the flag on that ONE invoice, clears its conflict, and
// re-queues it so it reaches the server and the other devices (needs
// migration 007; until then the op waits in the queue — see pushOneOp()).
// Never called automatically; only from the conflict entry's button.
function keepBothInvoiceNumbers(id) {
  const inv = invoices.find((i) => i.id === id);
  if (!inv) return false;
  inv.allowDuplicateNumber = true;
  stampAndSync("invoices", inv);
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === "invoices" && c.id === id),
  );
  persistState();
  if (typeof renderSyncConflicts === "function") renderSyncConflicts();
  if (typeof renderInvoiceHistory === "function") renderInvoiceHistory();
  return true;
}

// A "duplicate" invoice number that only DELETED invoices on the server
// still hold isn't a real conflict: the live unique index counts
// soft-deleted rows until the 7-day purge. Seen 2026-12-17: the Starlink
// invoice renumbered to 17 collided with a test invoice #17 that had been
// created and deleted earlier that day. Such an invoice gets the
// "keep both numbers" flag automatically (it only exempts it from that
// index; no live invoice shares the number) and is re-queued.
// Returns true when that happened. Any doubt (lookup failed, a live row
// holds the number, the record is gone) -> false, and the normal conflict
// entry stands for the user to decide.
async function resolveDeletedOnlyNumberClash(localId) {
  if (!window.backend || typeof window.backend.listInvoicesByNumber !== "function") {
    return false;
  }
  const inv = invoices.find((i) => i.id === localId);
  if (!inv || inv.deletedAt) return false;
  // Already flagged and the server still refused it: the flag didn't help,
  // so flagging and re-queueing again would just repeat the same push
  // every cycle — sync never settles (found 2026-12-17). Leave it as a
  // normal conflict for the user.
  if (inv.allowDuplicateNumber) return false;
  const number = parseInt(inv.invoiceNumber, 10);
  if (!Number.isFinite(number)) return false;
  let rows;
  try {
    rows = await window.backend.listInvoicesByNumber(number);
  } catch (e) {
    return false;
  }
  const others = rows.filter((r) => r.id !== inv.syncId);
  if (others.length === 0 || others.some((r) => !r.deleted_at)) return false;
  inv.allowDuplicateNumber = true;
  stampAndSync("invoices", inv);
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === "invoices" && c.id === localId),
  );
  persistState();
  if (typeof renderSyncConflicts === "function") renderSyncConflicts();
  return true;
}

// Re-checks invoice conflicts already recorded (including ones from before
// resolveDeletedOnlyNumberClash() existed). Once per cycle, cheap: one
// lookup per open invoice conflict, and there are rarely any.
async function recheckInvoiceNumberConflicts() {
  const ids = syncConflicts
    .filter((c) => c.table === "invoices")
    .map((c) => c.id);
  let changed = false;
  for (const id of ids) {
    if (await resolveDeletedOnlyNumberClash(id)) changed = true;
  }
  return changed;
}

async function pushOneOp(op) {
  const { table, record } = op;

  if (table === "user_settings") {
    const res = await window.backend.upsertUserSettings({
      business_name: record.businessName || null,
      signature_image: record.signatureImage || null,
      updated_at: msToISO(record.updatedAt),
    });
    if (!res.applied) {
      const row = await window.backend.getUserSettings();
      if (row) applyUserSettingsRow(row);
      return "adopted-server";
    }
    return "pushed";
  }

  // A queued ACTIVE-shift snapshot (currentShift shape, no startTimeISO)
  // is only meaningful while it's still this device's running shift.
  // Clock-out, discard and keep-instead all re-queue the same syncId, which
  // replaces this op in place — so one that's left over describes a shift
  // this device no longer has (lost or replaced locally). Pushing it would
  // resurrect a "running" shift on the server that every device then
  // adopts. Exactly that happened on 2026-12-02: an 11-day-old snapshot
  // (queued 2026-11-21, then blocked by the server's one-active index)
  // finally pushed once the blocker was deleted. Dropped, never pushed.
  // Deletions (deletedAt set) are always pushed.
  if (
    table === "shifts" &&
    record.startTimeISO === undefined &&
    !record.deletedAt &&
    !(currentShift && currentShift.syncId === record.syncId)
  ) {
    console.warn(
      "WorkLog Pro: dropping a queued running-shift snapshot that is no longer this device's running shift (not pushed):",
      record.syncId,
    );
    return "dropped";
  }

  // Never push a child record with project_id null. On an insert that
  // would create an orphan no device can show under any project. (The
  // server's upsert RPCs also coalesce project_id on update since
  // migration 006, so an existing row's project can't be erased either way.)
  // Checked BEFORE invoice-number reconciliation, so a deferred invoice
  // never burns a server-assigned number. The op stays queued; it pushes
  // once its project resolves (e.g. the project pulls down).
  if (
    (table === "shifts" || table === "expenses" || table === "invoices") &&
    !projectSyncIdForPush(record)
  ) {
    warnUnresolvedProjectOnce(table, record);
    return "deferred";
  }

  // A2 — see reconcileInvoiceNumberIfNeeded()'s own comment. `record` (and
  // op.record — the same object) may come out of this with a corrected,
  // server-assigned invoiceNumber before the push below builds its params.
  if (table === "invoices") {
    await reconcileInvoiceNumberIfNeeded(op);
  }

  const config = TABLE_SYNC_CONFIG[table];
  const row = config.toParams(record);

  // The receipt file goes up before the row that names it, so another
  // device never pulls a receipt_id with no file behind it.
  if (table === "expenses" && row.receipt_id && !(await ensureReceiptUploaded(record))) {
    delete row.receipt_id;
    delete row.file_name;
    delete row.file_type;
  }

  let res;
  try {
    res = await window.backend.upsert(table, row);
  } catch (err) {
    // "Keep both numbers" was chosen, but migration 007 isn't applied yet,
    // so the server's invoice upsert has no allow_duplicate_number field
    // ("unsupported-field"; PostgREST PGRST202 on Supabase). Keep the op
    // queued without blocking the others. It pushes on its own once 007
    // is in, and the pending count stays honest.
    if (
      table === "invoices" &&
      record.allowDuplicateNumber &&
      err &&
      err.kind === "unsupported-field"
    ) {
      warnMissingMigration007Once(record);
      return "deferred";
    }
    // A3 — a genuine invoice-number collision, not a stale-write LWW case:
    // two different invoice ids landed on the same invoice_number from two
    // offline devices, and the server's per-user unique number rule
    // rejects the second one to arrive ("duplicate-invoice-number";
    // Postgres 23505 on Supabase), not an empty upsert result. This can
    // only happen to an ALREADY-exported invoice —
    // reconcileInvoiceNumberIfNeeded() above already renumbers anything
    // still local+unexported before it gets here, so a collision past that
    // point means the number was already handed to a client and must
    // never be silently changed or retried.
    if (err && err.kind === "duplicate-invoice-number") {
      // Dedup: this same collision can legitimately be re-hit (e.g. the
      // user manually re-triggers a push some other way while the
      // conflict is still unresolved) without it being a new distinct
      // conflict — don't append a second notification for the same invoice.
      if (await resolveDeletedOnlyNumberClash(record.id)) {
        return "requeued"; // replaced by the re-queued, flagged op (new rev, so it stays queued)
      }
      if (!hasSyncConflict("invoices", record.id)) {
        syncConflicts.push({
          table: "invoices",
          id: record.id,
          detectedAt: getMsTimestamp(),
        });
        persistState();
        if (typeof renderSyncConflicts === "function") renderSyncConflicts();
      }
      return "conflict"; // caller removes the op from the queue; record itself is left untouched
    }
    // The server's one-active-shift-per-user rule rejected this active
    // shift ("active-shift-exists"; 23505 on Supabase): another active row
    // is in the way. Retrying can never succeed until that row goes, and
    // the old behavior (throw -> break) also blocked every op queued
    // behind it — for 11 days, in the 2026-12-02 incident. Surface it
    // once and move on.
    if (err && err.kind === "active-shift-exists") {
      await recordServerActiveShiftConflict(record);
      return "conflict";
    }
    throw err;
  }

  if (!res.applied) {
    // The server's LWW guard rejected this write — it has something newer
    // than what we just sent. Adopt it locally instead of retrying the
    // same stale push forever.
    const serverRow = await window.backend.getRow(table, record.syncId);
    if (serverRow) applyRemoteRow(table, serverRow);
    return "adopted-server";
  }

  return "pushed";
}

// ---------------------------------------------------------------------
// Receipt files (R2 via window.backend.putReceipt/getReceipt, Cloudflare
// only). The bytes stay in core/receipt-store.js's IndexedDB; its entry
// records `uploaded` once the server has them, so each file goes up once.
// ---------------------------------------------------------------------

function backendHasReceipts() {
  return !!(
    backendReady() &&
    typeof window.backend.putReceipt === "function" &&
    typeof window.backend.getReceipt === "function"
  );
}

// Called by pushOneOp() before an expense row with a receiptId. Resolves
// true when the row may name the receipt (uploaded now or before, or the
// file isn't on this device, i.e. it came from the server), false when the
// row should go without it (no receipt support, file refused or the
// server errored; retried at the next sign-in or launch). Throws on
// network/auth errors so the op stays queued like any other failed push.
async function ensureReceiptUploaded(record) {
  if (!record.receiptId || record.deletedAt) return true;
  if (!backendHasReceipts()) return false;
  let entry = null;
  try {
    entry = await getReceipt(record.receiptId);
  } catch (err) {
    entry = null; // IndexedDB unavailable: nothing here to upload
  }
  if (!entry || !entry.blob) return true;
  if (entry.uploaded) return true;
  try {
    await window.backend.putReceipt(record.receiptId, entry.blob);
  } catch (err) {
    if (err && (err.kind === "network" || err.kind === "auth")) throw err;
    console.error("WorkLog Pro: receipt upload refused, the expense syncs without it for now:", err);
    if (err && err.kind === "too-large") {
      markReceiptFlags(record.receiptId, { uploadRefused: true }).catch(() => {});
    }
    return false;
  }
  try {
    await markReceiptFlags(record.receiptId, { uploaded: true });
  } catch (err) {
    // Not fatal: the next push just uploads the same file again.
  }
  return true;
}

// Queues every expense whose receipt is on this device but not on the
// server yet. Each one is re-stamped (a newer updatedAt) because the
// server only applies newer rows; the push uploads the file first.
async function queueReceiptUploads() {
  if (!backendHasReceipts()) return 0;
  let queued = 0;
  for (const exp of expenses.slice()) {
    if (!exp || !exp.receiptId || !exp.syncId || exp.deletedAt) continue;
    let entry = null;
    try {
      entry = await getReceipt(exp.receiptId);
    } catch (err) {
      return queued; // no IndexedDB on this device
    }
    if (!entry || !entry.blob || entry.uploaded || entry.uploadRefused) continue;
    const live = expenses.find((e) => e.syncId === exp.syncId);
    if (!live || live.receiptId !== exp.receiptId) continue;
    stampAndSync("expenses", live);
    queued++;
  }
  if (queued > 0) {
    persistState();
    console.info(`WorkLog Pro: ${queued} receipt(s) queued for upload.`);
  }
  return queued;
}

// Fetches a receipt this device doesn't have from the server and keeps a
// local copy. Resolves the receipt-store entry shape, or null when it
// can't (signed out, offline, or the server has no such file).
async function downloadReceipt(exp) {
  if (!exp || !exp.receiptId || !backendHasReceipts()) return null;
  let session = null;
  try {
    session = await window.backend.auth.getSession();
  } catch (e) {}
  if (!session) return null;
  const blob = await window.backend.getReceipt(exp.receiptId);
  if (!blob) return null;
  const type = exp.fileType || blob.type || null;
  try {
    await putReceipt(exp.receiptId, blob, exp.fileName, type, { uploaded: true });
  } catch (err) {
    // Still show it; it'll just be downloaded again next time.
  }
  return { id: exp.receiptId, blob, name: exp.fileName || null, type, size: blob.size };
}

// Resolves { changed, failed }: changed = some push came back
// "adopted-server" (the server's newer row was applied locally, so the UI
// needs a re-render); failed = an op errored and is still queued (drives
// the "Sync issue — retrying" status).
const MAX_REFUSED_PER_CYCLE = 10;

async function pushPendingOps() {
  const result = { changed: false, failed: false };
  if (!backendReady()) return result;

  const ops = await getAllPendingOps();
  if (ops.length === 0) {
    await refreshPendingOpCount();
    return result;
  }

  // Projects first — shifts/expenses/invoices reference project_id as a
  // server-side uuid FK, so a brand-new project must land before any
  // child record that references it.
  const ordered = [
    ...ops.filter((o) => o.table === "projects"),
    ...ops.filter((o) => o.table !== "projects"),
  ];

  let anyApplied = false;
  let refused = 0;
  for (const op of ordered) {
    try {
      const outcome = await pushOneOp(op);
      // Left queued on purpose, and NOT a failure: skipping it (rather
      // than break) keeps one unresolvable record from blocking every op
      // queued behind it.
      if (outcome === "deferred") continue;
      if (outcome === "adopted-server" || outcome === "conflict" || outcome === "requeued") {
        result.changed = true;
      }
      // Only if no newer edit of this record was queued meanwhile; if one
      // was, it stays queued and pushes next cycle.
      await removePendingOpIfUnchanged(op);
      if (op.record.deletedAt)
        markPendingDeletionSynced(op.table, op.record.id);
      anyApplied = true;
    } catch (err) {
      console.error(
        "WorkLog Pro: sync push failed, leaving it queued for the next cycle:",
        err,
      );
      result.failed = true;
      // No connection or no session: nothing else will get through either.
      // Anything else is about this one record, and must not hold up the
      // ones behind it (one refused shift once blocked a queue for 11 days).
      // Several in a row look like a server problem, so stop there.
      const kind = err && err.kind;
      if (kind === "network" || kind === "auth" || ++refused >= MAX_REFUSED_PER_CYCLE) break;
    }
  }

  if (anyApplied) {
    prunePendingDeletions();
    persistState();
  }
  await refreshPendingOpCount();
  return result;
}

// Ops still in the queue (deferred, failed, or simply not pushed yet).
// The status indicator never says "Synced" while this is above zero.
// In-memory, refreshed after every push pass and every enqueue.
let _pendingOpCount = 0;

function getPendingOpCount() {
  return _pendingOpCount;
}

async function refreshPendingOpCount() {
  try {
    _pendingOpCount = await countPendingOps();
  } catch (err) {}
  if (typeof renderSyncStatus === "function") renderSyncStatus();
  return _pendingOpCount;
}

// ---------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------

function applyUserSettingsRow(row) {
  if (!row) return false;
  const rowUpdated = getMsTimestamp(row.updated_at);
  if (rowUpdated <= (userSettingsUpdatedAt || 0)) return false;
  businessName = row.business_name || "";
  signatureImage = row.signature_image || null;
  userSettingsUpdatedAt = rowUpdated;
  return true;
}

async function pullUserSettingsRow() {
  return applyUserSettingsRow(await window.backend.getUserSettings());
}

// Why the cursor needs more than `updated_at > syncCursor`: updated_at is
// CLIENT-supplied at edit time (required for LWW), so it says when a
// record was edited, not when it reached the server. A row pushed late,
// or by a device whose clock runs behind, can arrive with an updated_at
// OLDER than a cursor this device already advanced past — a strict `>`
// filter then skips it forever (a real cause of "the other device's
// clock-in never shows up"). The backend's listChangedSince() handles
// that: it prefers a server-set arrival column (server_updated_at,
// migration 005) and applies an overlap window, and tells us via
// cursorField which row field to advance the cursor from. Re-pulled rows
// are harmless: applyRemoteRow()'s LWW guard turns them into no-ops.

// Resolves true if any row actually changed local state.
async function pullChanges() {
  if (!backendReady()) return false;

  let maxSeen = syncCursor || 0;
  let changed = false;

  for (const table of ["projects", "shifts", "expenses", "invoices"]) {
    const { rows, cursorField } = await window.backend.listChangedSince(
      table,
      syncCursor,
    );
    // Oldest edit first, so a shift's completion (older) is applied before
    // a newer clock-in on the same account — otherwise the newer active
    // row could be mistaken for a second simultaneous clock-in while the
    // old one still looks running locally.
    rows
      .sort(
        (a, b) => getMsTimestamp(a.updated_at) - getMsTimestamp(b.updated_at),
      )
      .forEach((row) => {
        if (applyRemoteRow(table, row)) changed = true;
        const rowMs = getMsTimestamp(row[cursorField]);
        if (rowMs > maxSeen) maxSeen = rowMs;
      });
  }

  if (await pullUserSettingsRow()) changed = true;

  syncCursor = maxSeen;
  persistState();
  return changed;
}

// Second half of recordActiveShiftConflict() — runs after each pull.
// Looks up each unverified losing shift's CURRENT server state before
// acting, so an out-of-order delivery never destroys a real record.
// Resolves true if local state changed.
async function verifyShiftConflicts() {
  const pending = syncConflicts.filter(
    (c) => c.table === "shifts" && !c.verified,
  );
  if (pending.length === 0) return false;

  let changed = false;
  for (const c of pending) {
    // Events since detection already made the "loser" the running shift
    // again — nothing left to resolve.
    if (currentShift && currentShift.syncId === c.id) {
      clearSyncConflict("shifts", c.id);
      changed = true;
      continue;
    }

    const row = await window.backend.getRow("shifts", c.id);

    if (row && (row.deleted_at || row.status !== "active")) {
      // Not a real double clock-in: that shift had already been clocked
      // out (or deleted) — this was only an out-of-order delivery. Apply
      // its real final state and drop the conflict.
      clearSyncConflict("shifts", c.id);
      applyRemoteRow("shifts", row);
      changed = true;
      continue;
    }

    // Genuine: still active on the server (or never pushed). Soft-delete
    // it so it can't linger as a second running shift (a later clock-in
    // check would otherwise adopt it), and keep its data in the conflict
    // entry for the user to re-enter by hand. Same deletion pattern as
    // every other delete in the app (Rule 9).
    c.verified = true;
    softDeleteShiftBySyncId(c.id, c.shift);
    changed = true;
  }

  if (changed) {
    persistState();
    if (typeof renderSyncConflicts === "function") renderSyncConflicts();
  }
  return changed;
}

// "Keep this one instead" (Sync Conflicts list): the user says the
// DISCARDED shift was the real one. Only offered while the kept shift is
// still the running currentShift — once it's been clocked out into a
// log, restoring the other one as a running shift would double-count
// hours, so the UI tells the user to add it as a manual entry instead.
function canKeepConflictShiftInstead(conflict) {
  return !!(
    conflict &&
    conflict.table === "shifts" &&
    conflict.verified &&
    currentShift &&
    currentShift.syncId === conflict.keptSyncId
  );
}

// Swaps the two: the conflict's shift becomes currentShift again
// (un-deleted server-side — a normal stampAndSync() upsert with no
// deletedAt, newer than the soft-delete, so LWW lets it through, and it
// re-inserts the row even if pg_cron already hard-deleted it, since the
// full shift data lives in the conflict entry), and the current shift is
// soft-deleted in its place — but recorded as a verified conflict entry
// itself, so the swap is reversible and nothing is lost either way.
// Returns false if the swap isn't allowed (see above).
function keepConflictShiftInstead(conflictId) {
  const conflict = syncConflicts.find(
    (c) => c.table === "shifts" && c.id === conflictId,
  );
  if (!canKeepConflictShiftInstead(conflict)) return false;

  const now = getMsTimestamp();
  const winner = { ...currentShift };

  // 1. Soft-delete the current winner (Rule 9 pattern) and keep its data.
  softDeleteShiftBySyncId(winner.syncId, winner);

  // 2. Restore the conflict's shift as the running shift.
  const s = conflict.shift || {};
  pendingDeletions = pendingDeletions.filter(
    (pd) => !(pd.table === "logs" && pd.record && pd.record.syncId === conflict.id),
  );
  currentShift = {
    syncId: conflict.id,
    projectId: s.projectId || winner.projectId,
    startTime: s.startTime,
    breakStart: s.breakStart || null,
    totalBreakMs: Number(s.totalBreakMs) || 0,
    notes: s.notes || "",
  };
  stampAndSync("logs", currentShift);
  if (currentShift.projectId) activeProjectId = currentShift.projectId;

  // 3. Swap the conflict entries: drop this one, record the old winner.
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === "shifts" && c.id === conflict.id),
  );
  syncConflicts.push({
    table: "shifts",
    id: winner.syncId,
    detectedAt: now,
    verified: true,
    keptSyncId: conflict.id,
    shift: {
      projectId: winner.projectId || null,
      startTime: winner.startTime,
      breakStart: winner.breakStart || null,
      totalBreakMs: Number(winner.totalBreakMs) || 0,
      notes: winner.notes || "",
    },
  });

  persistState();
  return true;
}

// Stale shift (kind "stale") — "Resume it": the user says it really is
// still running. Only while nothing else is running here.
function canResumeStaleShift(conflict) {
  return !!(conflict && conflict.kind === "stale" && !currentShift);
}

function resumeStaleShift(conflictId) {
  const conflict = syncConflicts.find(
    (c) => c.table === "shifts" && c.kind === "stale" && c.id === conflictId,
  );
  if (!canResumeStaleShift(conflict)) return false;
  const s = conflict.shift || {};
  pendingDeletions = pendingDeletions.filter(
    (pd) => !(pd.table === "logs" && pd.record && pd.record.syncId === conflictId),
  );
  currentShift = {
    syncId: conflictId,
    projectId: s.projectId || activeProjectId,
    startTime: s.startTime,
    breakStart: s.breakStart || null,
    totalBreakMs: Number(s.totalBreakMs) || 0,
    notes: s.notes || "",
  };
  stampAndSync("logs", currentShift);
  if (currentShift.projectId) activeProjectId = currentShift.projectId;
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === "shifts" && c.id === conflictId),
  );
  persistState();
  return true;
}

// "Discard it": soft-delete via stampAndSync (Rule 9) — never a log entry.
// The pendingDeletions tombstone also stops a late copy of the row from
// bringing it back (isLocallyDeleted()).
function discardStaleShift(conflictId) {
  const conflict = syncConflicts.find(
    (c) => c.table === "shifts" && c.kind === "stale" && c.id === conflictId,
  );
  if (!conflict) return false;
  softDeleteShiftBySyncId(conflictId, conflict.shift);
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === "shifts" && c.id === conflictId),
  );
  persistState();
  return true;
}

// kind "server-active": the server rejected this device's active shift
// with 23505 on its one-active-shift-per-user index — another active row
// is in the way. Recorded instead of retried forever; the local shift is
// left untouched. otherId/other describe the blocking row, if the server
// will show it (null if the blocker isn't visible as an active,
// non-deleted row — e.g. the index also counts soft-deleted rows).
async function recordServerActiveShiftConflict(record) {
  let other = null;
  try {
    const data = await window.backend.listActiveShifts();
    other =
      (data || [])
        .filter((r) => r.id !== record.syncId)
        .sort((a, b) => getMsTimestamp(b.updated_at) - getMsTimestamp(a.updated_at))[0] ||
      null;
  } catch (err) {}

  const existing = syncConflicts.find(
    (c) => c.table === "shifts" && c.kind === "server-active" && c.id === record.syncId,
  );
  if (existing) {
    existing.otherId = other ? other.id : null;
    existing.other = other ? shiftSnapshot(shiftRowToActiveShift(other)) : null;
  } else {
    console.warn(
      "WorkLog Pro: the server already has another active shift — this device's shift was not pushed. Listed in Sync Conflicts:",
      { mine: record.syncId, blocking: other && other.id },
    );
    syncConflicts.push({
      table: "shifts",
      kind: "server-active",
      id: record.syncId,
      detectedAt: getMsTimestamp(),
      verified: true,
      otherId: other ? other.id : null,
      other: other ? shiftSnapshot(shiftRowToActiveShift(other)) : null,
    });
  }
  persistState();
  if (typeof renderSyncConflicts === "function") renderSyncConflicts();
}

// "Discard the server's shift": soft-delete the blocking row, then queue
// this device's own shift again so it pushes on the next cycle.
function discardServerActiveShift(conflictId) {
  const conflict = syncConflicts.find(
    (c) => c.table === "shifts" && c.kind === "server-active" && c.id === conflictId,
  );
  if (!conflict || !conflict.otherId) return false;
  softDeleteShiftBySyncId(conflict.otherId, conflict.other);
  syncConflicts = syncConflicts.filter(
    (c) => !(c.table === "shifts" && c.id === conflictId),
  );
  const mine =
    currentShift && currentShift.syncId === conflictId
      ? currentShift
      : logs.find((l) => l.syncId === conflictId);
  if (mine) stampAndSync("logs", mine);
  persistState();
  return true;
}

// ---------------------------------------------------------------------
// Sign-in reconciliation (B1)
// ---------------------------------------------------------------------

// signOut() (core/auth.js) clears the local push queue on purpose — an
// unpushed op has no per-record owner tag, so leaving it queued across a
// sign-out/sign-in-as-someone-else cycle on a shared device would risk
// attributing that data to the wrong account. The consequence is that any
// edit made between "last successful sync" and "sign out" has no trace
// left in the queue once it's cleared, even though it's still sitting
// right there in wt_state. This repopulates the queue by comparing local
// state against the server directly — id + updated_at only, not full
// rows, to keep it cheap — rather than trusting queue history that may no
// longer exist. Meant to run once per sign-in event (see
// core/auth.js's initAuthUI()), not on every sync cycle; pullChanges()'s
// cursor already handles the steady-state case on its own.
async function reconcileLocalWithServer() {
  if (!backendReady()) return;

  try {
    for (const table of ["projects", "shifts", "expenses", "invoices"]) {
      const data = await window.backend.listIdsAndTimestamps(table);

      const remoteMap = new Map(
        (data || []).map((row) => [row.id, getMsTimestamp(row.updated_at)]),
      );

      const localArray =
        table === "shifts"
          ? logs
          : table === "projects"
            ? projects
            : table === "expenses"
              ? expenses
              : invoices;

      localArray.forEach((record) => {
        if (!record.syncId) return; // nothing to key a push on — shouldn't happen post-v4-migration, but a missing syncId here would just throw deep inside toParams()
        // A record with an existing, unresolved sync conflict is a known,
        // permanent divergence (see pushOneOp()'s A3 comment) — its own
        // insert was rejected by the unique invoice-number constraint, so
        // it never got a server-side row under its own id and will always
        // look "missing from server" to the check below. Without this
        // guard, every reconcileLocalWithServer() run — which includes
        // every app launch with an already-active session, not just a
        // fresh sign-in — would re-enqueue it, re-push it, hit the same
        // 23505 again, and (before pushOneOp()'s dedup) append another
        // syncConflicts entry. This is what actually produced the 40+
        // duplicate notifications for a single real conflict.
        if (table === "invoices" && hasSyncConflict("invoices", record.id)) {
          return;
        }
        const remoteUpdated = remoteMap.get(record.syncId);
        const localUpdated = record.updatedAt || 0;
        if (remoteUpdated === undefined || localUpdated > remoteUpdated) {
          enqueueSyncOp(table, record);
        }
        // else: remote is >= local — the normal cursor-based pullChanges()
        // picks this up on its own; nothing to re-queue.
      });

      // currentShift lives in the same server table as logs (status
      // distinguishes them — see applyShiftRow()) but isn't in either
      // array above, so it needs its own check.
      if (table === "shifts" && currentShift && currentShift.syncId) {
        const remoteUpdated = remoteMap.get(currentShift.syncId);
        const localUpdated = currentShift.updatedAt || 0;
        if (remoteUpdated === undefined || localUpdated > remoteUpdated) {
          enqueueSyncOp("shifts", currentShift);
        }
      }
    }

    // Business name + signature (user_settings, one row per user, not in
    // any array above). Same rule: push them when the server has no row
    // or an older one. Matters most on a brand-new, empty server (the
    // move to Cloudflare), where nothing else would ever send them.
    if (businessName || signatureImage) {
      const remote = await window.backend.getUserSettings();
      const remoteUpdated = remote ? getMsTimestamp(remote.updated_at) : undefined;
      if (!userSettingsUpdatedAt) {
        stampAndSyncSettings();
      } else if (remoteUpdated === undefined || userSettingsUpdatedAt > remoteUpdated) {
        enqueueSyncOp("user_settings", {
          syncId: "__user_settings__",
          businessName,
          signatureImage,
          updatedAt: userSettingsUpdatedAt,
        });
      }
    }

    // Receipts this device has that the server doesn't yet (added before
    // receipt sync existed, restored from a backup, or a failed upload).
    await queueReceiptUploads();

    // Deletions that hadn't pushed yet when an earlier signOut() cleared
    // the queue are otherwise permanently invisible to sync — by the time
    // this runs, the underlying record is already gone from its array, so
    // pendingDeletions' own record snapshot (see deleteLog()/
    // deleteExpense()/deleteInvoice()) is the only way to rebuild the push.
    pendingDeletions
      .filter((pd) => pd.synced !== true && pd.record)
      .forEach((pd) => {
        enqueueSyncOp(syncTableNameFor(pd.table), pd.record);
      });
  } catch (err) {
    console.error(
      "WorkLog Pro: sign-in reconciliation failed (local edits made while signed out may not sync until the next sign-in):",
      err,
    );
  }
}

// ---------------------------------------------------------------------
// Orchestration + triggers
// ---------------------------------------------------------------------

// Sync activity, read by core/auth.js's renderSyncStatus() for the status
// indicator. In-memory only (not wt_state) — it describes this session.
let _syncActivity = "idle"; // "idle" | "syncing" | "ok" | "error"
let _lastSyncOkAt = null;
let _syncingRenderTimer = null;

function getSyncActivity() {
  return _syncActivity;
}

function getLastSyncOkAt() {
  return _lastSyncOkAt;
}

function setSyncActivity(state) {
  _syncActivity = state;
  if (state === "ok") _lastSyncOkAt = Date.now();
  if (typeof renderSyncStatus !== "function") return;
  if (_syncingRenderTimer) {
    clearTimeout(_syncingRenderTimer);
    _syncingRenderTimer = null;
  }
  // A typical cycle finishes in a few hundred ms — only show "Syncing…"
  // if it's still going after a short delay, so the 30s foreground poll
  // doesn't make the indicator flicker every time.
  if (state === "syncing") {
    _syncingRenderTimer = setTimeout(() => {
      _syncingRenderTimer = null;
      renderSyncStatus();
    }, 600);
  } else {
    renderSyncStatus();
  }
}

// Something adopted from another device just started (or switched) the
// running shift — if the launch-time project picker is still open, close
// it: the shift decides the project (CLAUDE.md 4H), and switching is
// blocked while a shift runs anyway.
function closePickerIfShiftAdopted(prevShiftSyncId) {
  if (!currentShift || currentShift.syncId === prevShiftSyncId) return;
  const picker = document.getElementById("projectPickerScreen");
  if (
    picker &&
    !picker.classList.contains("hidden") &&
    typeof closeProjectPicker === "function"
  ) {
    closeProjectPicker();
  }
}

async function runSyncCycleOnce() {
  if (!backendReady() || typeof getSession !== "function") return;
  // Offline: don't even try — ops stay queued in IndexedDB and the
  // 'online' listener below starts a cycle the moment the network is back.
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    setSyncActivity("idle");
    return;
  }
  try {
    const session = await getSession();
    if (!session) {
      setSyncActivity("idle");
      return;
    }
    setSyncActivity("syncing");
    const prevShiftSyncId = currentShift ? currentShift.syncId : null;
    const pushResult = await pushPendingOps();
    const pulled = await pullChanges();
    const shiftsResolved = await verifyShiftConflicts();
    const invoicesResolved = await recheckInvoiceNumberConflicts();
    const resolved = shiftsResolved || invoicesResolved;
    if (prunePendingDeletions()) persistState();
    if (pushResult.changed || pulled || resolved) {
      closePickerIfShiftAdopted(prevShiftSyncId);
      if (typeof renderUI === "function") renderUI();
      pickProjectIfDeleted();
    }
    setSyncActivity(pushResult.failed ? "error" : "ok");
  } catch (err) {
    console.error("WorkLog Pro: sync cycle failed (will retry):", err);
    setSyncActivity("error");
  }
}

// Hard upper bound per cycle, same 20s the Sync Now button already uses
// (SYNC_NOW_BUTTON_TIMEOUT_MS in core/auth.js) — see that constant's
// comment: a fetch that never settles (dropped connection, backgrounded
// app, device sleep) must never wedge sync permanently. Matters even more
// now that runSyncCycle() is single-flight: without this, one hung cycle
// would block every later cycle forever.
const SYNC_CYCLE_TIMEOUT_MS = 20000;

let _syncInFlight = null;
let _syncRerunRequested = false;
let _lastCycleFinishedAt = 0;

// Single-flight: at most one cycle runs at a time. A call while one is
// running doesn't start a parallel cycle (they'd race on the same queue)
// — it marks "run again once this one finishes" and returns the in-flight
// promise, so a caller awaiting it (startup gate, Sync Now) still waits
// for a cycle that includes its own changes. Never rejects.
function runSyncCycle() {
  if (_syncInFlight) {
    _syncRerunRequested = true;
    return _syncInFlight;
  }
  _syncInFlight = (async () => {
    try {
      do {
        _syncRerunRequested = false;
        const finished = await withTimeout(
          () => runSyncCycleOnce().then(() => true),
          SYNC_CYCLE_TIMEOUT_MS,
        );
        if (!finished) {
          // Timed out: release the lock anyway (the hung call is left to
          // settle on its own — every apply is LWW-guarded and queue ops
          // coalesce, so a late finish is harmless).
          console.warn(
            "WorkLog Pro: sync cycle exceeded its time limit — releasing it so later cycles can run.",
          );
          setSyncActivity("error");
          break;
        }
      } while (_syncRerunRequested);
    } finally {
      _syncInFlight = null;
      _lastCycleFinishedAt = Date.now();
    }
  })();
  return _syncInFlight;
}

// The instant-push path: core/storage.js's stampAndSync()/
// stampAndSyncSettings() call this right after their op lands in the
// IndexedDB queue, so a local edit (clock in, break, clock out, ...)
// reaches Supabase within about half a second instead of waiting for the
// next periodic cycle. Debounced so a burst of edits (clockOut()'s
// log + merge + soft-deletes) becomes one cycle. Signed out / offline /
// unconfigured all fall through to runSyncCycleOnce()'s own early exits —
// the op simply stays queued, exactly like before.
const SCHEDULE_SYNC_DEBOUNCE_MS = 400;
let _scheduleSyncTimer = null;

function scheduleSync(delayMs) {
  if (!backendReady()) return;
  refreshPendingOpCount(); // fire-and-forget: status shows "N pending" right away
  if (_scheduleSyncTimer) clearTimeout(_scheduleSyncTimer);
  _scheduleSyncTimer = setTimeout(
    () => {
      _scheduleSyncTimer = null;
      runSyncCycle();
    },
    delayMs === undefined ? SCHEDULE_SYNC_DEBOUNCE_MS : delayMs,
  );
}

// ---------------------------------------------------------------------
// Realtime (the fast path)
// ---------------------------------------------------------------------
//
// One channel, postgres_changes on all five synced tables, filtered to
// this user's rows (owner column is user_id on every table — verified
// against the live schema). Each event's row goes through the SAME
// applyRemoteRow() the cursor pull uses, so mapping/LWW/merge logic
// exists exactly once. Echoes of this device's own pushes are no-ops by
// construction: the pushed row's updated_at equals the local record's
// updatedAt (ms precision both ways), and the LWW guard is `<=`.
//
// Realtime never advances syncCursor — the cursor stays owned by
// pullChanges(), which is the safety net for anything realtime missed
// (socket dropped while backgrounded, events before subscription, ...).
// Every (re)subscribe triggers a catch-up cycle for exactly that reason.
//
// Requires the tables to be in the supabase_realtime publication — see
// migrations/005_realtime_sync.sql. If they aren't, the channel still
// subscribes but no events arrive, and everything degrades to the
// instant-push + resume + 30s-poll behavior below.
const REALTIME_TABLES = [
  "projects",
  "shifts",
  "expenses",
  "invoices",
  "user_settings",
];
const REALTIME_MAX_BACKOFF_MS = 30000;
// The live subscription handle from window.backend.subscribe().
let _realtimeHandle = null;
// Identifies the current feed. Cleared/replaced on teardown, so callbacks
// from a feed we already replaced are ignored.
let _realtimeToken = null;
let _realtimeUserId = null;
let _realtimeWanted = false;
let _realtimeRetryTimer = null;
let _realtimeBackoffMs = 0;
// Serializes every (re)subscribe: startRealtime(), ensureRealtime(),
// forceRealtimeResubscribe() and the retry timer all go through
// requestRealtime(), so overlapping triggers (window focus + SIGNED_IN +
// show-after-hidden all fire together) collapse into one pass. Each pass
// awaits the old feed's close() before opening a new one, so two channels
// never coexist (the suspected cause of the 2026-12 desktop renderer
// crashes — see backend-supabase.js's subscribe()).
let _realtimeOp = null;
// Set by a caller that needs a fresh feed even if the current one looks
// healthy. Read (and cleared) by the in-flight pass at its decision point,
// so a force request that arrives while a pass is already running is
// honored by that same pass instead of starting a second one.
let _realtimeForce = false;

// The backend only delivers inserted/updated rows: hard deletes (only ever
// from the server's purge of rows soft-deleted long ago)
// are skipped there.
function handleRealtimeChange(table, row) {
  try {
    if (!row) return;

    const prevShiftSyncId = currentShift ? currentShift.syncId : null;
    let changed;
    if (table === "user_settings") {
      changed = applyUserSettingsRow(row);
    } else {
      // A child row whose project hasn't reached this device yet (that
      // project's own event was missed) — applying it now would orphan it
      // under projectId null. Let a cursor pull fetch both, projects first.
      if (
        table !== "projects" &&
        row.project_id &&
        !resolveLocalProjectId(row.project_id)
      ) {
        scheduleSync(0);
        return;
      }
      changed = applyRemoteRow(table, row);
    }
    if (!changed) return;

    persistState();
    closePickerIfShiftAdopted(prevShiftSyncId);
    if (typeof renderUI === "function") renderUI();
    pickProjectIfDeleted();
    if (syncConflicts.some((c) => c.table === "shifts" && !c.verified)) {
      scheduleSync(0); // verifyShiftConflicts() runs inside the cycle
    }
  } catch (err) {
    console.error("WorkLog Pro: failed to apply realtime change:", err);
  }
}

// Closes the current feed and resolves once the backend has fully removed
// it (bounded by the adapter's own timeout). Never rejects.
async function teardownRealtimeChannel() {
  const handle = _realtimeHandle;
  _realtimeHandle = null;
  _realtimeToken = null; // set first, so the old feed's status callbacks are ignored as stale
  if (!handle) return;
  try {
    await handle.close();
  } catch (err) {}
}

function scheduleRealtimeResubscribe() {
  if (_realtimeRetryTimer || !_realtimeWanted) return;
  _realtimeBackoffMs = Math.min(
    Math.max(1000, _realtimeBackoffMs * 2),
    REALTIME_MAX_BACKOFF_MS,
  );
  _realtimeRetryTimer = setTimeout(() => {
    _realtimeRetryTimer = null;
    requestRealtime(true);
  }, _realtimeBackoffMs);
}

// The single entry point for opening a feed. Joins the in-flight pass if
// there is one, otherwise starts one. Never rejects.
function requestRealtime(force) {
  if (force) _realtimeForce = true;
  if (_realtimeOp) return _realtimeOp;
  _realtimeOp = (async () => {
    try {
      await runRealtimePass();
    } catch (err) {
      console.error("WorkLog Pro: realtime subscribe failed:", err);
    } finally {
      _realtimeOp = null;
    }
  })();
  return _realtimeOp;
}

async function runRealtimePass() {
  if (!backendReady() || !_realtimeWanted) return;
  let session;
  try {
    session = await getSession();
  } catch (err) {
    return;
  }
  if (!session || !session.userId || !_realtimeWanted) return;

  // Decision point: a force request made any time before here (including
  // while this pass was awaiting the session) is honored now.
  const force = _realtimeForce;
  _realtimeForce = false;
  if (
    !force &&
    _realtimeHandle &&
    _realtimeUserId === session.userId &&
    (_realtimeHandle.isLive() || _realtimeHandle.isJoining())
  ) {
    return; // already live (or joining) for this user
  }

  if (_realtimeRetryTimer) {
    clearTimeout(_realtimeRetryTimer);
    _realtimeRetryTimer = null;
  }
  await teardownRealtimeChannel();
  if (!_realtimeWanted) return; // stopRealtime() ran during teardown

  const token = {};
  _realtimeToken = token;
  let handle = null;
  try {
    handle = await window.backend.subscribe(
      REALTIME_TABLES,
      (table, row) => {
        if (_realtimeToken === token) handleRealtimeChange(table, row);
      },
      (status, err) => {
        if (_realtimeToken !== token) return; // a feed we already replaced
        if (status === "live") {
          _realtimeBackoffMs = 0;
          scheduleSync(0); // catch up on anything that happened while not subscribed
          return;
        }
        if (!_realtimeWanted) return;
        console.warn(
          "WorkLog Pro: realtime feed down — resubscribing with backoff.",
          err || "",
        );
        scheduleRealtimeResubscribe();
      },
    );
  } catch (err) {
    handle = null;
  }
  if (_realtimeToken !== token || !_realtimeWanted) {
    // Torn down (sign-out) while subscribe() was in flight.
    if (handle) {
      try {
        await handle.close();
      } catch (err) {}
    }
    return;
  }
  if (!handle) {
    // No session on the backend's side or no realtime support: sync keeps
    // working through instant push, resume pulls and the foreground poll.
    _realtimeToken = null;
    _realtimeUserId = null;
    return;
  }
  _realtimeHandle = handle;
  _realtimeUserId = session.userId;
  // A force request that arrived during this pass is satisfied by this
  // brand-new feed.
  _realtimeForce = false;
}

// Public: "realtime should be on" (core/auth.js, after the first sync of a
// sign-in). A no-op if the feed is already live for this user.
function startRealtime() {
  if (!backendReady()) return Promise.resolve();
  _realtimeWanted = true;
  return requestRealtime(false);
}

function stopRealtime() {
  _realtimeWanted = false;
  _realtimeForce = false;
  if (_realtimeRetryTimer) {
    clearTimeout(_realtimeRetryTimer);
    _realtimeRetryTimer = null;
  }
  _realtimeBackoffMs = 0;
  _realtimeUserId = null;
  teardownRealtimeChannel(); // fire-and-forget; bounded by the adapter's own timeout
}

// iOS suspends a backgrounded home-screen PWA and kills its websocket;
// the channel object can still claim "joined" until a heartbeat fails.
// On resume, resubscribe unless the feed is verifiably healthy (joined or
// joining, on a connected or connecting socket, so a subscribe already in
// progress isn't torn down). The resume handler's catch-up cycle covers
// any events missed in between either way.
function ensureRealtime() {
  if (!_realtimeWanted) return;
  if (_realtimeHandle && _realtimeHandle.isHealthy()) return;
  // Joins an in-flight pass if there is one; the force flag makes sure
  // that pass doesn't keep the unhealthy feed.
  requestRealtime(true);
}

// ---------------------------------------------------------------------
// Clock-in guard (core/shift-tracking.js's clockIn())
// ---------------------------------------------------------------------
//
// Before minting a brand-new shift, check whether one is already running
// on the server (started on another device and not yet seen here — e.g.
// realtime missed it). If so, adopt that shift instead of creating a
// second simultaneous one. Bounded to 2s so a slow network never makes the
// Clock In button feel broken; offline / signed out / unconfigured return
// false immediately and clockIn() behaves exactly as it always has.
// Resolves true if currentShift is now set from the server.
const CLOCK_IN_SERVER_CHECK_TIMEOUT_MS = 2000;

async function adoptServerActiveShift() {
  if (!backendReady()) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return false;
  }
  try {
    const session = await withTimeout(
      () => getSession(),
      CLOCK_IN_SERVER_CHECK_TIMEOUT_MS,
    );
    if (!session) return false;

    const rows = await withTimeout(
      () => window.backend.listActiveShifts(1),
      CLOCK_IN_SERVER_CHECK_TIMEOUT_MS,
    );
    if (!rows || rows.length === 0) return false;
    const row = rows[0];

    if (row.project_id && !resolveLocalProjectId(row.project_id)) {
      // Its project hasn't reached this device yet — a full cycle pulls
      // projects first, then this same shift along with it.
      await withTimeout(() => runSyncCycle(), CLOCK_IN_SERVER_CHECK_TIMEOUT_MS);
    } else if (applyRemoteRow("shifts", row)) {
      persistState();
    }
    return !!currentShift;
  } catch (err) {
    console.warn(
      "WorkLog Pro: couldn't check the server for an already-running shift — clocking in locally:",
      err,
    );
    return false;
  }
}

// How long the startup sync attempts below (core/ui.js's runStartupGate(),
// core/projects.js's handleFirstRunAuthSubmit()) wait for a sync pull
// before giving up and proceeding with local data — a few seconds' delay
// is worth it for freshly-synced data, but must never turn into an
// indefinite hang on a slow/offline connection. Not a spec'd value, just
// a reasonable pick within the 3-5s range; easy constant to tune later.
const STARTUP_SYNC_TIMEOUT_MS = 4000;

// Races an arbitrary promise-returning callback against a short timeout —
// used to bound the startup sync attempts so a slow/offline network can
// never block app startup. If the timeout wins, the original work (here,
// always some combination of reconcileLocalWithServer()/runSyncCycle(),
// both of which already handle their own errors internally and never
// throw) is simply left running in the background; the regular periodic
// interval and 'online' event listener below still pick up anything it
// didn't finish, completely unaffected by this. Callers should treat "did
// it finish" as advisory, not authoritative — proceeding regardless is
// the whole point.
function withTimeout(promiseFactory, timeoutMs) {
  return Promise.race([
    promiseFactory(),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// ---------------------------------------------------------------------
// Triggers (resume / focus / online / foreground poll)
// ---------------------------------------------------------------------
//
// Deliberately does NOT skip pullChanges() just because the local push
// queue is empty — these triggers exist specifically to pick up changes
// pushed from OTHER devices. The only hard early-exits are "offline" and
// "not signed in" (runSyncCycleOnce()), which also cover "Supabase isn't
// configured yet".
//
// Resume matters most for the installed iOS PWA: bringing it back from
// the background does NOT re-run DOMContentLoaded (so the startup sync
// never re-runs), timers were frozen, and the websocket was killed. The
// same listeners cover Electron, where closing the window only hides it
// to the tray — showing/focusing it fires visibilitychange/focus.
const FOREGROUND_POLL_MS = 30 * 1000;
// focus + visibilitychange (+ pageshow) usually fire together on resume,
// and desktop focus fires on every alt-tab — don't start a fresh cycle if
// one just finished.
const RESUME_SYNC_MIN_GAP_MS = 3000;

function isPageVisible() {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}

// Hidden longer than a realtime heartbeat interval: don't trust the
// channel's own "joined" state (iOS can leave it claiming joined on a
// socket it already killed) — resubscribe unconditionally.
const REALTIME_STALE_AFTER_HIDDEN_MS = 20 * 1000;
let _hiddenAt = null;

function forceRealtimeResubscribe() {
  if (!_realtimeWanted) return;
  requestRealtime(true);
}

// fromHidden: the page was actually hidden/backgrounded (visibilitychange
// back to visible, or a bfcache pageshow) — always catch up then. The
// RESUME_SYNC_MIN_GAP_MS throttle only applies to plain focus events
// (alt-tab), where nothing could have been missed in the meantime anyway
// thanks to realtime + instant push.
function handleAppResumed(fromHidden, hiddenForMs) {
  if (!isPageVisible()) return;
  if (hiddenForMs > REALTIME_STALE_AFTER_HIDDEN_MS) forceRealtimeResubscribe();
  else ensureRealtime();
  if (!fromHidden && Date.now() - _lastCycleFinishedAt < RESUME_SYNC_MIN_GAP_MS) {
    return;
  }
  scheduleSync(100);
}

function handleVisibilityChange() {
  if (!isPageVisible()) {
    _hiddenAt = Date.now();
    return;
  }
  const hiddenForMs = _hiddenAt ? Date.now() - _hiddenAt : 0;
  _hiddenAt = null;
  handleAppResumed(true, hiddenForMs);
}

window.addEventListener("online", () => {
  ensureRealtime();
  scheduleSync(100);
  if (typeof renderSyncStatus === "function") renderSyncStatus();
});
window.addEventListener("offline", () => {
  if (typeof renderSyncStatus === "function") renderSyncStatus();
});
window.addEventListener("focus", () => handleAppResumed(false, 0));
window.addEventListener("pageshow", (event) => {
  // Restored from the back/forward cache: frozen for an unknown time.
  if (event.persisted) handleAppResumed(true, Infinity);
});
document.addEventListener("visibilitychange", handleVisibilityChange);

// Fallback poll while the app is in the foreground — the safety net for
// realtime not being available (publication not set up yet, websocket
// blocked by a network). Skipped while hidden: the resume handlers above
// catch up the moment the app is visible again.
setInterval(() => {
  if (isPageVisible()) runSyncCycle();
}, FOREGROUND_POLL_MS);
