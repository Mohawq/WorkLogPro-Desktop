// core/backend-cloudflare.js — the Cloudflare implementation of
// `window.backend` (same contract as core/backend-supabase.js; read that
// file's header for the full list). It talks to the Worker in cloudflare/
// over plain fetch + JSON with a bearer token. No library.
//
// NOT LOADED by either shell yet. Switching is phase 5 of the Cloudflare
// move: the shells (and the service worker's SHELL_ASSETS) load this file
// instead of backend-supabase.js, never both (both declare BackendError).
//
// Transport only, like the Supabase adapter: LWW, tombstones, conflicts
// and toParams()/apply*Row() stay in core/sync.js.
//
// Session: { token, userId, email, expiresAt } in localStorage under
// CF_SESSION_KEY. getSession() reads it without the network, so the app
// starts signed in while offline. The server decides expiry: any 401 on a
// signed-in call clears the stored session and emits "signed-out" (the
// pending-ops queue is NOT cleared then — only an explicit signOut() does
// that, in core/auth.js — so nothing queued is lost; reconcile re-pushes
// after the next sign-in).

// Set in phase 3 to the deployed Worker's URL. A shell (or a test) may
// set window.WORKLOGPRO_API_URL before this file loads to point elsewhere,
// e.g. a staging Worker.
const CLOUDFLARE_API_URL =
  (typeof window !== "undefined" && window.WORKLOGPRO_API_URL) ||
  "https://YOUR-WORKER.workers.dev";
const CF_SESSION_KEY = "worklogpro_cf_session";
const CF_REQUEST_TIMEOUT_MS = 15000;

let _cloudflareConfigWarned = false;

function isCloudflareConfigured() {
  const configured = !CLOUDFLARE_API_URL.includes("YOUR-WORKER");
  if (!configured && !_cloudflareConfigWarned) {
    _cloudflareConfigWarned = true;
    console.warn(
      "WorkLog Pro: Cloudflare sync is not configured — set CLOUDFLARE_API_URL in core/backend-cloudflare.js. Sync stays disabled until then.",
    );
  }
  return configured;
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
  const KINDS = [
    "duplicate-invoice-number",
    "active-shift-exists",
    "unsupported-field",
    "network",
    "auth",
    "other",
  ];
  // Same overlap as the Supabase adapter's server cursor: re-pulled rows
  // are harmless no-ops, and it covers rows written in the same
  // millisecond the cursor was read.
  const CURSOR_OVERLAP_MS = 60 * 1000;

  const listeners = new Set();

  function readSession() {
    try {
      const raw = localStorage.getItem(CF_SESSION_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      return s && s.token && s.userId ? s : null;
    } catch (e) {
      return null;
    }
  }

  function writeSession(s) {
    localStorage.setItem(CF_SESSION_KEY, JSON.stringify(s));
  }

  function clearSession() {
    localStorage.removeItem(CF_SESSION_KEY);
  }

  function publicSession(s) {
    return s ? { userId: s.userId, email: s.email || null } : null;
  }

  // Async like supabase-js's events, so a caller's own code after
  // signIn() runs before the listeners do.
  function emit(event) {
    const session = publicSession(readSession());
    Promise.resolve().then(() => {
      listeners.forEach((cb) => {
        try {
          cb(session, event);
        } catch (e) {
          console.error("WorkLog Pro: auth listener failed", e);
        }
      });
    });
  }

  // One API call. Throws BackendError; auth endpoints (sign-in/up) throw a
  // plain Error with the server's message instead, for friendlyAuthError().
  async function request(method, path, body, { authed = true, authCall = false } = {}) {
    if (!isCloudflareConfigured()) {
      throw new BackendError("other", "Cloudflare sync isn't configured yet.");
    }
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let session = null;
    if (authed) {
      session = readSession();
      if (!session) throw new BackendError("auth", "Not signed in");
      headers.Authorization = `Bearer ${session.token}`;
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), CF_REQUEST_TIMEOUT_MS) : null;
    let res;
    try {
      res = await fetch(CLOUDFLARE_API_URL + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      const message = "Can't reach the sync server. Check your connection.";
      if (authCall) throw new Error(message);
      throw new BackendError("network", message, err);
    } finally {
      if (timer) clearTimeout(timer);
    }

    let data = null;
    try {
      data = await res.json();
    } catch (e) {}
    if (res.ok) return data || {};

    const err = (data && data.error) || {};
    const message = err.message || `Server error (${res.status})`;
    if (authCall) throw new Error(message);
    if (res.status === 401 && authed) {
      // Only drop the session the request was made with (a sign-in that
      // happened meanwhile must survive a late 401 from the old one).
      const current = readSession();
      if (current && session && current.token === session.token) {
        clearSession();
        emit("signed-out");
      }
      throw new BackendError("auth", message);
    }
    throw new BackendError(KINDS.includes(err.kind) ? err.kind : "other", message);
  }

  function enc(part) {
    return encodeURIComponent(String(part));
  }

  // ---------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------

  function storeSignIn(data) {
    writeSession({
      token: data.session.token,
      expiresAt: data.session.expiresAt,
      userId: data.user.userId,
      email: data.user.email,
    });
    emit("signed-in");
    return { userId: data.user.userId, email: data.user.email };
  }

  const auth = {
    // -> { needsConfirmation: false, user } (no email confirmation: sign-up
    // is limited to the Worker's SIGNUP_ALLOWLIST instead)
    async signUp(email, password) {
      const data = await request("POST", "/v1/auth/signup", { email, password }, {
        authed: false,
        authCall: true,
      });
      return { needsConfirmation: false, user: storeSignIn(data) };
    },

    async signIn(email, password) {
      const data = await request("POST", "/v1/auth/signin", { email, password }, {
        authed: false,
        authCall: true,
      });
      storeSignIn(data);
    },

    // Local sign-out always happens, even offline; the server call just
    // revokes the token there too.
    async signOut() {
      const s = readSession();
      if (!s) return;
      clearSession();
      emit("signed-out");
      if (!isCloudflareConfigured()) return;
      try {
        await fetch(CLOUDFLARE_API_URL + "/v1/auth/signout", {
          method: "POST",
          headers: { Authorization: `Bearer ${s.token}` },
        });
      } catch (e) {}
    },

    // -> { userId, email } | null, from local storage only.
    async getSession() {
      if (!isCloudflareConfigured()) return null;
      return publicSession(readSession());
    },

    // cb(session, event) — "signed-in" | "signed-out". -> { unsubscribe() }
    onChange(cb) {
      listeners.add(cb);
      return {
        unsubscribe() {
          listeners.delete(cb);
        },
      };
    },
  };

  // ---------------------------------------------------------------
  // Data (same return shapes as backend-supabase.js)
  // ---------------------------------------------------------------

  async function upsert(table, row) {
    const data = await request("POST", `/v1/rows/${enc(table)}`, row);
    return data.applied ? { applied: true, row: data.row } : { applied: false };
  }

  async function getRow(table, id) {
    const data = await request("GET", `/v1/rows/${enc(table)}/${enc(id)}`);
    return data.row || null;
  }

  async function listChangedSince(table, cursorMs) {
    const since = cursorMs ? Math.max(0, cursorMs - CURSOR_OVERLAP_MS) : 0;
    const data = await request("GET", `/v1/changes/${enc(table)}?since=${since}`);
    return { rows: data.rows || [], cursorField: data.cursorField || "server_updated_at" };
  }

  async function listIdsAndTimestamps(table) {
    const data = await request("GET", `/v1/ids/${enc(table)}`);
    return data.rows || [];
  }

  async function listActiveShifts(limit) {
    const q = limit ? `?limit=${enc(limit)}` : "";
    const data = await request("GET", `/v1/active-shifts${q}`);
    return data.rows || [];
  }

  async function listInvoicesByNumber(invoiceNumber) {
    const data = await request("GET", `/v1/invoices/by-number/${enc(invoiceNumber)}`);
    return data.rows || [];
  }

  async function getUserSettings() {
    const data = await request("GET", "/v1/settings");
    return data.row || null;
  }

  async function upsertUserSettings(row) {
    const data = await request("PUT", "/v1/settings", row);
    return data.applied ? { applied: true, row: data.row } : { applied: false };
  }

  async function nextInvoiceNumber() {
    const data = await request("POST", "/v1/invoice-number", {});
    if (!Number.isInteger(data.number)) {
      throw new BackendError("other", "The server returned no invoice number");
    }
    return data.number;
  }

  // Realtime is phase 2 (a Durable Object per user). Until then there is
  // no feed: sync.js treats null as "no realtime" and relies on instant
  // push, resume catch-ups and the 30s foreground poll.
  async function subscribe() {
    return null;
  }

  window.backend = {
    name: "cloudflare",
    isConfigured: isCloudflareConfigured,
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
