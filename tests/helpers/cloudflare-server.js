// The real Cloudflare Worker (cloudflare/src/worker.js) on a local SQLite
// D1 (./d1-sqlite.js), wrapped in the same interface as
// fake-backend.js's createFakeServer(), so the two-device scenarios run
// against it unchanged. Each device loads the real client adapter,
// core/backend-cloudflare.js, and its fetch() is routed straight into the
// Worker's handler — real requests and responses, no network.
//
// Realtime: the real UserHub Durable Object class (cloudflare/src/
// realtime.js) runs here with a stand-in ctx (the Hibernation API calls it
// uses), and each device gets a stand-in WebSocket whose upgrade request
// goes through the Worker's real /v1/realtime route. Messages the hub
// sends wait in that socket's feed until deliverRealtime(), the same
// test-controlled ordering as fake-backend.js.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { createD1, sqliteAvailable } = require("./d1-sqlite.js");
const { createClock } = require("./fake-backend.js");

const ROOT = path.join(__dirname, "..", "..");
const SCHEMA = fs.readFileSync(path.join(ROOT, "cloudflare", "schema.sql"), "utf8");
const API = "https://worklogpro-api.test";
const TABLES = ["projects", "shifts", "expenses", "invoices"];

let workerModule = null;
async function loadWorker() {
  if (!workerModule) {
    workerModule = await import(pathToFileURL(path.join(ROOT, "cloudflare", "src", "worker.js")).href);
  }
  return workerModule;
}

// --- Stand-ins for the Workers runtime's WebSocket pieces -------------

// The runtime's auto-response pair (ping -> pong without waking the hub).
class WebSocketRequestResponsePair {
  constructor(request, response) {
    this.request = request;
    this.response = response;
  }
}

// new WebSocketPair() -> { 0: client end, 1: server end }. The server end
// is what the hub accepts; the client end is handed to the device socket.
class WebSocketPair {
  constructor() {
    const client = {
      device: null, // the device's FakeWebSocket once connected
      serverEnd: null,
      toServer(msg) {
        const hubCtx = this.serverEnd.ctx;
        const auto = hubCtx && hubCtx.autoResponse;
        if (auto && msg === auto.request) this.serverEnd.send(auto.response);
        else if (hubCtx) hubCtx.hub.webSocketMessage(this.serverEnd, msg);
      },
      clientClosed(code, reason) {
        const server = this.serverEnd;
        if (server.closed) return;
        server.closed = true;
        if (server.ctx) server.ctx.hub.webSocketClose(server, code, reason, true);
      },
    };
    const server = {
      closed: false,
      tags: [],
      ctx: null,
      send(msg) {
        if (this.closed || !client.device) throw new Error("WebSocket is closed");
        client.device._fromServer(msg);
      },
      close(code, reason) {
        if (this.closed) return;
        this.closed = true;
        if (client.device) client.device._closedByServer(code, reason);
      },
    };
    client.serverEnd = server;
    this[0] = client;
    this[1] = server;
  }
}

// env.HUB: idFromName/get like a Durable Object namespace, one UserHub
// per user, each with a ctx that implements the Hibernation API calls.
function createHubNamespace(UserHub, getEnv) {
  const hubs = new Map();
  function instance(id) {
    if (!hubs.has(id)) {
      const sockets = [];
      const ctx = {
        hub: null,
        autoResponse: null,
        acceptWebSocket(ws, tags = []) {
          ws.tags = tags;
          ws.ctx = ctx;
          sockets.push(ws);
        },
        getWebSockets(tag) {
          return sockets.filter((w) => !w.closed && (!tag || w.tags.includes(tag)));
        },
        setWebSocketAutoResponse(pair) {
          ctx.autoResponse = pair;
        },
      };
      ctx.hub = new UserHub(ctx, getEnv());
      hubs.set(id, ctx);
    }
    return hubs.get(id);
  }
  return {
    hubs,
    idFromName: (name) => `hub:${name}`,
    get(id) {
      return { fetch: (url, init) => instance(id).hub.fetch(new Request(url, init)) };
    },
  };
}

const sha256Hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

/**
 * @param {object} opts
 * @param {object} [opts.clock] createClock()
 * @param {number} [opts.firstInvoiceNumber=1]
 * Other fake-server options (allowDuplicateNumberSupported,
 * uniqueNumberIncludesDeleted) describe Supabase states that don't exist
 * here and are ignored.
 */
async function createCloudflareServer({ clock, firstInvoiceNumber = 1 } = {}) {
  if (!clock) clock = createClock();
  globalThis.WebSocketPair = WebSocketPair;
  globalThis.WebSocketRequestResponsePair = WebSocketRequestResponsePair;
  const worker = await loadWorker();
  const db = createD1();
  db.raw.exec(SCHEMA);
  const env = {
    DB: db,
    NOW: () => clock.now(),
    SIGNUP_ALLOWLIST: "owner@example.com",
    PBKDF2_ITERATIONS: "1000", // fast tests; production uses 100,000
    // Node can't build a 101 Response: receive the socket directly.
    TEST_UPGRADE: (webSocket, protocol) => ({ status: 101, webSocket, protocol }),
  };
  env.HUB = createHubNamespace(worker.UserHub, () => env);
  // R2 stand-in (binding RECEIPTS): the three calls receipts.js and the
  // purge use. r2.objects is the bucket, key -> { bytes, contentType }.
  const r2 = {
    objects: new Map(),
    async put(key, bytes, opts = {}) {
      const contentType = opts.httpMetadata && opts.httpMetadata.contentType;
      r2.objects.set(key, { bytes: new Uint8Array(bytes.slice(0)), contentType });
      return {};
    },
    async get(key) {
      const o = r2.objects.get(key);
      return o ? { body: o.bytes.slice(), httpMetadata: { contentType: o.contentType } } : null;
    },
    async delete(keys) {
      [].concat(keys).forEach((k) => r2.objects.delete(k));
    },
  };
  env.RECEIPTS = r2;
  const feeds = new Set(); // one per open device socket: { pending: [{ table, raw }] }
  const users = new Map(); // test label ("u1") -> server user id
  const counterSeed = firstInvoiceNumber - 1;
  const log = [];

  function userFor(label) {
    if (!users.has(label)) {
      const id = crypto.randomUUID();
      db.raw
        .prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, NULL, ?)")
        .run(id, `${label}@example.com`, new Date(clock.peek()).toISOString());
      if (counterSeed > 0) {
        db.raw.prepare("INSERT INTO invoice_counters (user_id, n) VALUES (?, ?)").run(id, counterSeed);
      }
      users.set(label, id);
    }
    return users.get(label);
  }

  // A signed-in session for this device, written straight into D1 and the
  // device's localStorage (the sign-in flow itself has its own tests).
  function signInDevice(h, label) {
    const userId = userFor(label);
    const token = crypto.randomBytes(32).toString("base64url");
    const now = new Date(clock.peek()).toISOString();
    db.raw
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sha256Hex(token), userId, now, now, "2999-01-01T00:00:00.000Z");
    h.localStorage.setItem(
      "worklogpro_cf_session",
      JSON.stringify({ token, userId, email: `${label}@example.com`, expiresAt: null }),
    );
  }

  function fetchFor(isOnline) {
    return async (url, init = {}) => {
      if (!isOnline()) throw new TypeError("Failed to fetch");
      const u = String(url);
      if (!u.startsWith(API)) throw new TypeError(`unexpected URL ${u}`);
      log.push({ method: init.method || "GET", path: u.slice(API.length) });
      const req = new Request(u, {
        method: init.method || "GET",
        headers: init.headers,
        body: init.body,
      });
      return worker.handleFetch(req, env);
    };
  }

  // The WebSocket a device's core sees (window.WebSocket).
  function webSocketFor(isOnline) {
    return class FakeWebSocket {
      constructor(url, protocols) {
        this.url = String(url);
        this.readyState = 0;
        this.protocol = "";
        this.feed = { socket: this, pending: [] };
        this.onopen = this.onmessage = this.onerror = this.onclose = null;
        Promise.resolve().then(() => this._connect([].concat(protocols || [])));
      }
      async _connect(protocols) {
        if (!isOnline()) return this._fail();
        let res;
        try {
          res = await worker.handleFetch(
            new Request(this.url.replace(/^ws/, "http"), {
              headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols.join(", ") },
            }),
            env,
          );
        } catch (err) {
          return this._fail();
        }
        if (this.readyState !== 0) return; // closed while connecting
        if (!res || res.status !== 101 || !protocols.includes(res.protocol)) return this._fail();
        this.end = res.webSocket;
        this.end.device = this;
        this.protocol = res.protocol;
        this.readyState = 1;
        feeds.add(this.feed);
        if (this.onopen) this.onopen({});
      }
      isOnline() {
        return isOnline();
      }
      _fail() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        if (this.onerror) this.onerror({});
        if (this.onclose) this.onclose({ code: 1006 });
      }
      _fromServer(raw) {
        let table = null;
        try {
          table = JSON.parse(raw).table || null;
        } catch (e) {}
        this.feed.pending.push({ table, raw });
      }
      _closedByServer(code, reason) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        feeds.delete(this.feed);
        if (this.onclose) this.onclose({ code, reason });
      }
      send(msg) {
        if (this.readyState !== 1) throw new Error("WebSocket is not open");
        this.end.toServer(msg);
      }
      close(code = 1000, reason = "") {
        if (this.readyState >= 2) return;
        this.readyState = 3;
        feeds.delete(this.feed);
        if (this.end) this.end.clientClosed(code, reason);
        if (this.onclose) this.onclose({ code, reason });
      }
    };
  }

  // Delivers every queued hub message, in order, to device sockets that
  // are open and online. Returns how many were delivered.
  function deliverRealtime() {
    let n = 0;
    feeds.forEach((f) => {
      const ws = f.socket;
      if (ws.readyState !== 1 || !ws.isOnline()) return;
      f.pending.splice(0).forEach(({ raw }) => {
        n++;
        if (ws.onmessage) ws.onmessage({ data: raw });
      });
    });
    return n;
  }

  const select = (sql, ...params) => db.raw.prepare(sql).all(...params).map((r) => ({ ...r }));
  const wire = (table, r) => {
    if (!r) return null;
    if (table === "invoices") {
      return {
        ...r,
        include_signature: !!r.include_signature,
        allow_duplicate_number: !!r.allow_duplicate_number,
        line_items: r.line_items ? JSON.parse(r.line_items) : null,
      };
    }
    return r;
  };

  return {
    clock,
    env,
    db,
    r2,
    log,
    worker,
    backendFile: "backend-cloudflare.js",
    supportsRealtime: true,
    feeds,
    webSocketFor,
    API,
    userFor,
    /** Wires a createDevice() harness to this server (called by createDevice). */
    deviceGlobals: { WORKLOGPRO_API_URL: API, Request, AbortController },
    attachDevice(h, { userId, isOnline }) {
      h.ctx.fetch = fetchFor(isOnline);
      h.ctx.WebSocket = webSocketFor(isOnline);
      signInDevice(h, userId);
    },
    detachDevice(h) {
      h.localStorage.removeItem("worklogpro_cf_session");
    },
    fetchFor,
    purge: (nowMs = clock.peek()) => worker.handleScheduled(env, nowMs),
    deliverRealtime,
    row: (table, id) => wire(table, select(`SELECT * FROM ${table} WHERE id = ?`, id)[0]),
    all: (table) => select(`SELECT * FROM ${table}`).map((r) => wire(table, r)),
  };
}

module.exports = { createCloudflareServer, sqliteAvailable, API };
