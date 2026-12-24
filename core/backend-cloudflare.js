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

// The deployed Worker (phase 3, 2026-12-17). A shell (or a test) may
// set window.WORKLOGPRO_API_URL before this file loads to point elsewhere,
// e.g. a staging Worker.
const CLOUDFLARE_API_URL =
  (typeof window !== "undefined" && window.WORKLOGPRO_API_URL) ||
  "https://worklogpro-api.mohammad-al-masri.workers.dev";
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
    "too-large",
    "not-found",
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

  // Receipt files (cloudflare/src/receipts.js): raw bytes, not JSON, and a
  // longer timeout than row calls since a photo can take a while on a
  // phone connection. Same auth/401/error-kind handling as request().
  const CF_RECEIPT_TIMEOUT_MS = 120000;
  async function requestRaw(method, path, blob) {
    if (!isCloudflareConfigured()) {
      throw new BackendError("other", "Cloudflare sync isn't configured yet.");
    }
    const session = readSession();
    if (!session) throw new BackendError("auth", "Not signed in");
    const headers = { Authorization: `Bearer ${session.token}` };
    if (blob) headers["Content-Type"] = blob.type || "application/octet-stream";
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), CF_RECEIPT_TIMEOUT_MS) : null;
    let res;
    try {
      res = await fetch(CLOUDFLARE_API_URL + path, {
        method,
        headers,
        body: blob || undefined,
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      throw new BackendError("network", "Can't reach the sync server. Check your connection.", err);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.ok) return res;
    let data = null;
    try {
      data = await res.json();
    } catch (e) {}
    const err = (data && data.error) || {};
    const message = err.message || `Server error (${res.status})`;
    if (res.status === 401) {
      const current = readSession();
      if (current && current.token === session.token) {
        clearSession();
        emit("signed-out");
      }
      throw new BackendError("auth", message);
    }
    throw new BackendError(KINDS.includes(err.kind) ? err.kind : "other", message);
  }

  // Uploads one receipt file. Idempotent: the same id just overwrites.
  async function putReceipt(receiptId, blob) {
    await requestRaw("PUT", `/v1/receipts/${enc(receiptId)}`, blob);
    return true;
  }

  // -> Blob, or null when the server has no file under that id.
  async function getReceipt(receiptId) {
    try {
      const res = await requestRaw("GET", `/v1/receipts/${enc(receiptId)}`);
      return await res.blob();
    } catch (err) {
      if (err && err.kind === "not-found") return null;
      throw err;
    }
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

  // Phone notifications for a forgotten timer (cloudflare/src/push.js).
  // Optional part of the contract: core/reminders.js checks for `push`.
  const push = {
    async getKey() {
      return (await request("GET", "/v1/push/key")).key;
    },
    // { endpoint, keys: { p256dh, auth }, breakMinutes, shiftHours }
    subscribe: (subscription) => request("POST", "/v1/push/subscribe", subscription),
    unsubscribe: (endpoint) => request("POST", "/v1/push/unsubscribe", { endpoint }),
    mute: (key) => request("POST", "/v1/push/mute", { key }),
    test: (endpoint) => request("POST", "/v1/push/test", { endpoint }),
  };

  // ---------------------------------------------------------------
  // Live changes (the Worker's per-user Durable Object, realtime.js)
  // ---------------------------------------------------------------

  // Same contract as backend-supabase.js's subscribe(): onRow(table, row)
  // for every inserted/updated row, onStatus("live") once connected and
  // onStatus("down", err) once if the socket drops (sync.js resubscribes
  // with backoff). -> handle { userId, close(), isLive(), isJoining(),
  // isHealthy() }, or null with no session / no WebSocket support.
  // Resolves once the socket is open or has failed (bounded), so the
  // caller's handle reflects the real state.
  //
  // The token goes in the second subprotocol (a browser WebSocket can't
  // send an Authorization header, and URLs get logged). A dead socket
  // (iOS kills a backgrounded app's sockets without a close event) is
  // caught by a ping every 25s: no message of any kind for 60s = down.
  const REALTIME_PROTOCOL = "worklogpro.v1";
  const REALTIME_OPEN_TIMEOUT_MS = 10000;
  const REALTIME_PING_MS = 25000;
  const REALTIME_STALE_MS = 60000;

  async function subscribe(tables, onRow, onStatus) {
    const s = readSession();
    if (!s || !isCloudflareConfigured() || typeof WebSocket !== "function") return null;
    const url = CLOUDFLARE_API_URL.replace(/^http/, "ws") + "/v1/realtime";
    let ws;
    try {
      ws = new WebSocket(url, [REALTIME_PROTOCOL, s.token]);
    } catch (err) {
      return null;
    }

    const wanted = new Set(tables);
    let closed = false; // closed by us: no more callbacks
    let reportedDown = false;
    let lastHeard = Date.now();
    let pingTimer = null;
    let settleOpen = null;
    const opened = new Promise((resolve) => {
      settleOpen = resolve;
    });
    const openTimer = setTimeout(() => settleOpen(), REALTIME_OPEN_TIMEOUT_MS);

    function stopPing() {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    }

    function down(err) {
      stopPing();
      settleOpen();
      if (closed || reportedDown) return;
      reportedDown = true;
      onStatus("down", err);
    }

    function isStale() {
      return Date.now() - lastHeard > REALTIME_STALE_MS;
    }

    // A row too big for one message arrives as { type: "changed" }.
    async function fetchAndApply(table, id) {
      try {
        const row = table === "user_settings" ? await getUserSettings() : id ? await getRow(table, id) : null;
        if (row && !closed) onRow(table, row);
      } catch (err) {
        console.warn("WorkLog Pro: couldn't fetch a changed row", table, err);
      }
    }

    ws.onopen = () => {
      clearTimeout(openTimer);
      lastHeard = Date.now();
      settleOpen();
      if (closed) return;
      pingTimer = setInterval(() => {
        if (isStale()) {
          try {
            ws.close();
          } catch (e) {}
          down(new Error("no response from the sync server"));
          return;
        }
        try {
          ws.send("ping");
        } catch (e) {}
      }, REALTIME_PING_MS);
      onStatus("live");
    };
    ws.onmessage = (event) => {
      lastHeard = Date.now();
      if (closed || typeof event.data !== "string" || event.data === "pong") return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (msg && msg.type === "revoked") {
        // This session signed out (on the server). sync.js resubscribes
        // only while a session exists, and the next call's 401 signs out.
        try {
          ws.close(1000, "revoked");
        } catch (e) {}
        down(new Error("signed out"));
        return;
      }
      if (!msg || !wanted.has(msg.table)) return;
      if (msg.type === "change" && msg.row) onRow(msg.table, msg.row);
      else if (msg.type === "changed") fetchAndApply(msg.table, msg.id);
    };
    ws.onerror = (event) => down(event && event.error ? event.error : new Error("realtime socket error"));
    ws.onclose = (event) => {
      clearTimeout(openTimer);
      down(new Error(`realtime socket closed (${event && event.code})`));
    };

    await opened;

    return {
      userId: s.userId,
      close() {
        closed = true;
        clearTimeout(openTimer);
        stopPing();
        try {
          ws.close(1000, "bye");
        } catch (e) {}
        return Promise.resolve();
      },
      isLive() {
        return !closed && ws.readyState === 1 && !isStale();
      },
      isJoining() {
        return !closed && ws.readyState === 0;
      },
      isHealthy() {
        return !closed && (ws.readyState === 0 || (ws.readyState === 1 && !isStale()));
      },
    };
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
    putReceipt,
    getReceipt,
    push,
  };
})();
