// core/sync.js — the only file (with core/auth.js and core/backend-supabase.js)
// that uses the Supabase client, and the only file that talks to the
// network for sync. core/sync-queue.js knows nothing about
// Supabase; this file reads its queue and pushes/pulls against the tables
// and RPC functions defined in migrations/001_worklogpro_schema.sql and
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

// SUPABASE_URL/SUPABASE_ANON_KEY, isSupabaseConfigured() and
// initSupabaseClient() now live in core/backend-supabase.js (loaded just
// before this file), which owns the single Supabase client. Same global
// names, so every call below works unchanged. See that file's header for
// the backend contract and the plan to route all calls through
// window.backend.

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
// pull applies many rows inside one tight loop, hence the small offset.
let _pullIdSeq = 0;
function nextLocalNumericId() {
  _pullIdSeq = (_pullIdSeq + 1) % 1000;
  return Date.now() + _pullIdSeq;
}

// expense.date is stored via toLocaleDateString() with no parallel ISO
// field (unlike logs' startTimeISO) — a locale-dependent, genuinely
// ambiguous format (this predates sync; not something this task's scope
// covers fixing). Best-effort parse for the server's `date` column, with a
// same-device round trip being the common case this actually needs to
// work for.
function expenseDateToISO(localeDateStr) {
  try {
    const parsed = new Date(localeDateStr);
    if (!isNaN(parsed.getTime())) return parsed.toISOString().split("T")[0];
  } catch (e) {}
  return new Date().toISOString().split("T")[0];
}

// ---------------------------------------------------------------------
// Per-table param builders (local record -> RPC params) and row appliers
// (pulled server row -> local record), keyed by SERVER table name.
// ---------------------------------------------------------------------

function projectToParams(record) {
  return {
    p_id: record.syncId,
    p_name: record.name,
    p_hourly_rate: Number(record.hourlyRate) || 0,
    p_created_at: record.createdAt || null,
    p_updated_at: msToISO(record.updatedAt),
    p_deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
  };
}

// Every apply*Row() below returns true when it actually changed local
// state, false when the row was a no-op (LWW-stale, already gone, an echo
// of this device's own push) — lets realtime/pull callers skip a
// persistState()/renderUI() for the common echo case.
function applyProjectRow(row) {
  const rowUpdated = getMsTimestamp(row.updated_at);
  const idx = projects.findIndex((p) => p.syncId === row.id);

  if (row.deleted_at) {
    if (idx !== -1) projects.splice(idx, 1);
    return idx !== -1;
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
    p_id: record.syncId,
    p_project_id: projectSyncIdForPush(record),
    p_status: isActive ? "active" : "completed",
    p_clock_in: isActive ? msToISO(record.startTime) : record.startTimeISO,
    p_clock_out: isActive ? null : record.endTimeISO,
    p_break_start:
      isActive && record.breakStart ? msToISO(record.breakStart) : null,
    p_total_break_ms: isActive
      ? Number(record.totalBreakMs) || 0
      : Number(record.breakMs) || 0,
    p_notes: record.notes || null,
    p_created_at: isActive ? msToISO(record.startTime) : record.startTimeISO,
    p_updated_at: msToISO(record.updatedAt),
    p_deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
    // The rate a completed shift was actually billed at, preserved as its
    // own column rather than re-derived from the project's rate at pull
    // time (see applyShiftRow()'s comment for why that silently corrupted
    // history whenever a rate ever changed). Not meaningful for an
    // in-progress shift — clockOut() reuses this same syncId for the
    // completed row, which pushes the real rate right after.
    p_hourly_rate: isActive ? null : Number(record.hourlyRate) || 0,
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
    syncConflicts = syncConflicts.filter(
      (c) =>
        !(
          c.table === "shifts" &&
          ((c.kind === "stale" && c.id === row.id) ||
            (c.kind === "server-active" && c.otherId === row.id))
        ),
    );
    if (syncConflicts.length !== before) {
      applyShiftRowCore(row, rowUpdated);
      return true;
    }
  }
  return applyShiftRowCore(row, rowUpdated);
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
    if (logIdx !== -1) logs[logIdx] = merged;
    else logs.unshift(merged);
    return true;
  }
}

function expenseToParams(record) {
  return {
    p_id: record.syncId,
    p_project_id: projectSyncIdForPush(record),
    p_amount: Number(record.amount) || 0,
    p_description: record.title || null,
    p_expense_date: expenseDateToISO(record.date),
    p_created_at: null,
    p_updated_at: msToISO(record.updatedAt),
    p_deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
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
    date: new Date(row.expense_date).toLocaleDateString(),
    title: row.description || "",
    amount: Number(row.amount) || 0,
    category: idx !== -1 ? expenses[idx].category : "Other",
    // The expenses table has no attachment columns at all — a receipt
    // uploaded on one device never reaches another. Preserve whatever is
    // already local (if any) instead of wiping it on every pull.
    fileName: idx !== -1 ? expenses[idx].fileName : null,
    fileType: idx !== -1 ? expenses[idx].fileType : null,
    receiptId: idx !== -1 ? expenses[idx].receiptId || null : null,
    updatedAt: rowUpdated,
  };
  // Pre-v8 / fallback receipts still in localStorage — keep them too.
  if (idx !== -1 && expenses[idx].fileData) merged.fileData = expenses[idx].fileData;
  if (idx !== -1) expenses[idx] = merged;
  else expenses.unshift(merged);
  return true;
}

function invoiceToParams(record) {
  return {
    p_id: record.syncId,
    p_project_id: projectSyncIdForPush(record),
    p_invoice_number: parseInt(record.invoiceNumber, 10) || 0,
    p_language: record.language || "en",
    p_discount: Number(record.discount) || 0,
    p_include_signature: !!record.includeSignature,
    // invoices has no clientDetails/dateIssued/businessName columns — see
    // this file's header comment. Folded into the existing line_items
    // jsonb column instead of losing them on every sync.
    p_line_items: {
      meta: {
        clientDetails: record.clientDetails || "",
        dateIssued: record.dateIssued || "",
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
    p_created_at: record.createdAt || null,
    p_updated_at: msToISO(record.updatedAt),
    p_deleted_at: record.deletedAt ? msToISO(record.deletedAt) : null,
    // Migration 007's parameter. Sent ONLY when the user chose "Keep both
    // numbers" for this invoice: before 007 is applied the RPC has no such
    // parameter, and always sending it would break every invoice push
    // (PostgREST PGRST202). Omitted, 007's upsert_invoice keeps the stored
    // value (coalesce), so it's never cleared by accident either.
    ...(record.allowDuplicateNumber ? { p_allow_duplicate_number: true } : {}),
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
// checks. Bounded here: once a deletion has synced AND is older than the
// server's 7-day pg_cron hard-delete window (+1 day margin), the server
// row is gone, so no stale copy of it can ever arrive again — the entry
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
async function reconcileInvoiceNumberIfNeeded(client, op) {
  const liveIdx = invoices.findIndex((inv) => inv.id === op.record.id);
  const liveRecord = liveIdx !== -1 ? invoices[liveIdx] : op.record;

  if (liveRecord.numberSource !== "local" || liveRecord.exported === true) {
    return;
  }

  const { data, error } = await client.rpc("get_next_invoice_number");
  if (error || data === null || data === undefined) {
    // Leave it as a local number for now — better to retry the whole op
    // next cycle than push under a number that was never actually
    // reconciled.
    throw error || new Error("get_next_invoice_number returned no value");
  }

  const newNumber = String(data);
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

async function pushOneOp(client, op) {
  const { table, record } = op;

  if (table === "user_settings") {
    const { data, error } = await client.rpc("upsert_user_settings", {
      p_business_name: record.businessName || null,
      p_signature_image: record.signatureImage || null,
      p_updated_at: msToISO(record.updatedAt),
    });
    if (error) throw error;
    if (!data || data.length === 0) {
      const { data: row, error: fetchErr } = await client
        .from("user_settings")
        .select("*")
        .maybeSingle();
      if (fetchErr) throw fetchErr;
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
    await reconcileInvoiceNumberIfNeeded(client, op);
  }

  const config = TABLE_SYNC_CONFIG[table];
  const params = config.toParams(record);

  const { data, error } = await client.rpc(config.rpcName, params);

  if (error) {
    // "Keep both numbers" was chosen, but migration 007 isn't applied yet,
    // so upsert_invoice has no p_allow_duplicate_number parameter
    // (PostgREST PGRST202). Keep the op queued without blocking the others.
    // It pushes on its own once 007 is in, and the pending count stays honest.
    if (
      table === "invoices" &&
      record.allowDuplicateNumber &&
      (error.code === "PGRST202" ||
        /allow_duplicate_number/.test(String(error.message || "")))
    ) {
      warnMissingMigration007Once(record);
      return "deferred";
    }
    // A3 — a genuine invoice-number collision, not a stale-write LWW case:
    // two different invoice ids (different p_id -> ON CONFLICT (id) never
    // even triggers) landed on the same invoice_number from two offline
    // devices, and the separate invoices_user_number_idx unique constraint
    // rejects the second one to arrive with a real Postgres error
    // (SQLSTATE 23505), not an empty RPC result. This can only happen to
    // an ALREADY-exported invoice — reconcileInvoiceNumberIfNeeded() above
    // already renumbers anything still local+unexported before it gets
    // here, so a 23505 past that point means the number was already
    // handed to a client and must never be silently changed or retried.
    if (table === "invoices" && error.code === "23505") {
      // Dedup: this same 23505 can legitimately be re-hit (e.g. the user
      // manually re-triggers a push some other way while the conflict is
      // still unresolved) without it being a new distinct conflict —
      // don't append a second notification for the same invoice.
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
    // The server's one-active-shift-per-user unique index rejected this
    // active shift: another active row is in the way. Retrying can never
    // succeed until that row goes, and the old behavior (throw -> break)
    // also blocked every op queued behind it — for 11 days, in the
    // 2026-12-02 incident. Surface it once and move on.
    if (table === "shifts" && error.code === "23505") {
      await recordServerActiveShiftConflict(client, record);
      return "conflict";
    }
    throw error;
  }

  if (!data || data.length === 0) {
    // The RPC's WHERE guard rejected this write (ON CONFLICT DO NOTHING) —
    // the server has something newer than what we just sent. Adopt it
    // locally instead of retrying the same stale push forever.
    const { data: row, error: fetchErr } = await client
      .from(table)
      .select("*")
      .eq("id", record.syncId)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (row) applyRemoteRow(table, row);
    return "adopted-server";
  }

  return "pushed";
}

// Resolves { changed, failed }: changed = some push came back
// "adopted-server" (the server's newer row was applied locally, so the UI
// needs a re-render); failed = an op errored and is still queued (drives
// the "Sync issue — retrying" status).
async function pushPendingOps() {
  const result = { changed: false, failed: false };
  if (!isSupabaseConfigured()) return result;
  const client = initSupabaseClient();
  if (!client) return result;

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
  for (const op of ordered) {
    try {
      const outcome = await pushOneOp(client, op);
      // Left queued on purpose, and NOT a failure: skipping it (rather
      // than break) keeps one unresolvable record from blocking every op
      // queued behind it.
      if (outcome === "deferred") continue;
      if (outcome === "adopted-server" || outcome === "conflict") {
        result.changed = true;
      }
      await removePendingOp(op.opId);
      if (op.record.deletedAt)
        markPendingDeletionSynced(op.table, op.record.id);
      anyApplied = true;
    } catch (err) {
      console.error(
        "WorkLog Pro: sync push failed, leaving it queued for the next cycle:",
        err,
      );
      result.failed = true;
      break; // stop this cycle; retry everything still queued next time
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

async function pullUserSettingsRow(client) {
  const { data, error } = await client
    .from("user_settings")
    .select("*")
    .maybeSingle();
  if (error) throw error;
  return applyUserSettingsRow(data);
}

// Why the cursor needs more than `updated_at > syncCursor`: updated_at is
// CLIENT-supplied at edit time (required for LWW), so it says when a
// record was edited, not when it reached the server. A row pushed late
// (offline, or the old 5-minute push delay) or by a device whose clock
// runs a few seconds behind can arrive with an updated_at OLDER than a
// cursor this device already advanced past — and a strict `>` filter
// then skips it forever. That was a real cause of "the other device's
// clock-in never shows up."
//
// Preferred fix: a server-maintained `server_updated_at` column (set by a
// trigger on every insert/update — see migrations/005_realtime_sync.sql),
// which orders rows by arrival at the server. Until that column exists,
// fall back to updated_at with a generous overlap window. Detected per
// session by the column-not-found error (SQLSTATE 42703), so this works
// before and after the migration is applied with no code change. A small
// overlap is kept in server mode too, for two transactions committing out
// of order. Re-pulled rows are harmless: applyRemoteRow()'s LWW guard
// turns them into no-ops.
let _serverCursorColumnAvailable = null; // null = not probed yet this session
const SERVER_CURSOR_OVERLAP_MS = 60 * 1000;
const FALLBACK_CURSOR_OVERLAP_MS = 15 * 60 * 1000;

async function fetchChangedRows(client, table) {
  if (_serverCursorColumnAvailable !== false) {
    const since = syncCursor ? syncCursor - SERVER_CURSOR_OVERLAP_MS : 0;
    const { data, error } = await client
      .from(table)
      .select("*")
      .gt("server_updated_at", msToISO(since));
    if (!error) {
      _serverCursorColumnAvailable = true;
      return { rows: data || [], cursorField: "server_updated_at" };
    }
    if (error.code !== "42703") throw error;
    _serverCursorColumnAvailable = false;
  }
  const since = syncCursor ? syncCursor - FALLBACK_CURSOR_OVERLAP_MS : 0;
  const { data, error } = await client
    .from(table)
    .select("*")
    .gt("updated_at", msToISO(since));
  if (error) throw error;
  return { rows: data || [], cursorField: "updated_at" };
}

// Resolves true if any row actually changed local state.
async function pullChanges() {
  if (!isSupabaseConfigured()) return false;
  const client = initSupabaseClient();
  if (!client) return false;

  let maxSeen = syncCursor || 0;
  let changed = false;

  for (const table of ["projects", "shifts", "expenses", "invoices"]) {
    const { rows, cursorField } = await fetchChangedRows(client, table);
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

  if (await pullUserSettingsRow(client)) changed = true;

  syncCursor = maxSeen;
  persistState();
  return changed;
}

// Second half of recordActiveShiftConflict() — runs after each pull.
// Looks up each unverified losing shift's CURRENT server state before
// acting, so an out-of-order delivery never destroys a real record.
// Resolves true if local state changed.
async function verifyShiftConflicts(client) {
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

    const { data: row, error } = await client
      .from("shifts")
      .select("*")
      .eq("id", c.id)
      .maybeSingle();
    if (error) throw error;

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
async function recordServerActiveShiftConflict(client, record) {
  let other = null;
  try {
    const { data } = await client
      .from("shifts")
      .select("*")
      .eq("status", "active")
      .is("deleted_at", null);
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
  if (!isSupabaseConfigured()) return;
  const client = initSupabaseClient();
  if (!client) return;

  try {
    for (const table of ["projects", "shifts", "expenses", "invoices"]) {
      const { data, error } = await client.from(table).select("id, updated_at");
      if (error) throw error;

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
  if (!isSupabaseConfigured() || typeof getSession !== "function") return;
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
    const client = initSupabaseClient();
    const resolved = client ? await verifyShiftConflicts(client) : false;
    if (prunePendingDeletions()) persistState();
    if (pushResult.changed || pulled || resolved) {
      closePickerIfShiftAdopted(prevShiftSyncId);
      if (typeof renderUI === "function") renderUI();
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
  if (!isSupabaseConfigured()) return;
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
// How long teardown waits for the server to acknowledge an unsubscribe
// before force-removing the channel locally (see teardownRealtimeChannel()).
const REALTIME_TEARDOWN_TIMEOUT_MS = 5000;
let _realtimeChannel = null;
// Generation of _realtimeChannel (0 = none). Every new channel gets
// ++_realtimeGen, and that number is in its topic name and in its subscribe
// callback, so callbacks from an older channel are ignored.
let _realtimeGen = 0;
let _realtimeChannelGen = 0;
let _realtimeUserId = null;
let _realtimeWanted = false;
let _realtimeRetryTimer = null;
let _realtimeBackoffMs = 0;
// Serializes every (re)subscribe: startRealtime(), ensureRealtime(),
// forceRealtimeResubscribe() and the retry timer all go through
// requestRealtime(), so overlapping triggers (window focus + SIGNED_IN +
// show-after-hidden all fire together) collapse into one pass.
let _realtimeOp = null;
// Set by a caller that needs a fresh channel even if the current one looks
// live. Read (and cleared) by the in-flight pass at its decision point, so
// a force request that arrives while a pass is already running is honored
// by that same pass instead of starting a second one.
let _realtimeForce = false;

function handleRealtimeChange(table, payload) {
  try {
    // Hard deletes only come from the server's 7-day pg_cron purge of
    // rows that were already soft-deleted (and synced as such) — nothing
    // to apply.
    if (!payload || payload.eventType === "DELETE") return;
    const row = payload.new;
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
    if (syncConflicts.some((c) => c.table === "shifts" && !c.verified)) {
      scheduleSync(0); // verifyShiftConflicts() runs inside the cycle
    }
  } catch (err) {
    console.error("WorkLog Pro: failed to apply realtime change:", err);
  }
}

// supabase-js 2.120.0 specifics this section depends on (checked against
// the vendored build, vendor/supabase-js-2.120.0.min.js):
// - client.channel(topic) returns the EXISTING channel object if one with
//   that topic is still registered. A fixed topic name could therefore hand
//   back a channel that's still leaving: new bindings pile onto it and
//   subscribe() silently does nothing. Hence a unique topic per generation.
// - removeChannel() waits for the server to acknowledge the unsubscribe
//   and only tears down on "ok". The channel leaves client.getChannels()
//   only when its close event fires. After a timeout or error it stays
//   registered for good, so teardownRealtimeChannel() force-removes it.
function countRealtimeBindings(channel) {
  if (!channel || !channel.bindings) return 0;
  return Object.values(channel.bindings).reduce(
    (n, list) => n + (Array.isArray(list) ? list.length : 0),
    0,
  );
}

function getRealtimeChannelCount(client) {
  try {
    return client && typeof client.getChannels === "function"
      ? client.getChannels().length
      : -1;
  } catch (err) {
    return -1;
  }
}

function forceRemoveRealtimeChannel(client, channel) {
  // teardown() destroys the channel's pending pushes and bindings (its close
  // handler included), but it doesn't take the channel out of the client's
  // list, so remove it explicitly too.
  try {
    if (typeof channel.teardown === "function") channel.teardown();
  } catch (err) {}
  try {
    const rt = client.realtime;
    if (!rt) return;
    if (typeof rt._remove === "function") {
      rt._remove(channel); // filters by topic, which is unique per generation
    } else if (Array.isArray(rt.channels)) {
      rt.channels = rt.channels.filter((c) => c !== channel);
    }
  } catch (err) {}
}

// Removes the current channel and resolves once it's out of the client's
// channel list: either the server acknowledged the unsubscribe within
// REALTIME_TEARDOWN_TIMEOUT_MS, or it was force-removed locally.
async function teardownRealtimeChannel() {
  const channel = _realtimeChannel;
  // Cleared first, so this channel's own CLOSED callback (fired by the
  // unsubscribe below) is ignored as belonging to an old generation.
  _realtimeChannel = null;
  _realtimeChannelGen = 0;
  if (!channel) return;
  const client = initSupabaseClient();
  if (!client) return;
  let status;
  try {
    status = await withTimeout(
      () => client.removeChannel(channel),
      REALTIME_TEARDOWN_TIMEOUT_MS,
    );
  } catch (err) {
    status = "error";
  }
  let stillRegistered = true;
  try {
    stillRegistered = client.getChannels().includes(channel);
  } catch (err) {}
  if (status !== "ok" || stillRegistered) {
    if (status !== "ok") {
      console.warn(
        `WorkLog Pro: realtime unsubscribe ${status === undefined ? "timed out" : status} — force-removing the channel.`,
      );
    }
    forceRemoveRealtimeChannel(client, channel);
  }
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

// The single entry point for creating a channel. Joins the in-flight pass
// if there is one, otherwise starts one. Never rejects.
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
  if (!isSupabaseConfigured() || !_realtimeWanted) return;
  const client = initSupabaseClient();
  if (!client || typeof client.channel !== "function") return;
  // Needs the raw Supabase session (user id + access token for the
  // socket), not getSession()'s normalized { userId, email }. Temporary:
  // phase 3 moves all of this into window.backend.subscribe().
  let session;
  try {
    ({
      data: { session },
    } = await client.auth.getSession());
  } catch (err) {
    return;
  }
  if (!session || !session.user || !_realtimeWanted) return;

  // Decision point: a force request made any time before here (including
  // while this pass was awaiting the session) is honored now.
  const force = _realtimeForce;
  _realtimeForce = false;
  if (
    !force &&
    _realtimeChannel &&
    _realtimeUserId === session.user.id &&
    (_realtimeChannel.state === "joined" || _realtimeChannel.state === "joining")
  ) {
    return; // already live for this user
  }

  if (_realtimeRetryTimer) {
    clearTimeout(_realtimeRetryTimer);
    _realtimeRetryTimer = null;
  }
  await teardownRealtimeChannel();
  if (!_realtimeWanted) return; // stopRealtime() ran during teardown

  // postgres_changes are RLS-checked against the socket's JWT — make sure
  // it's this session's token, not the anon key, before joining. (async
  // in 2.120.0; its join payload is built from the token at subscribe time)
  try {
    if (client.realtime && typeof client.realtime.setAuth === "function") {
      await withTimeout(
        () => Promise.resolve(client.realtime.setAuth(session.access_token)),
        REALTIME_TEARDOWN_TIMEOUT_MS,
      );
    }
  } catch (err) {}
  if (!_realtimeWanted) return;

  // Everything from here to subscribe() is synchronous, so stopRealtime()
  // either ran before (caught above) or will see this channel and tear it
  // down.
  const gen = ++_realtimeGen;
  const userId = session.user.id;
  const filter = `user_id=eq.${userId}`;
  const channel = client.channel(`worklogpro-sync-${userId}-${gen}`);
  REALTIME_TABLES.forEach((table) => {
    channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table, filter },
      (payload) => handleRealtimeChange(table, payload),
    );
  });
  _realtimeChannel = channel;
  _realtimeChannelGen = gen;
  _realtimeUserId = userId;
  // A force request that arrived during teardown is satisfied by this
  // brand-new channel.
  _realtimeForce = false;

  channel.subscribe((status, err) => {
    if (gen !== _realtimeChannelGen) return; // from an older generation
    if (status === "SUBSCRIBED") {
      _realtimeBackoffMs = 0;
      scheduleSync(0); // catch up on anything that happened while not subscribed
      return;
    }
    if (
      status === "CHANNEL_ERROR" ||
      status === "TIMED_OUT" ||
      status === "CLOSED"
    ) {
      if (!_realtimeWanted) return;
      console.warn(
        `WorkLog Pro: realtime channel ${status} — resubscribing with backoff.`,
        err || "",
      );
      scheduleRealtimeResubscribe();
    }
  });

  const channelCount = getRealtimeChannelCount(client);
  const line = `[realtime] subscribed gen=${gen} channels=${channelCount} bindings=${countRealtimeBindings(channel)}`;
  if (channelCount === 1) console.info(line);
  else console.warn(`${line} — expected exactly 1 channel`);
}

// Public: "realtime should be on" (core/auth.js, after the first sync of a
// sign-in). A no-op if the channel is already live for this user.
function startRealtime() {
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
  teardownRealtimeChannel(); // fire-and-forget; bounded by its own timeout
}

// iOS suspends a backgrounded home-screen PWA and kills its websocket;
// the channel object can still claim "joined" until a heartbeat fails.
// On resume, resubscribe unless the socket is verifiably connected and
// the channel joined (or joining, so a subscribe already in progress isn't
// torn down). The resume handler's catch-up cycle covers any events
// missed in between either way.
function ensureRealtime() {
  if (!_realtimeWanted) return;
  const client = initSupabaseClient();
  const rt = client && client.realtime;
  let socketOk = true;
  try {
    if (rt && typeof rt.isConnected === "function") {
      // "connecting" counts as healthy: a channel that was just created
      // sits in "joining" on a socket that's still opening.
      socketOk =
        rt.isConnected() ||
        (typeof rt.isConnecting === "function" && rt.isConnecting());
    }
  } catch (err) {}
  if (
    _realtimeChannel &&
    (_realtimeChannel.state === "joined" ||
      _realtimeChannel.state === "joining") &&
    socketOk
  ) {
    return;
  }
  // Joins an in-flight pass if there is one; the force flag makes sure
  // that pass doesn't keep the unhealthy channel.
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
  if (!isSupabaseConfigured()) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return false;
  }
  const client = initSupabaseClient();
  if (!client) return false;
  try {
    const session = await withTimeout(
      () => getSession(),
      CLOCK_IN_SERVER_CHECK_TIMEOUT_MS,
    );
    if (!session) return false;

    const result = await withTimeout(
      () =>
        client
          .from("shifts")
          .select("*")
          .eq("status", "active")
          .is("deleted_at", null)
          .order("updated_at", { ascending: false })
          .limit(1),
      CLOCK_IN_SERVER_CHECK_TIMEOUT_MS,
    );
    if (!result || result.error || !result.data || result.data.length === 0) {
      return false;
    }
    const row = result.data[0];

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
