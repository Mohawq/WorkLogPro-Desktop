// core/backend-supabase.js — the Supabase implementation of `window.backend`,
// the one interface every server call in core/ is meant to go through.
//
// Why this exists: the plan is to move off Supabase (and Vercel) at some
// point. Today Supabase calls are spread over core/sync.js, core/auth.js
// and core/invoicing.js. This file collects them behind one small object
// so a future server only needs a new backend-<name>.js that honours the
// same contract, plus a server that provides what's listed below.
//
// Boundary: TRANSPORT ONLY. Last-write-wins guards, tombstones, conflict
// records, toParams()/apply*Row() and the local<->server project id
// translation all stay in core/sync.js — those are the app's rules, not
// Supabase's. Rows passed in and out of here are the snake_case "wire rows"
// of the server contract (clock_in, project_id, line_items, ...).
//
// Server contract (what any replacement backend must provide):
//   1. Tables projects/shifts/expenses/invoices/user_settings, each with
//      id uuid, user_id, updated_at (CLIENT edit time, never replaced by
//      the server) and deleted_at.
//   2. Ownership: user_id set server-side from the signed-in user; every
//      read, write and change event limited to the caller's own rows.
//   3. LWW upsert per table: insert by id, or update only when the incoming
//      updated_at is newer. Returns the row when written, nothing when stale.
//   4. Null-safe updates: null project_id / hourly_rate keep the stored
//      value; deleted_at always written (null un-deletes); invoice_number
//      never changed after insert; allow_duplicate_number kept when not sent.
//   5. Uniqueness, reported as distinguishable errors: one active
//      non-deleted shift per user; one invoice_number per user unless
//      allow_duplicate_number.
//   6. An atomic per-user next-invoice-number function.
//   7. A per-user change feed (insert/update), at-least-once.
//   8. A server-set server_updated_at (arrival time) used as pull cursor.
//   9. A daily job emptying rows soft-deleted >= 7 days ago (id, deleted_at
//      and updated_at stay) and hard-deleting them after 180 days. Supabase
//      hard-deletes after 7 days, so there a device that was off for longer
//      brings deleted records back.
//  10. Reading the caller's invoices that have a given invoice_number,
//      deleted ones included (listInvoicesByNumber). Supabase's unique
//      index counts soft-deleted rows, so sync.js needs to tell "taken by
//      a deleted invoice" from a real duplicate.
//   Auth: email + password sign-up (optional confirmation), sign-in,
//   sign-out, a session that survives restarts, automatic token refresh.
//
// Errors: every method either returns plain data or throws a BackendError
// whose `kind` is one of:
//   "duplicate-invoice-number" — invoice number collision (Postgres 23505)
//   "active-shift-exists"      — one-active-shift index hit (Postgres 23505)
//   "unsupported-field"        — RPC lacks a parameter (PostgREST PGRST202,
//                                e.g. migration 007 not applied yet)
//   "network"                  — fetch failed / offline
//   "auth"                     — missing or expired session
//   "other"                    — anything else
// No Supabase object or error code is meant to leave this file.
//
// Status (done 2026-12-17): nothing else in core/ touches the Supabase
// client or isSupabaseConfigured() — sync.js, auth.js, invoicing.js and
// ui.js only use window.backend (and sync.js's backendReady()). A new
// backend is a backend-<name>.js that defines the same window.backend and
// is loaded in place of this file. tests/helpers/fake-backend.js is an
// in-memory implementation of this contract, used by the two-device tests.
// initSupabaseClient()/_supabaseClient stay global so tests can swap in a
// fake client.
//
// Must load after the Supabase CDN script and before core/sync.js.

// Safe to hardcode (not secret) — Supabase RLS is what actually protects
// the data, same as every anon-key Supabase client.
const SUPABASE_URL = "https://rawnbsszzdnoeeuzekce.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJhd25ic3N6emRub2VldXpla2NlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYwOTI3MzIsImV4cCI6MjEwMTY2ODczMn0.cbC5LHzuSZraVBjO52hT-Yw0y9LZS40cktVkFcz5Dgk";

let _supabaseClient = null;
let _supabaseConfigWarned = false;

function isSupabaseConfigured() {
  const configured =
    !SUPABASE_URL.includes("YOUR-PROJECT-REF") &&
    !SUPABASE_ANON_KEY.includes("YOUR-ANON-KEY");
  if (!configured && !_supabaseConfigWarned) {
    _supabaseConfigWarned = true;
    console.warn(
      "WorkLog Pro: Supabase sync is not configured — set SUPABASE_URL/SUPABASE_ANON_KEY in core/backend-supabase.js. Sync stays disabled until then.",
    );
  }
  return configured;
}

// The single Supabase client for the whole app (one auth session, one
// realtime socket). Kept as a global with its original name so existing
// callers in sync.js/auth.js/invoicing.js keep working until they move to
// window.backend.
function initSupabaseClient() {
  if (!_supabaseClient && typeof supabase !== "undefined") {
    _supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }
  return _supabaseClient;
}

class BackendError extends Error {
  constructor(kind, message, cause) {
    super(message || kind);
    this.name = "BackendError";
    this.kind = kind;
    this.cause = cause;
  }
}

(function () {
  const RPC_BY_TABLE = {
    projects: "upsert_project",
    shifts: "upsert_shift",
    expenses: "upsert_expense",
    invoices: "upsert_invoice",
  };

  const AUTH_EVENTS = {
    SIGNED_IN: "signed-in",
    SIGNED_OUT: "signed-out",
    TOKEN_REFRESHED: "refreshed",
  };

  // Pull cursor. server_updated_at (migration 005) orders rows by arrival
  // at the server; updated_at is client edit time, so a late push or a
  // device with a slow clock can land behind an advanced cursor. Probed
  // once per session via SQLSTATE 42703 (column missing). See the long
  // comment above fetchChangedRows() in sync.js for the full history.
  let _serverCursorColumnAvailable = null; // null = not probed yet
  const SERVER_CURSOR_OVERLAP_MS = 60 * 1000;
  const FALLBACK_CURSOR_OVERLAP_MS = 15 * 60 * 1000;

  function client() {
    return initSupabaseClient();
  }

  function requireClient() {
    const c = client();
    if (!c) throw new BackendError("other", "Supabase isn't configured yet.");
    return c;
  }

  function msToISO(ms) {
    if (ms === null || ms === undefined) return null;
    return new Date(ms).toISOString();
  }

  // Maps a Supabase/PostgREST/Postgres error to a BackendError. `table` is
  // needed because the same 23505 means two different things.
  function toBackendError(error, table) {
    if (error instanceof BackendError) return error;
    const code = error && error.code;
    const message = String((error && error.message) || error || "");
    if (code === "23505" && table === "invoices") {
      return new BackendError("duplicate-invoice-number", message, error);
    }
    if (code === "23505" && table === "shifts") {
      return new BackendError("active-shift-exists", message, error);
    }
    if (code === "PGRST202" || /allow_duplicate_number/.test(message)) {
      return new BackendError("unsupported-field", message, error);
    }
    if (
      code === "PGRST301" ||
      code === "PGRST302" ||
      (error && error.status === 401) ||
      /JWT/i.test(message)
    ) {
      return new BackendError("auth", message, error);
    }
    if (
      (error && error.name === "TypeError") ||
      /Failed to fetch|NetworkError|Load failed|network/i.test(message)
    ) {
      return new BackendError("network", message, error);
    }
    return new BackendError("other", message, error);
  }

  function normalizeSession(session) {
    if (!session || !session.user) return null;
    return { userId: session.user.id, email: session.user.email || null };
  }

  // A wire row -> RPC named params. null values are sent; undefined keys
  // are omitted. That keeps both existing rules: upsert_shift always gets
  // p_hourly_rate (null is fine, a missing key is ambiguous — PGRST203),
  // and p_allow_duplicate_number is only sent for a flagged invoice.
  function rowToParams(row) {
    const params = {};
    Object.keys(row).forEach((key) => {
      if (row[key] !== undefined) params[`p_${key}`] = row[key];
    });
    return params;
  }

  // ---------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------

  const auth = {
    // -> { needsConfirmation, user: { userId, email } | null }
    async signUp(email, password) {
      const c = requireClient();
      const { data, error } = await c.auth.signUp({ email, password });
      if (error) throw error; // auth errors keep their message for friendlyAuthError()
      // Supabase's anti-enumeration behavior: re-signing-up a CONFIRMED
      // email returns success with an empty identities array.
      if (
        data.user &&
        Array.isArray(data.user.identities) &&
        data.user.identities.length === 0
      ) {
        throw new Error("An account with this email already exists.");
      }
      return {
        needsConfirmation: !data.session,
        user: data.user
          ? { userId: data.user.id, email: data.user.email || null }
          : null,
      };
    },

    async signIn(email, password) {
      const c = requireClient();
      const { error } = await c.auth.signInWithPassword({ email, password });
      if (error) throw error;
    },

    async signOut() {
      const c = client();
      if (!c) return;
      const { error } = await c.auth.signOut();
      if (error) throw error;
    },

    // -> { userId, email } | null
    async getSession() {
      const c = client();
      if (!c) return null;
      const {
        data: { session },
      } = await c.auth.getSession();
      return normalizeSession(session);
    },

    // cb(session, event) — event is "signed-in" | "signed-out" |
    // "refreshed" | "other". Returns { unsubscribe() }.
    onChange(cb) {
      const c = client();
      if (!c) return { unsubscribe() {} };
      const {
        data: { subscription },
      } = c.auth.onAuthStateChange((event, session) =>
        cb(normalizeSession(session), AUTH_EVENTS[event] || "other"),
      );
      return subscription;
    },
  };

  // ---------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------

  // -> { applied: true, row } | { applied: false } (stale: server newer)
  async function upsert(table, row) {
    const rpcName = RPC_BY_TABLE[table];
    if (!rpcName) throw new BackendError("other", `Unknown table: ${table}`);
    const c = requireClient();
    // Supabase's upsert_expense has no receipt columns (receipt sync is
    // Cloudflare-only, R2): drop them rather than fail with PGRST202.
    if (table === "expenses") {
      row = { ...row };
      delete row.receipt_id;
      delete row.file_name;
      delete row.file_type;
    }
    const { data, error } = await c.rpc(rpcName, rowToParams(row));
    if (error) throw toBackendError(error, table);
    if (!data || data.length === 0) return { applied: false };
    return { applied: true, row: data[0] };
  }

  // -> [{ id, deleted_at, allow_duplicate_number }], deleted rows included
  // (contract item 10). allow_duplicate_number may be missing before 007.
  async function listInvoicesByNumber(invoiceNumber) {
    const c = requireClient();
    const { data, error } = await c
      .from("invoices")
      .select("*")
      .eq("invoice_number", invoiceNumber);
    if (error) throw toBackendError(error, "invoices");
    return (data || []).map((r) => ({
      id: r.id,
      deleted_at: r.deleted_at || null,
      allow_duplicate_number: !!r.allow_duplicate_number,
    }));
  }

  async function getRow(table, id) {
    const c = requireClient();
    const { data, error } = await c
      .from(table)
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) throw toBackendError(error, table);
    return data || null;
  }

  // cursorMs is sync.js's syncCursor (ms of the newest cursor value seen),
  // 0/null for a full pull. The overlap window is applied here because it
  // depends on which cursor column is in use.
  // -> { rows, cursorField } where cursorField names the row field the
  // caller should advance its cursor from.
  async function listChangedSince(table, cursorMs) {
    const c = requireClient();
    if (_serverCursorColumnAvailable !== false) {
      const since = cursorMs ? cursorMs - SERVER_CURSOR_OVERLAP_MS : 0;
      const { data, error } = await c
        .from(table)
        .select("*")
        .gt("server_updated_at", msToISO(since));
      if (!error) {
        _serverCursorColumnAvailable = true;
        return { rows: data || [], cursorField: "server_updated_at" };
      }
      if (error.code !== "42703") throw toBackendError(error, table);
      _serverCursorColumnAvailable = false;
    }
    const since = cursorMs ? cursorMs - FALLBACK_CURSOR_OVERLAP_MS : 0;
    const { data, error } = await c
      .from(table)
      .select("*")
      .gt("updated_at", msToISO(since));
    if (error) throw toBackendError(error, table);
    return { rows: data || [], cursorField: "updated_at" };
  }

  // -> [{ id, updated_at }] for every row the caller owns (deleted included)
  async function listIdsAndTimestamps(table) {
    const c = requireClient();
    const { data, error } = await c.from(table).select("id, updated_at");
    if (error) throw toBackendError(error, table);
    return data || [];
  }

  // Active, non-deleted shifts, newest updated_at first. limit optional.
  async function listActiveShifts(limit) {
    const c = requireClient();
    let query = c
      .from("shifts")
      .select("*")
      .eq("status", "active")
      .is("deleted_at", null)
      .order("updated_at", { ascending: false });
    if (limit) query = query.limit(limit);
    const { data, error } = await query;
    if (error) throw toBackendError(error, "shifts");
    return data || [];
  }

  async function getUserSettings() {
    const c = requireClient();
    const { data, error } = await c
      .from("user_settings")
      .select("*")
      .maybeSingle();
    if (error) throw toBackendError(error, "user_settings");
    return data || null;
  }

  // row: { business_name, signature_image, updated_at }
  // -> { applied: true, row } | { applied: false }
  async function upsertUserSettings(row) {
    const c = requireClient();
    const { data, error } = await c.rpc(
      "upsert_user_settings",
      rowToParams(row),
    );
    if (error) throw toBackendError(error, "user_settings");
    if (!data || data.length === 0) return { applied: false };
    return { applied: true, row: data[0] };
  }

  // -> integer, atomic per user
  async function nextInvoiceNumber() {
    const c = requireClient();
    const { data, error } = await c.rpc("get_next_invoice_number");
    if (error) throw toBackendError(error, "invoices");
    if (data === null || data === undefined) {
      throw new BackendError("other", "get_next_invoice_number returned nothing");
    }
    return data;
  }

  // ---------------------------------------------------------------
  // Live changes
  // ---------------------------------------------------------------

  // Opens one per-user change feed over `tables`.
  //   onRow(table, row)      — an inserted/updated row (hard DELETEs, which
  //                            only come from the 7-day purge, are skipped)
  //   onStatus(status, err)  — "live" once subscribed, "down" on
  //                            error/timeout/close (caller decides whether
  //                            and when to resubscribe)
  // -> handle { userId, close(), isLive(), isJoining(), isHealthy() } or
  // null if there's no session or no realtime support. close() returns a
  // promise that resolves once the channel is fully removed; callers await
  // it before opening the next feed.
  //
  // supabase-js 2.120.0 specifics this depends on (checked against the
  // vendored build, vendor/supabase-js-2.120.0.min.js — re-check before
  // upgrading):
  // - client.channel(topic) returns the EXISTING channel object if one with
  //   that topic is still registered. A fixed topic could therefore hand
  //   back a channel that's still leaving: new bindings pile onto it and
  //   subscribe() silently does nothing. Hence a unique topic per feed.
  // - removeChannel() waits for the server to acknowledge the unsubscribe
  //   and only tears down on "ok". The channel leaves client.getChannels()
  //   only when its close event fires. After a timeout or error it stays
  //   registered for good, so close() force-removes it.
  // Fixed 2026-12-09: the old fixed topic + un-awaited removal was the
  // suspected cause of the desktop renderer crashes.
  const REALTIME_TEARDOWN_TIMEOUT_MS = 5000;
  let _feedGen = 0;

  // Resolves with the promise's value, or undefined after timeoutMs.
  function settleWithin(promiseFactory, timeoutMs) {
    let timer;
    return Promise.race([
      Promise.resolve().then(promiseFactory),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  function countBindings(channel) {
    if (!channel || !channel.bindings) return 0;
    return Object.values(channel.bindings).reduce(
      (n, list) => n + (Array.isArray(list) ? list.length : 0),
      0,
    );
  }

  function channelCount(c) {
    try {
      return typeof c.getChannels === "function" ? c.getChannels().length : -1;
    } catch (err) {
      return -1;
    }
  }

  function forceRemoveChannel(c, channel) {
    // teardown() destroys the channel's pending pushes and bindings (its
    // close handler included), but doesn't take it out of the client's
    // list, so remove it explicitly too.
    try {
      if (typeof channel.teardown === "function") channel.teardown();
    } catch (err) {}
    try {
      const rt = c.realtime;
      if (!rt) return;
      if (typeof rt._remove === "function") {
        rt._remove(channel); // filters by topic, which is unique per feed
      } else if (Array.isArray(rt.channels)) {
        rt.channels = rt.channels.filter((ch) => ch !== channel);
      }
    } catch (err) {}
  }

  async function removeChannelFully(c, channel) {
    let status;
    try {
      status = await settleWithin(
        () => c.removeChannel(channel),
        REALTIME_TEARDOWN_TIMEOUT_MS,
      );
    } catch (err) {
      status = "error";
    }
    let stillRegistered = true;
    try {
      stillRegistered = c.getChannels().includes(channel);
    } catch (err) {}
    if (status !== "ok" || stillRegistered) {
      if (status !== "ok") {
        console.warn(
          `WorkLog Pro: realtime unsubscribe ${status === undefined ? "timed out" : status} — force-removing the channel.`,
        );
      }
      forceRemoveChannel(c, channel);
    }
  }

  async function subscribe(tables, onRow, onStatus) {
    const c = client();
    if (!c || typeof c.channel !== "function") return null;
    const {
      data: { session },
    } = await c.auth.getSession();
    if (!session || !session.user) return null;

    // postgres_changes are RLS-checked against the socket's JWT — make
    // sure it's this session's token, not the anon key, before joining.
    // (async in 2.120.0; the join payload is built from the token at
    // subscribe time)
    try {
      if (c.realtime && typeof c.realtime.setAuth === "function") {
        await settleWithin(
          () => c.realtime.setAuth(session.access_token),
          REALTIME_TEARDOWN_TIMEOUT_MS,
        );
      }
    } catch (err) {}

    const gen = ++_feedGen;
    const userId = session.user.id;
    const filter = `user_id=eq.${userId}`;
    const channel = c.channel(`worklogpro-sync-${userId}-${gen}`);
    let closed = false;
    let closing = null;
    tables.forEach((table) => {
      channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table, filter },
        (payload) => {
          if (closed || !payload || payload.eventType === "DELETE") return;
          if (payload.new) onRow(table, payload.new);
        },
      );
    });

    channel.subscribe((status, err) => {
      if (closed) return;
      if (status === "SUBSCRIBED") onStatus("live");
      else if (
        status === "CHANNEL_ERROR" ||
        status === "TIMED_OUT" ||
        status === "CLOSED"
      ) {
        onStatus("down", err);
      }
    });

    const count = channelCount(c);
    const line = `[realtime] subscribed gen=${gen} channels=${count} bindings=${countBindings(channel)}`;
    if (count === 1) console.info(line);
    else console.warn(`${line} — expected exactly 1 channel`);

    function socketState() {
      const rt = c.realtime;
      try {
        if (rt && typeof rt.isConnected === "function") {
          return {
            connected: rt.isConnected(),
            connecting:
              typeof rt.isConnecting === "function" && rt.isConnecting(),
          };
        }
      } catch (err) {}
      return { connected: true, connecting: false };
    }

    return {
      userId,
      // Idempotent; resolves once the channel is out of the client's list.
      close() {
        closed = true; // set first, so this channel's own CLOSED callback is ignored
        if (!closing) closing = removeChannelFully(c, channel);
        return closing;
      },
      // iOS can leave a channel claiming "joined" on a dead socket, so
      // the socket's own state is checked too.
      isLive() {
        return channel.state === "joined" && socketState().connected;
      },
      isJoining() {
        return channel.state === "joining";
      },
      // Joined or joining, on a connected or still-connecting socket (a
      // channel that was just created sits in "joining" while the socket
      // opens) — i.e. not worth tearing down on resume.
      isHealthy() {
        const s = socketState();
        return (
          (channel.state === "joined" || channel.state === "joining") &&
          (s.connected || s.connecting)
        );
      },
    };
  }

  window.backend = {
    name: "supabase",
    isConfigured: isSupabaseConfigured,
    auth,
    upsert,
    getRow,
    listInvoicesByNumber,
    listChangedSince,
    listIdsAndTimestamps,
    listActiveShifts,
    getUserSettings,
    upsertUserSettings,
    nextInvoiceNumber,
    subscribe,
  };
})();
