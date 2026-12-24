// core/auth.js — thin wrappers over window.backend.auth (see
// core/backend-supabase.js), so ui.js and the settings UI in each shell can
// react to sign-in/sign-out without knowing which server is behind it.
// Since phase 2 of the backend adapter work, nothing here touches the
// Supabase client directly. The backend is the same in the Electron
// renderer and a browser, so it's a core/ file, not a
// window.platformAdapter capability (CLAUDE.md section 4A).

// Password is the only sign-in method — magic link was removed (see
// CLAUDE.md section 4L for why: an installed iOS home-screen PWA has a
// storage context isolated from Safari, and completing a magic link
// always bounces through Safari at some point, so the resulting session
// never reached the installed app. Password auth completes entirely
// in-process with no redirect, so it works everywhere magic link
// couldn't, including there.
// Every call below goes through window.backend (core/backend-supabase.js
// today), never the Supabase client directly. Supabase-specific details
// (the anti-enumeration identities check, raw event names) live there.
//
// -> { needsConfirmation, user: { userId, email } | null }
async function signUpWithPassword(email, password) {
  if (!window.backend || !window.backend.isConfigured()) {
    throw new Error("Cloud sync isn't configured yet.");
  }
  // Whether a session comes back immediately depends on the server's
  // "Confirm email" setting — needsConfirmation self-adapts to either; a
  // confirmed-immediately signup is picked up by onAuthStateChange's
  // "signed-in" handler (see initAuthUI()) like any other sign-in.
  return window.backend.auth.signUp(email, password);
}

async function signInWithPassword(email, password) {
  if (!window.backend || !window.backend.isConfigured()) {
    throw new Error("Cloud sync isn't configured yet.");
  }
  await window.backend.auth.signIn(email, password);
}

// -> { userId, email } | null
async function getSession() {
  if (!window.backend) return null;
  return window.backend.auth.getSession();
}

// callback(session, event) — event is "signed-in" | "signed-out" |
// "refreshed" | "other", so callers can tell a genuine new sign-in from a
// token refresh on an already-active session.
function onAuthStateChange(callback) {
  if (!window.backend) return { unsubscribe() {} };
  return window.backend.auth.onChange(callback);
}

async function signOut() {
  if (!window.backend) return;
  if (typeof stopRealtime === "function") stopRealtime();
  try {
    await window.backend.auth.signOut();
  } catch (error) {
    // supabase-js 2.120.0 keeps the session when the server sign-out call
    // fails (e.g. offline), so no SIGNED_OUT event follows and the user is
    // still signed in. Turn realtime back on: the auth listener ignores
    // repeat events for the same user, so nothing else would restart it.
    if (typeof startRealtime === "function") startRealtime();
    throw error;
  }
  // Ops queued under this account must not silently push under whatever
  // account signs in next on this device (the owner is stamped
  // server-side at push time, not by the client) — see core/sync.js's
  // header comment on this being a deliberate addition beyond the
  // original mutation-site list.
  if (typeof clearAllPendingOps === "function") {
    await clearAllPendingOps();
  }
}

// ---------------------------------------------------------------------
// Settings-sheet UI wiring (see section 7 of the sync task — both shells
// need this markup, ids match here). Lives here rather than ui.js so the
// auth feature stays self-contained, same convention core/invoicing.js
// already uses for renderSignatureSettings() and core/projects.js for
// renderProjectBadge() — renderUI() just calls it alongside the others.
// ---------------------------------------------------------------------

let _lastKnownSession = null;
// False until initAuthUI() has checked for a restored session — keeps the
// status indicator from flashing "Signed out" at launch for a user who is
// actually signed in.
let _authStateResolved = false;

// Called once from ui.js's DOMContentLoaded bootstrap, after
// loadStoredData()/initProjectFlow(). Fire-and-forget from the caller's
// point of view — DOMContentLoaded's handler isn't async.
async function initAuthUI() {
  if (!backendReady()) return;
  _lastKnownSession = await getSession();
  _authStateResolved = true;
  renderAuthSettings();
  if (_lastKnownSession) {
    // An existing session restored at app launch — this is the actual
    // "signed out (queue cleared) -> reopen the app -> still signed in"
    // scenario reconcileLocalWithServer() exists for. The SIGNED_IN event
    // below only fires for a FRESH sign-in, never for a session that was
    // already valid when the page loaded, so this call has to be here
    // too, not just in the callback.
    await reconcileLocalWithServer();
    // Realtime starts after reconciliation + the first cycle, so the
    // first events it delivers land on an already-caught-up local state.
    // runSyncCycle() never rejects and is bounded (SYNC_CYCLE_TIMEOUT_MS).
    runSyncCycle().then(() => startRealtime());
  }

  onAuthStateChange(async (session, event) => {
    // Sessions are window.backend's normalized { userId, email }.
    const prevUserId = _lastKnownSession ? _lastKnownSession.userId : null;
    const nextUserId = session ? session.userId : null;
    _lastKnownSession = session;
    _authStateResolved = true;
    if (!session) {
      renderAuthSettings();
      stopRealtime();
      return;
    }

    // Same user as before: just keep the fresh session. supabase-js
    // 2.120.0 emits SIGNED_IN every time the page becomes visible again
    // (its _recoverAndRefresh() on visibilitychange), as well as
    // INITIAL_SESSION on subscribe and TOKEN_REFRESHED hourly. None of
    // those is a new sign-in. The resume listeners in core/sync.js already
    // run a catch-up cycle and check realtime on visibility, and
    // supabase-js re-auths the realtime socket itself on a token refresh.
    if (nextUserId === prevUserId) return;

    // A genuinely new sign-in (signed out before, or a different account).
    // Reconciliation is a one-time pass per sign-in.
    renderAuthSettings();
    await reconcileLocalWithServer();
    // startRealtime() replaces a channel that belongs to a different user.
    runSyncCycle().then(() => startRealtime());
  });
}

// Status dot + label, rendered into every element marked
// data-sync-status in either shell (header pill + Cloud Sync block).
// Elements with data-sync-short get the compact label (the header has
// little room on a phone); the full wording is always in the tooltip.
function computeSyncStatus() {
  if (!_lastKnownSession) {
    return {
      label: tx("Signed out"),
      short: tx("Signed out"),
      detail: tx("Not signed in — data is saved on this device only."),
      dot: "bg-slate-400",
    };
  }
  // "Synced" is only ever shown when nothing is waiting: no queued op
  // (deferred, failed or not yet pushed) and no unresolved conflict.
  const pending = typeof getPendingOpCount === "function" ? getPendingOpCount() : 0;
  const changes = txCount(pending, "{n} change", "{n} changes");
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return {
      label: pending > 0 ? tx("Offline — {changes} saved locally", { changes }) : tx("Offline — changes saved locally"),
      short: tx("Offline"),
      detail: tx("Offline — changes are saved locally and will sync when you're back online."),
      dot: "bg-amber-500",
    };
  }
  const activity = typeof getSyncActivity === "function" ? getSyncActivity() : "idle";
  if (activity === "syncing") {
    return { label: tx("Syncing…"), short: tx("Syncing…"), detail: tx("Syncing…"), dot: "bg-secondary animate-pulse" };
  }
  if (activity === "error") {
    return {
      label: pending > 0 ? tx("Sync issue — {changes} waiting, retrying", { changes }) : tx("Sync issue — retrying"),
      short: tx("Retrying"),
      detail: tx("The last sync attempt failed — changes are saved locally and will retry automatically."),
      dot: "bg-destructive",
    };
  }
  const conflictCount = (syncConflicts || []).filter(
    (c) => c.table === "invoices" || (c.table === "shifts" && c.verified),
  ).length;
  if (conflictCount > 0) {
    return {
      label: tx("Sync conflict — action needed ({n})", { n: conflictCount }),
      short: tx("Conflict"),
      detail: tx("Something couldn't sync automatically — see Sync Conflicts in Settings."),
      dot: "bg-destructive",
    };
  }
  if (pending > 0) {
    return {
      label: tx("{changes} waiting to sync", { changes }),
      short: tx("{n} pending", { n: pending }),
      detail: tx(
        pending === 1
          ? "{changes} saved on this device hasn't reached the server yet."
          : "{changes} saved on this device haven't reached the server yet.",
        { changes },
      ),
      dot: "bg-amber-500",
    };
  }
  if (activity === "ok") {
    return { label: tx("Synced"), short: tx("Synced"), detail: tx("All changes synced."), dot: "bg-accent" };
  }
  return { label: tx("Connecting…"), short: tx("Connecting…"), detail: tx("Waiting for the first sync."), dot: "bg-slate-400" };
}

function renderSyncStatus() {
  const containers = document.querySelectorAll("[data-sync-status]");
  if (containers.length === 0) return;
  const configured = typeof backendReady === "function" && backendReady();
  const status = configured && _authStateResolved ? computeSyncStatus() : null;

  containers.forEach((el) => {
    el.classList.toggle("hidden", !status);
    if (!status) return;
    el.title = status.detail;
    const dot = el.querySelector("[data-sync-dot]");
    const text = el.querySelector("[data-sync-text]");
    if (dot) dot.className = `inline-block w-2 h-2 rounded-full shrink-0 ${status.dot}`;
    if (text) text.textContent = el.hasAttribute("data-sync-short") ? status.short : status.label;
  });
  renderLastSyncedText();
}

function describeConflictShift(conflict) {
  const s = (conflict && conflict.shift) || {};
  const started = Number.isFinite(Number(s.startTime))
    ? appDateTime(new Date(Number(s.startTime)), {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : tx("Unknown time");
  const project = projects.find((p) => p.id === s.projectId);
  const breakMins = Math.round((Number(s.totalBreakMs) || 0) / 60000);
  return {
    started,
    project: project ? project.name : tx("Unknown project"),
    breakText: s.breakStart
      ? tx("{n} min (was on break)", { n: breakMins })
      : tx("{n} min", { n: breakMins }),
  };
}

function handleKeepConflictShift(id) {
  const conflict = (syncConflicts || []).find(
    (c) => c.table === "shifts" && c.id === id,
  );
  if (!conflict || !currentShift) return;
  const loser = describeConflictShift(conflict);
  const current = describeConflictShift({ shift: currentShift });
  const ok = confirm(
    tx("Switch the running shift?") + "\n\n" +
      tx("Keep: started {started} ({project}, break {breakText})", loser) + "\n" +
      tx("Set aside: the current shift started {started} ({project}, break {breakText})", current) + "\n\n" +
      tx("The current shift will be listed here instead, so you can switch back."),
  );
  if (!ok) return;
  if (!keepConflictShiftInstead(id)) {
    alert(tx("That shift can't be restored any more — the kept shift has already been clocked out."));
  }
  renderUI();
}

// The conflict entry is the only remaining copy of a set-aside shift
// (its server row is soft-deleted, and pg_cron hard-deletes it after 7
// days) — so dismissing really is final. Say so before doing it.
function handleDismissShiftConflict(id) {
  const conflict = (syncConflicts || []).find(
    (c) => c.table === "shifts" && c.id === id,
  );
  if (!conflict) return;
  if (conflict.kind === "server-active") {
    const okDismiss = confirm(
      tx("Hide this notice?") + "\n\n" +
        tx("Nothing is deleted. Your running shift still won't sync while the other shift stays active on the server."),
    );
    if (okDismiss) clearSyncConflict("shifts", id);
    return;
  }
  const d = describeConflictShift(conflict);
  const ok = confirm(
    tx("Discard this shift for good?") + "\n\n" +
      tx("Started {started} ({project}, break {breakText}).", d) + "\n\n" +
      tx("Its hours will not be counted. It will be permanently removed from the server within 7 days and can't be recovered after that. If it was real time worked, add it as a manual entry first."),
  );
  if (!ok) return;
  clearSyncConflict("shifts", id);
}

function handleResumeStaleShift(id) {
  const conflict = (syncConflicts || []).find(
    (c) => c.table === "shifts" && c.kind === "stale" && c.id === id,
  );
  if (!conflict) return;
  const d = describeConflictShift(conflict);
  const ok = confirm(
    tx("Resume this shift as your running shift?") + "\n\n" +
      tx("Started {started} ({project}, break {breakText}).", d) + "\n\n" +
      tx("Its timer counts from that start time. If it should have ended long ago, discard it and add a manual entry instead."),
  );
  if (!ok) return;
  if (!resumeStaleShift(id)) alert(tx("Clock out of the current shift first."));
  renderUI();
}

function handleDiscardStaleShift(id) {
  const conflict = (syncConflicts || []).find(
    (c) => c.table === "shifts" && c.kind === "stale" && c.id === id,
  );
  if (!conflict) return;
  const d = describeConflictShift(conflict);
  const ok = confirm(
    tx("Discard this shift?") + "\n\n" +
      tx("Started {started} ({project}, break {breakText}).", d) + "\n\n" +
      tx("No hours are recorded for it. It's removed on every device, and from the server for good within 7 days."),
  );
  if (!ok) return;
  discardStaleShift(id);
  renderUI();
}

function handleDiscardServerActiveShift(id) {
  const conflict = (syncConflicts || []).find(
    (c) => c.table === "shifts" && c.kind === "server-active" && c.id === id,
  );
  if (!conflict || !conflict.other) return;
  const d = describeConflictShift({ shift: conflict.other });
  const ok = confirm(
    tx("Discard the server's shift?") + "\n\n" +
      tx("Started {started} ({project}, break {breakText}).", d) + "\n\n" +
      tx("No hours are recorded for it. Your own running shift then syncs normally."),
  );
  if (!ok) return;
  discardServerActiveShift(id);
  renderUI();
}

function renderAuthSettings() {
  const signedOutEl = document.getElementById("authSignedOutSection");
  const signedInEl = document.getElementById("authSignedInSection");
  if (!signedOutEl || !signedInEl) return; // shell markup not present

  const signedIn = !!_lastKnownSession;
  signedOutEl.classList.toggle("hidden", signedIn);
  signedInEl.classList.toggle("hidden", !signedIn);

  if (signedIn) {
    const emailEl = document.getElementById("authUserEmail");
    if (emailEl) {
      emailEl.textContent = _lastKnownSession.email || tx("Signed in");
    }
  }
  renderSyncStatus();
  renderSyncConflicts();
}

// A genuine invoice-number collision (see core/sync.js's pushOneOp(), the
// SQLSTATE 23505 branch) — two already-exported invoices from different
// devices landed on the same number. Deliberately not auto-resolved (it
// may involve a document already in a client's inbox); this just surfaces
// it for the user to open the invoice, pick a new number, and re-export.
// "Keep both numbers" on an invoice conflict. Sets the flag on this one
// invoice only (never automatic) and re-pushes it; needs migration 007 on
// the server, otherwise it waits in the sync queue (see core/sync.js).
function handleKeepBothInvoiceNumbers(id) {
  const inv = invoices.find((i) => i.id === id);
  if (!inv) return;
  const ok = confirm(
    tx("Keep invoice #{number} ({language}, {date}) with its current number?", {
      number: inv.invoiceNumber,
      language: inv.language === "ar" ? "AR" : "EN",
      date: inv.dateIssued || tx("no date"),
    }) + "\n\n" +
      tx("Another invoice already uses #{number}. Both will keep that number, and this one will sync to your other devices. Nothing is renumbered.", {
        number: inv.invoiceNumber,
      }) + "\n\n" +
      tx("Only do this if the invoice was already sent with this number."),
  );
  if (!ok) return;
  keepBothInvoiceNumbers(id);
}

function renderSyncConflicts() {
  const section = document.getElementById("syncConflictsSection");
  const list = document.getElementById("syncConflictsList");
  if (!section || !list) return;

  const invoiceConflicts = (syncConflicts || []).filter(
    (c) => c.table === "invoices",
  );
  // Double clock-in conflicts (see core/sync.js's
  // recordActiveShiftConflict()/verifyShiftConflicts()) — only once
  // verified, i.e. confirmed to be a real second running shift rather
  // than an out-of-order delivery.
  const shiftConflicts = (syncConflicts || []).filter(
    (c) => c.table === "shifts" && c.verified,
  );
  if (invoiceConflicts.length === 0 && shiftConflicts.length === 0) {
    section.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  section.classList.remove("hidden");
  const btnPrimary =
    "min-h-[44px] px-3 py-2 bg-primary hover:bg-primary/90 text-white font-semibold rounded-xl transition";
  const invoiceItems = invoiceConflicts.map((c) => {
    const inv = invoices.find((i) => i.id === c.id);
    const label = inv
      ? `${tx("Invoice #{number}", { number: escapeHtml(String(inv.invoiceNumber)) })} — ${escapeHtml(inv.dateIssued || "")}`
      : tx("An invoice (no longer in your local history)");
    const keepBoth = inv
      ? `<div class="flex flex-wrap items-center gap-2"><button type="button" onclick="handleKeepBothInvoiceNumbers(${Number(c.id)})" class="${btnPrimary}">${tx("Keep both numbers")}</button></div>`
      : "";
    return `<li class="flex items-start gap-1.5">
        <i class="fa-solid fa-triangle-exclamation text-rose-500 mt-0.5 shrink-0"></i>
        <div class="flex-1 space-y-1.5">
          <p>${tx("{label}: number conflicts with another invoice. Either open it, change the number and re-export, or keep both invoices with the same number (for example, if this one was already sent).", { label })}</p>
          ${keepBoth}
        </div>
      </li>`;
  });
  const btnDanger = "min-h-[44px] px-3 py-2 font-semibold text-destructive underline";
  const details = (d) => `<dl class="grid grid-cols-[auto_1fr] gap-x-2 text-slate-700">
            <dt class="text-slate-500">${tx("Started")}</dt><dd class="font-medium">${escapeHtml(d.started)}</dd>
            <dt class="text-slate-500">${tx("Project")}</dt><dd class="font-medium">${escapeHtml(d.project)}</dd>
            <dt class="text-slate-500">${tx("Break")}</dt><dd class="font-medium">${escapeHtml(d.breakText)}</dd>
          </dl>`;
  const shiftItems = shiftConflicts.map((c) => {
    const d = describeConflictShift(c);
    const id = escapeHtml(String(c.id));
    if (c.kind === "stale") {
      const canResume = typeof canResumeStaleShift === "function" && canResumeStaleShift(c);
      const resumeControl = canResume
        ? `<button type="button" onclick="handleResumeStaleShift('${id}')" class="${btnPrimary}">${tx("Resume it")}</button>`
        : `<span class="block text-slate-500">${tx("Clock out of the current shift first to resume this one.")}</span>`;
      return `<li class="flex items-start gap-1.5">
        <i class="fa-solid fa-triangle-exclamation text-rose-500 mt-0.5 shrink-0"></i>
        <div class="flex-1 space-y-1.5">
          <p>${tx('A shift from another device has been "running" for more than a day, so it wasn\'t started here automatically:')}</p>
          ${details(d)}
          <div class="flex flex-wrap items-center gap-2">
            ${resumeControl}
            <button type="button" onclick="handleDiscardStaleShift('${id}')" class="${btnDanger}">${tx("Discard it")}</button>
          </div>
        </div>
      </li>`;
    }
    if (c.kind === "server-active") {
      const o = c.other ? describeConflictShift({ shift: c.other }) : null;
      const body = o
        ? `<p>${tx("Your running shift couldn't sync: another active shift already exists on the server:")}</p>${details(o)}`
        : `<p>${tx("Your running shift couldn't sync: the server reports another active shift, but it isn't visible (it may be a deleted shift the server still counts as active).")}</p>`;
      const discardControl = o
        ? `<button type="button" onclick="handleDiscardServerActiveShift('${id}')" class="${btnPrimary}">${tx("Discard the server's shift")}</button>`
        : "";
      return `<li class="flex items-start gap-1.5">
        <i class="fa-solid fa-triangle-exclamation text-rose-500 mt-0.5 shrink-0"></i>
        <div class="flex-1 space-y-1.5">
          ${body}
          <div class="flex flex-wrap items-center gap-2">
            ${discardControl}
            <button type="button" onclick="handleDismissShiftConflict('${id}')" class="${btnDanger}">${tx("Dismiss")}</button>
          </div>
        </div>
      </li>`;
    }
    const canKeep =
      typeof canKeepConflictShiftInstead === "function" &&
      canKeepConflictShiftInstead(c);
    const keepControl = canKeep
      ? `<button type="button" onclick="handleKeepConflictShift('${id}')" class="min-h-[44px] px-3 py-2 bg-primary hover:bg-primary/90 text-white font-semibold rounded-xl transition">${tx("Keep this one instead")}</button>`
      : `<span class="block text-slate-500">${tx("The kept shift has already been clocked out — if this one was real time worked, add it as a manual entry.")}</span>`;
    return `<li class="flex items-start gap-1.5">
        <i class="fa-solid fa-triangle-exclamation text-rose-500 mt-0.5 shrink-0"></i>
        <div class="flex-1 space-y-1.5">
          <p>${tx("Two devices were clocked in at the same time. The most recently updated shift was kept; this one was set aside:")}</p>
          <dl class="grid grid-cols-[auto_1fr] gap-x-2 text-slate-700">
            <dt class="text-slate-500">${tx("Started")}</dt><dd class="font-medium">${escapeHtml(d.started)}</dd>
            <dt class="text-slate-500">${tx("Project")}</dt><dd class="font-medium">${escapeHtml(d.project)}</dd>
            <dt class="text-slate-500">${tx("Break")}</dt><dd class="font-medium">${escapeHtml(d.breakText)}</dd>
          </dl>
          <div class="flex flex-wrap items-center gap-2">
            ${keepControl}
            <button type="button" onclick="handleDismissShiftConflict('${id}')" class="min-h-[44px] px-3 py-2 font-semibold text-destructive underline">${tx("Dismiss")}</button>
          </div>
        </div>
      </li>`;
  });
  list.innerHTML = [...invoiceItems, ...shiftItems].join("");
}

function renderLastSyncedText() {
  const el = document.getElementById("authLastSyncedText");
  if (!el) return;
  // Prefer the time of the last successful cycle this session — syncCursor
  // is a row timestamp (server- or client-supplied, see core/sync.js's
  // fetchChangedRows()), only an approximation of "last synced".
  const lastOk =
    (typeof getLastSyncOkAt === "function" && getLastSyncOkAt()) || syncCursor;
  el.textContent = lastOk
    ? tx("Last synced {time}", { time: appDateTime(new Date(lastOk)) })
    : tx("Not synced yet");
}

// Maps a handful of common Supabase auth error messages to friendlier
// text — deliberately not an exhaustive error-code table (see the task
// this was built for), just the cases a user actually hits often enough
// to be worth a clearer message. Anything else falls through to
// Supabase's own error.message as-is.
function friendlyAuthError(err) {
  const message = (err && err.message) || "Something went wrong.";
  const lower = message.toLowerCase();
  if (lower.includes("invalid login credentials")) {
    return tx("Incorrect email or password.");
  }
  if (lower.includes("email not confirmed")) {
    return tx("Please confirm your email first — check your inbox for the confirmation link.");
  }
  if (lower.includes("already registered") || lower.includes("already exists")) {
    return tx("An account with this email already exists — try signing in instead.");
  }
  return tx(message);
}

// Sub-toggle inside the password form itself: signing in vs. creating a
// new account. authPasswordFormMode is a hidden input (same "small hidden
// input tracks a mode string" pattern invoicing.js's
// invProductAmountMode already uses) rather than a second JS variable, so
// handlePasswordAuthSubmit() below can read it without any extra state
// to keep in sync.
function setPasswordFormSignUpMode(isSignUp) {
  const modeInput = document.getElementById("authPasswordFormMode");
  const submitBtn = document.getElementById("authPasswordSubmitBtn");
  const toggleLink = document.getElementById("authSignUpToggle");
  const statusEl = document.getElementById("authStatusMessage");
  if (!modeInput) return;

  modeInput.value = isSignUp ? "signup" : "signin";
  if (submitBtn) submitBtn.textContent = isSignUp ? tx("Create Account") : tx("Sign In");
  if (toggleLink) {
    toggleLink.textContent = isSignUp
      ? tx("Already have an account? Sign in")
      : tx("New here? Create an account");
  }
  if (statusEl) statusEl.textContent = "";
}

function togglePasswordSignUpMode() {
  const modeInput = document.getElementById("authPasswordFormMode");
  setPasswordFormSignUpMode(!(modeInput && modeInput.value === "signup"));
}

// Nice-to-have, not required — a plain password field would have been
// fine, but this is cheap on a mobile-first form.
function togglePasswordVisibility() {
  const input = document.getElementById("authPasswordInput");
  const icon = document.getElementById("authPasswordToggleIcon");
  if (!input) return;
  const nowShowing = input.type === "password";
  input.type = nowShowing ? "text" : "password";
  if (icon) {
    icon.classList.toggle("fa-eye", !nowShowing);
    icon.classList.toggle("fa-eye-slash", nowShowing);
  }
}

async function handlePasswordAuthSubmit(event) {
  event.preventDefault();
  const emailInput = document.getElementById("authPasswordEmailInput");
  const passwordInput = document.getElementById("authPasswordInput");
  const modeInput = document.getElementById("authPasswordFormMode");
  const statusEl = document.getElementById("authStatusMessage");
  const btn = document.getElementById("authPasswordSubmitBtn");

  const email = emailInput.value.trim();
  const password = passwordInput.value;
  if (!email || !password) return;

  const isSignUp = modeInput && modeInput.value === "signup";

  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = "";
  try {
    if (isSignUp) {
      const result = await signUpWithPassword(email, password);
      // A confirmed-immediately signup already transitions to the
      // signed-in view via onAuthStateChange; one still needing
      // confirmation stays here so the message set below is visible —
      // flip back to sign-in mode so a repeat visit doesn't look like
      // another signup attempt. Done BEFORE setting the message, not
      // after — setPasswordFormSignUpMode() clears authStatusMessage
      // itself (see its own definition), so calling it afterward would
      // immediately wipe whatever this just set.
      if (result.needsConfirmation) setPasswordFormSignUpMode(false);
      if (statusEl) {
        statusEl.textContent = result.needsConfirmation
          ? tx("Check your email to confirm your account, then sign in.")
          : tx("Account created and signed in.");
      }
    } else {
      // A successful sign-in transitions renderAuthSettings() to the
      // signed-in view immediately (via onAuthStateChange), so there's no
      // "success" message to show here — same as the existing magic-link
      // handler below only messaging on its own async-wait state.
      await signInWithPassword(email, password);
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = friendlyAuthError(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// A user-initiated click gets a much more generous bound than
// STARTUP_SYNC_TIMEOUT_MS (core/sync.js) — that one exists so app launch
// is never blocked waiting on the network, and 4s is fine for a "proceed
// with local data regardless" background attempt. Here the user is
// actively watching the button, so it needs to tolerate a genuinely slow
// (not dead) connection rather than flip back to "Sync Now" prematurely.
const SYNC_NOW_BUTTON_TIMEOUT_MS = 20000;

async function handleSyncNowClick() {
  const btn = document.getElementById("authSyncNowBtn");
  const originalLabel = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = tx("Syncing...");
  }
  try {
    // runSyncCycle() already swallows its own errors (see its try/catch)
    // and never rejects, but it can still hang indefinitely if the
    // underlying fetch never settles at all (dropped connection, a
    // backgrounded tab/app, the device sleeping mid-request) — Promise
    // rejection and Promise never-resolving are different failure modes,
    // and only the first one was handled before. Without this bound, an
    // unresolved await here left the button permanently disabled: a
    // disabled button fires no click event at all, so every subsequent
    // real click produced zero effect, zero console output, and zero
    // network activity — exactly the reported symptom — with no recovery
    // short of a full app reload. withTimeout() just stops the button
    // from waiting on it; the original call (if it was ever going to
    // finish) keeps running in the background and still applies its
    // results normally, same as the startup-sync usage of this helper.
    await withTimeout(() => runSyncCycle(), SYNC_NOW_BUTTON_TIMEOUT_MS);
  } finally {
    renderLastSyncedText();
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalLabel;
    }
  }
}

async function handleSignOutClick() {
  try {
    await signOut();
  } catch (err) {
    // Still signed in (see signOut()) — say so instead of failing silently.
    alert(
      tx("Couldn't sign out: {error}", { error: tx((err && err.message) || String(err)) }) +
        "\n" +
        tx("You're still signed in. Check your connection and try again."),
    );
    return;
  }
  _lastKnownSession = null;
  renderAuthSettings();
  // Don't leave a typed plaintext password sitting in the DOM after
  // signing out — the field is hidden again (authSignedOutSection), not
  // destroyed, so its value would otherwise persist.
  const passwordInput = document.getElementById("authPasswordInput");
  if (passwordInput) passwordInput.value = "";
}
