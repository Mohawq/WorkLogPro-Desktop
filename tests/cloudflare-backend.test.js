// The Cloudflare backend: the real Worker (cloudflare/src/) on a local
// SQLite D1, with the real client adapter (core/backend-cloudflare.js).
//   1. Every two-device sync scenario from the fake server, unchanged.
//   2. The Worker's own rules: sign-in, sessions, rate limits, ownership,
//      input checks, error kinds.
// Needs Node 22.5+ (node:sqlite); skipped on older Node.
"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createClock } = require("./helpers/fake-backend.js");
const { createCloudflareServer, sqliteAvailable, API } = require("./helpers/cloudflare-server.js");
const { defineSyncScenarios } = require("./helpers/sync-scenarios.js");
const { loadCore } = require("./helpers/load-core.js");

if (!sqliteAvailable) {
  test("Cloudflare backend tests", { skip: "needs Node 22.5+ (node:sqlite)" }, () => {});
  return;
}

describe("two-device sync on the Cloudflare Worker", () => {
  defineSyncScenarios({
    createServer: (opts) => createCloudflareServer(opts),
    realtime: true, // UserHub Durable Object (phase 2)
    supabaseStates: false,
  });
});

// ------------------------------------------------------------------
// Direct HTTP tests against the Worker
// ------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const uuid = () => require("node:crypto").randomUUID();

async function server(opts = {}) {
  const s = await createCloudflareServer({ clock: createClock(), ...opts });
  async function call(method, path, { body, token, ip = "1.1.1.1" } = {}) {
    const headers = { "CF-Connecting-IP": ip };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await s.worker.handleFetch(
      new Request(API + path, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      }),
      s.env,
    );
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }
  async function signUp(email = "owner@example.com", password = "correct horse") {
    const r = await call("POST", "/v1/auth/signup", { body: { email, password } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  }
  return { ...s, call, signUp };
}

const project = (over = {}) => ({
  id: uuid(),
  name: "School",
  hourly_rate: 20,
  created_at: "2026-12-10T08:00:00.000Z",
  updated_at: "2026-12-10T08:00:00.000Z",
  deleted_at: null,
  ...over,
});

describe("Worker: sign-up, sign-in and sessions", () => {
  test("sign-up is only open to allowlisted emails", async () => {
    const s = await server();
    const r = await s.call("POST", "/v1/auth/signup", {
      body: { email: "stranger@example.com", password: "long enough" },
    });
    assert.equal(r.status, 403);
    assert.equal(s.db.raw.prepare("SELECT count(*) n FROM users").get().n, 0);
  });

  test("sign-up closed entirely when the allowlist is empty", async () => {
    const s = await server();
    s.env.SIGNUP_ALLOWLIST = "";
    const r = await s.call("POST", "/v1/auth/signup", {
      body: { email: "owner@example.com", password: "long enough" },
    });
    assert.equal(r.status, 403);
  });

  test("sign-up then sign-in; the password is stored hashed and the token only as a hash", async () => {
    const s = await server();
    const up = await s.signUp("Owner@Example.com ", "correct horse");
    assert.equal(up.user.email, "owner@example.com");
    assert.ok(up.session.token.length >= 40);

    const user = s.db.raw.prepare("SELECT * FROM users").get();
    assert.match(user.password_hash, /^pbkdf2-sha256\$1000\$/);
    assert.ok(!user.password_hash.includes("correct horse"));
    const sessions = s.db.raw.prepare("SELECT token_hash FROM sessions").all();
    assert.ok(sessions.every((x) => x.token_hash !== up.session.token));

    const ok = await s.call("POST", "/v1/auth/signin", {
      body: { email: "owner@example.com", password: "correct horse" },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.userId, up.user.userId);
    const me = await s.call("GET", "/v1/auth/session", { token: ok.body.session.token });
    assert.deepEqual(me.body.user, { userId: up.user.userId, email: "owner@example.com" });
  });

  test("signing up twice is refused with the message the app already translates", async () => {
    const s = await server();
    await s.signUp();
    const r = await s.call("POST", "/v1/auth/signup", {
      body: { email: "owner@example.com", password: "another password" },
    });
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /already exists/);
  });

  test("a user row from the data copy (no password yet) is claimed by the first sign-up, keeping its id", async () => {
    const s = await server();
    const id = uuid();
    s.db.raw
      .prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, NULL, ?)")
      .run(id, "owner@example.com", "2026-01-01T00:00:00.000Z");
    const up = await s.signUp();
    assert.equal(up.user.userId, id);
  });

  test("short passwords are refused", async () => {
    const s = await server();
    const r = await s.call("POST", "/v1/auth/signup", {
      body: { email: "owner@example.com", password: "short" },
    });
    assert.equal(r.status, 400);
  });

  test("wrong password and unknown email look the same", async () => {
    const s = await server();
    await s.signUp();
    const wrong = await s.call("POST", "/v1/auth/signin", {
      body: { email: "owner@example.com", password: "nope nope" },
    });
    const unknown = await s.call("POST", "/v1/auth/signin", {
      body: { email: "nobody@example.com", password: "nope nope" },
    });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error.message, "Invalid login credentials");
    assert.equal(unknown.body.error.message, wrong.body.error.message);
  });

  test("10 failed sign-ins lock that email for 15 minutes, even with the right password", async () => {
    const s = await server();
    await s.signUp();
    for (let i = 0; i < 10; i++) {
      const r = await s.call("POST", "/v1/auth/signin", {
        body: { email: "owner@example.com", password: "wrong guess" },
        ip: `10.0.0.${i}`,
      });
      assert.equal(r.status, 401);
    }
    const locked = await s.call("POST", "/v1/auth/signin", {
      body: { email: "owner@example.com", password: "correct horse" },
    });
    assert.equal(locked.status, 429);

    s.clock.advance(16 * 60 * 1000);
    const later = await s.call("POST", "/v1/auth/signin", {
      body: { email: "owner@example.com", password: "correct horse" },
    });
    assert.equal(later.status, 200);
  });

  test("50 failures from one IP lock that IP, across emails", async () => {
    const s = await server();
    for (let i = 0; i < 50; i++) {
      await s.call("POST", "/v1/auth/signin", {
        body: { email: `guess${i}@example.com`, password: "whatever1" },
        ip: "6.6.6.6",
      });
    }
    const r = await s.call("POST", "/v1/auth/signin", {
      body: { email: "fresh@example.com", password: "whatever1" },
      ip: "6.6.6.6",
    });
    assert.equal(r.status, 429);
  });

  test("sign-out revokes the token on the server", async () => {
    const s = await server();
    const { session } = await s.signUp();
    assert.equal((await s.call("GET", "/v1/ids/projects", { token: session.token })).status, 200);
    await s.call("POST", "/v1/auth/signout", { token: session.token });
    assert.equal((await s.call("GET", "/v1/ids/projects", { token: session.token })).status, 401);
  });

  test("sessions expire after 60 idle days and slide while used", async () => {
    const s = await server();
    const { session } = await s.signUp();
    s.clock.advance(50 * 24 * HOUR);
    assert.equal((await s.call("GET", "/v1/ids/projects", { token: session.token })).status, 200);
    s.clock.advance(50 * 24 * HOUR); // 100 days after sign-up, 50 after last use
    assert.equal((await s.call("GET", "/v1/ids/projects", { token: session.token })).status, 200);
    s.clock.advance(61 * 24 * HOUR);
    assert.equal((await s.call("GET", "/v1/ids/projects", { token: session.token })).status, 401);
  });

  test("no token, a malformed token or a made-up token: 401", async () => {
    const s = await server();
    assert.equal((await s.call("GET", "/v1/ids/projects")).status, 401);
    assert.equal((await s.call("GET", "/v1/ids/projects", { token: "short" })).status, 401);
    assert.equal(
      (await s.call("GET", "/v1/ids/projects", { token: "A".repeat(43) })).status,
      401,
    );
  });
});

describe("Worker: data rules", () => {
  async function twoUsers() {
    const s = await server();
    s.env.SIGNUP_ALLOWLIST = "owner@example.com,other@example.com";
    const a = await s.signUp("owner@example.com");
    const b = await s.signUp("other@example.com");
    return { s, a: a.session.token, b: b.session.token };
  }

  test("a user can't read, list, overwrite or un-delete another user's rows", async () => {
    const { s, a, b } = await twoUsers();
    const p = project();
    assert.equal((await s.call("POST", "/v1/rows/projects", { body: p, token: a })).body.applied, true);

    assert.equal((await s.call("GET", `/v1/rows/projects/${p.id}`, { token: b })).body.row, null);
    assert.deepEqual((await s.call("GET", "/v1/changes/projects?since=0", { token: b })).body.rows, []);
    assert.deepEqual((await s.call("GET", "/v1/ids/projects", { token: b })).body.rows, []);

    const hijack = await s.call("POST", "/v1/rows/projects", {
      body: { ...p, name: "Hijacked", updated_at: "2027-01-01T00:00:00.000Z" },
      token: b,
    });
    assert.equal(hijack.body.applied, false);
    assert.equal(s.row("projects", p.id).name, "School");
    assert.equal(s.row("projects", p.id).user_id, (await s.call("GET", "/v1/auth/session", { token: a })).body.user.userId);
  });

  test("a client-sent user_id is ignored", async () => {
    const { s, a } = await twoUsers();
    const p = project({ user_id: uuid() });
    await s.call("POST", "/v1/rows/projects", { body: p, token: a });
    const owner = (await s.call("GET", "/v1/auth/session", { token: a })).body.user.userId;
    assert.equal(s.row("projects", p.id).user_id, owner);
  });

  test("invoice numbers and the running shift are per user", async () => {
    const { s, a, b } = await twoUsers();
    const n1 = (await s.call("POST", "/v1/invoice-number", { body: {}, token: a })).body.number;
    const n2 = (await s.call("POST", "/v1/invoice-number", { body: {}, token: b })).body.number;
    assert.deepEqual([n1, n2], [1, 1]);

    const shift = (over) => ({
      id: uuid(),
      project_id: uuid(),
      status: "active",
      clock_in: "2026-12-10T08:00:00.000Z",
      clock_out: null,
      break_start: null,
      total_break_ms: 0,
      notes: null,
      hourly_rate: null,
      created_at: "2026-12-10T08:00:00.000Z",
      updated_at: "2026-12-10T08:00:00.000Z",
      deleted_at: null,
      ...over,
    });
    assert.equal((await s.call("POST", "/v1/rows/shifts", { body: shift(), token: a })).status, 200);
    assert.equal((await s.call("POST", "/v1/rows/shifts", { body: shift(), token: b })).status, 200);
    const second = await s.call("POST", "/v1/rows/shifts", { body: shift(), token: a });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.kind, "active-shift-exists");
  });

  test("LWW: an older edit is not applied, a newer one is; null project and rate keep stored values", async () => {
    const { s, a } = await twoUsers();
    const projectId = uuid();
    const row = {
      id: uuid(),
      project_id: projectId,
      status: "completed",
      clock_in: "2026-12-10T08:00:00.000Z",
      clock_out: "2026-12-10T11:00:00.000Z",
      break_start: null,
      total_break_ms: 0,
      notes: "first",
      hourly_rate: 20,
      created_at: "2026-12-10T08:00:00.000Z",
      updated_at: "2026-12-10T11:00:00.000Z",
      deleted_at: null,
    };
    await s.call("POST", "/v1/rows/shifts", { body: row, token: a });
    const stale = await s.call("POST", "/v1/rows/shifts", {
      body: { ...row, notes: "stale", updated_at: "2026-12-10T10:00:00.000Z" },
      token: a,
    });
    assert.equal(stale.body.applied, false);
    const same = await s.call("POST", "/v1/rows/shifts", { body: row, token: a });
    assert.equal(same.body.applied, false, "an equal timestamp isn't newer");

    const newer = await s.call("POST", "/v1/rows/shifts", {
      body: { ...row, notes: "newer", project_id: null, hourly_rate: null, updated_at: "2026-12-10T12:00:00.000Z" },
      token: a,
    });
    assert.equal(newer.body.applied, true);
    assert.equal(newer.body.row.notes, "newer");
    assert.equal(newer.body.row.project_id, projectId);
    assert.equal(newer.body.row.hourly_rate, 20, "a stored historical rate is never erased");
  });

  test("invoice_number is fixed after insert; allow_duplicate_number is kept unless sent", async () => {
    const { s, a } = await twoUsers();
    const inv = {
      id: uuid(),
      project_id: uuid(),
      invoice_number: 5,
      language: "ar",
      discount: 0,
      include_signature: true,
      line_items: { meta: { total: 50 }, items: [{ description: "عمل", amount: 50 }] },
      allow_duplicate_number: true,
      created_at: null,
      updated_at: "2026-12-10T08:00:00.000Z",
      deleted_at: null,
    };
    const first = await s.call("POST", "/v1/rows/invoices", { body: inv, token: a });
    assert.equal(first.body.row.include_signature, true);
    assert.deepEqual(first.body.row.line_items, inv.line_items);
    assert.ok(first.body.row.created_at, "created_at defaults to now");

    const { allow_duplicate_number, ...withoutFlag } = inv;
    const second = await s.call("POST", "/v1/rows/invoices", {
      body: { ...withoutFlag, invoice_number: 9, updated_at: "2026-12-10T09:00:00.000Z" },
      token: a,
    });
    assert.equal(second.body.row.invoice_number, 5);
    assert.equal(second.body.row.allow_duplicate_number, true);
  });

  test("a deleted invoice's number is free; a live one's is a duplicate (with the lookup)", async () => {
    const { s, a } = await twoUsers();
    const base = (over) => ({
      id: uuid(),
      project_id: uuid(),
      invoice_number: 17,
      language: "en",
      discount: 0,
      include_signature: false,
      line_items: { meta: {}, items: [] },
      created_at: null,
      updated_at: "2026-12-10T08:00:00.000Z",
      deleted_at: null,
      ...over,
    });
    const deleted = base({ deleted_at: "2026-12-10T08:00:00.000Z" });
    await s.call("POST", "/v1/rows/invoices", { body: deleted, token: a });
    const live = base();
    assert.equal((await s.call("POST", "/v1/rows/invoices", { body: live, token: a })).status, 200);
    const dup = await s.call("POST", "/v1/rows/invoices", { body: base(), token: a });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.kind, "duplicate-invoice-number");

    const lookup = await s.call("GET", "/v1/invoices/by-number/17", { token: a });
    assert.equal(lookup.body.rows.length, 2);
    assert.equal(lookup.body.rows.filter((r) => r.deleted_at).length, 1);
  });

  test("the invoice counter never hands out a number an invoice already has", async () => {
    const { s, a } = await twoUsers();
    await s.call("POST", "/v1/rows/invoices", {
      body: {
        id: uuid(),
        project_id: uuid(),
        invoice_number: 15,
        line_items: { meta: {}, items: [] },
        updated_at: "2026-12-10T08:00:00.000Z",
        deleted_at: null,
      },
      token: a,
    });
    const next = await s.call("POST", "/v1/invoice-number", { body: {}, token: a });
    assert.equal(next.body.number, 16);
    const after = await s.call("POST", "/v1/invoice-number", { body: {}, token: a });
    assert.equal(after.body.number, 17);
  });

  test("bad input is a 400, never a crash: unknown table, bad id, bad timestamp, not JSON", async () => {
    const { s, a } = await twoUsers();
    assert.equal((await s.call("POST", "/v1/rows/users", { body: project(), token: a })).status, 404);
    assert.equal((await s.call("GET", "/v1/changes/sessions?since=0", { token: a })).status, 404);
    assert.equal(
      (await s.call("POST", "/v1/rows/projects", { body: project({ id: "1; DROP TABLE users" }), token: a })).status,
      400,
    );
    assert.equal(
      (await s.call("POST", "/v1/rows/projects", { body: project({ updated_at: "yesterday" }), token: a })).status,
      400,
    );
    assert.equal((await s.call("POST", "/v1/rows/projects", { body: "not json", token: a })).status, 400);
    assert.equal(
      (await s.call("POST", "/v1/rows/shifts", { body: { id: uuid(), updated_at: "2026-12-10T08:00:00Z", status: "paused" }, token: a })).status,
      400,
    );
  });

  test("user settings: last write wins", async () => {
    const { s, a } = await twoUsers();
    const put = (name, at) =>
      s.call("PUT", "/v1/settings", {
        body: { business_name: name, signature_image: null, updated_at: at },
        token: a,
      });
    assert.equal((await put("Mohammad", "2026-12-10T08:00:00.000Z")).body.applied, true);
    assert.equal((await put("Older", "2026-12-09T08:00:00.000Z")).body.applied, false);
    assert.equal((await s.call("GET", "/v1/settings", { token: a })).body.row.business_name, "Mohammad");
  });

  test("CORS preflight is answered, and errors carry CORS headers too", async () => {
    const s = await server();
    const pre = await s.worker.handleFetch(new Request(API + "/v1/rows/projects", { method: "OPTIONS" }), s.env);
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "*");
    const err = await s.call("GET", "/v1/ids/projects");
    assert.equal(err.headers.get("Access-Control-Allow-Origin"), "*");
  });

  test("the daily job empties week-old soft-deletes, later removes them, and drops expired sessions", async () => {
    const { s, a } = await twoUsers();
    const p = project({ deleted_at: "2026-12-01T00:00:00.000Z" });
    await s.call("POST", "/v1/rows/projects", { body: p, token: a });
    const removed = await s.worker.handleScheduled(s.env, Date.parse("2026-12-08T00:00:01.000Z"));
    assert.equal(removed, 1);
    assert.equal(s.row("projects", p.id).name, null);
    assert.ok(s.row("projects", p.id).deleted_at);
    await s.worker.handleScheduled(s.env, Date.parse("2027-12-01T00:00:00.000Z"));
    assert.equal(s.row("projects", p.id), null);
    assert.equal(s.db.raw.prepare("SELECT count(*) n FROM sessions").get().n, 0);
  });
});

describe("Client adapter (core/backend-cloudflare.js)", () => {
  async function client() {
    const s = await server();
    let online = true;
    const h = loadCore({
      backendFile: "backend-cloudflare.js",
      globals: { WORKLOGPRO_API_URL: API, Request, AbortController },
    });
    h.ctx.fetch = s.fetchFor(() => online);
    h.ctx.WebSocket = s.webSocketFor(() => online);
    const events = [];
    h.ctx.backend.auth.onChange((session, event) => events.push({ session, event }));
    return { s, h, backend: h.ctx.backend, events, setOnline: (v) => (online = v) };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  test("not configured with a placeholder API URL: the app stays signed out, no requests", async () => {
    const h = loadCore({
      backendFile: "backend-cloudflare.js",
      globals: { WORKLOGPRO_API_URL: "https://YOUR-WORKER.workers.dev" },
    });
    assert.equal(h.ctx.backend.isConfigured(), false);
    assert.equal(await h.ctx.backend.auth.getSession(), null);
  });

  test("the shipped adapter points at the deployed Worker", async () => {
    const h = loadCore({ backendFile: "backend-cloudflare.js" });
    assert.equal(h.ctx.backend.isConfigured(), true);
    assert.equal(
      h.ctx.__get("CLOUDFLARE_API_URL"),
      "https://worklogpro-api.mohammad-al-masri.workers.dev",
    );
  });

  test("sign-up signs in, the session survives offline, sign-out clears it", async () => {
    const { backend, events, setOnline } = await client();
    const res = await backend.auth.signUp("owner@example.com", "correct horse");
    assert.equal(res.needsConfirmation, false);
    await tick();
    assert.equal(events.at(-1).event, "signed-in");
    setOnline(false);
    const session = await backend.auth.getSession();
    assert.equal(session.email, "owner@example.com");
    await backend.auth.signOut();
    await tick();
    assert.equal(await backend.auth.getSession(), null);
    assert.equal(events.at(-1).event, "signed-out");
  });

  test("auth errors are plain Errors that friendlyAuthError() understands", async () => {
    const { backend } = await client();
    await assert.rejects(
      backend.auth.signIn("owner@example.com", "wrong password"),
      (e) => !e.kind && /Invalid login credentials/.test(e.message),
    );
  });

  test("offline -> BackendError 'network'; server conflicts keep their kind", async () => {
    const { backend, setOnline } = await client();
    await backend.auth.signUp("owner@example.com", "correct horse");
    setOnline(false);
    await assert.rejects(backend.listIdsAndTimestamps("projects"), (e) => e.kind === "network");
    setOnline(true);
    const shift = () => ({
      id: uuid(),
      project_id: uuid(),
      status: "active",
      clock_in: "2026-12-10T08:00:00.000Z",
      total_break_ms: 0,
      hourly_rate: null,
      updated_at: "2026-12-10T08:00:00.000Z",
      deleted_at: null,
    });
    await backend.upsert("shifts", shift());
    await assert.rejects(backend.upsert("shifts", shift()), (e) => e.kind === "active-shift-exists");
  });

  test("a revoked session signs the app out (but doesn't throw away the push queue)", async () => {
    const { s, backend, events } = await client();
    await backend.auth.signUp("owner@example.com", "correct horse");
    s.db.raw.prepare("DELETE FROM sessions").run();
    await assert.rejects(backend.listIdsAndTimestamps("projects"), (e) => e.kind === "auth");
    await tick();
    assert.equal(await backend.auth.getSession(), null);
    assert.equal(events.at(-1).event, "signed-out");
  });

  test("subscribe() without a session returns null (sync.js then polls instead)", async () => {
    const { backend } = await client();
    assert.equal(await backend.subscribe(["projects"], () => {}, () => {}), null);
  });
});

// ------------------------------------------------------------------
// Realtime: the UserHub Durable Object and the client's WebSocket feed
// ------------------------------------------------------------------

describe("Realtime (UserHub Durable Object)", () => {
  const tick = () => new Promise((r) => setImmediate(r));

  // A device's core loaded against the Worker, signed in as `email`.
  async function device(s, email, password = "correct horse") {
    let online = true;
    const h = loadCore({
      backendFile: "backend-cloudflare.js",
      globals: { WORKLOGPRO_API_URL: API, Request, AbortController },
    });
    h.ctx.fetch = s.fetchFor(() => online);
    h.ctx.WebSocket = s.webSocketFor(() => online);
    await h.ctx.backend.auth.signIn(email, password);
    const rows = [];
    const statuses = [];
    const subscribe = (tables = ["projects", "shifts", "expenses", "invoices", "user_settings"]) =>
      h.ctx.backend.subscribe(
        tables,
        (table, row) => rows.push({ table, row }),
        (status) => statuses.push(status),
      );
    return { h, backend: h.ctx.backend, rows, statuses, subscribe, setOnline: (v) => (online = v) };
  }

  async function twoUsers() {
    const s = await server();
    s.env.SIGNUP_ALLOWLIST = "owner@example.com,other@example.com";
    await s.signUp("owner@example.com");
    await s.signUp("other@example.com");
    return s;
  }

  function upgrade(s, protocols, { upgradeHeader = "websocket" } = {}) {
    const headers = {};
    if (upgradeHeader) headers.Upgrade = upgradeHeader;
    if (protocols) headers["Sec-WebSocket-Protocol"] = protocols;
    return s.worker.handleFetch(new Request(API + "/v1/realtime", { headers }), s.env);
  }

  test("the upgrade needs a valid session token as a subprotocol, never in the URL", async () => {
    const s = await server();
    const { session } = await s.signUp();
    assert.equal((await upgrade(s, null)).status, 401);
    assert.equal((await upgrade(s, "worklogpro.v1")).status, 401);
    assert.equal((await upgrade(s, "worklogpro.v1, " + "x".repeat(43))).status, 401);
    assert.equal((await upgrade(s, session.token)).status, 401, "the protocol name is required too");
    assert.equal((await upgrade(s, "worklogpro.v1, " + session.token, { upgradeHeader: null })).status, 426);
    const ok = await upgrade(s, "worklogpro.v1, " + session.token);
    assert.equal(ok.status, 101);
    assert.equal(ok.protocol, "worklogpro.v1", "only the protocol name is echoed back, not the token");
  });

  test("a write reaches every open device of that user, and no one else's", async () => {
    const s = await twoUsers();
    const laptop = await device(s, "owner@example.com");
    const phone = await device(s, "owner@example.com");
    const stranger = await device(s, "other@example.com");
    for (const d of [laptop, phone, stranger]) {
      assert.ok(await d.subscribe());
      assert.deepEqual(d.statuses, ["live"]);
    }

    const p = project();
    const res = await laptop.backend.upsert("projects", p);
    assert.equal(res.applied, true);
    assert.equal(s.deliverRealtime(), 2, "the owner's two sockets");
    assert.equal(phone.rows.length, 1);
    assert.equal(phone.rows[0].table, "projects");
    assert.equal(phone.rows[0].row.id, p.id);
    assert.equal(phone.rows[0].row.server_updated_at, res.row.server_updated_at);
    assert.equal(laptop.rows.length, 1, "the writer gets its own echo (a no-op in sync.js)");
    assert.equal(stranger.rows.length, 0);

    // A stale write isn't applied, so nothing is sent.
    await laptop.backend.upsert("projects", { ...p, updated_at: "2026-01-01T00:00:00.000Z" });
    assert.equal(s.deliverRealtime(), 0);
  });

  test("a feed only passes on the tables it asked for", async () => {
    const s = await server();
    await s.signUp();
    const a = await device(s, "owner@example.com");
    const b = await device(s, "owner@example.com");
    await b.subscribe(["expenses"]);
    await a.backend.upsert("projects", project());
    s.deliverRealtime();
    assert.equal(b.rows.length, 0);
  });

  test("a row too big for one message arrives as a hint, and the client fetches it", async () => {
    const s = await server();
    await s.signUp();
    const a = await device(s, "owner@example.com");
    const b = await device(s, "owner@example.com");
    await b.subscribe();
    const big = "data:image/png;base64," + "A".repeat(1000 * 1024);
    await a.backend.upsertUserSettings({
      business_name: "Mohammad",
      signature_image: big,
      updated_at: "2026-12-17T10:00:00.000Z",
    });
    const queued = [...s.feeds].flatMap((f) => f.pending);
    assert.ok(queued.length >= 1);
    assert.ok(queued.every((m) => m.raw.length < 1024 * 1024), "every message fits the 1 MiB cap");
    s.deliverRealtime();
    for (let i = 0; i < 500 && !b.rows.length; i++) await tick();
    assert.equal(b.rows.length, 1);
    assert.equal(b.rows[0].table, "user_settings");
    assert.equal(b.rows[0].row.signature_image, big);
  });

  test("signing out closes that session's socket only", async () => {
    const s = await server();
    await s.signUp();
    const laptop = await device(s, "owner@example.com");
    const phone = await device(s, "owner@example.com");
    const laptopFeed = await laptop.subscribe();
    const phoneFeed = await phone.subscribe();
    assert.ok(laptopFeed.isLive() && phoneFeed.isLive());

    await phone.backend.auth.signOut();
    await tick();
    assert.equal(phoneFeed.isLive(), false);
    assert.deepEqual(phone.statuses, ["live", "down"]);
    assert.ok(laptopFeed.isLive(), "the other device keeps its feed");
    assert.deepEqual(laptop.statuses, ["live"]);
  });

  test("offline: subscribe() settles with a handle that isn't live, and reports down once", async () => {
    const s = await server();
    await s.signUp();
    const d = await device(s, "owner@example.com");
    d.setOnline(false);
    const feed = await d.subscribe();
    assert.ok(feed);
    assert.equal(feed.isLive(), false);
    assert.equal(feed.isHealthy(), false);
    assert.deepEqual(d.statuses, ["down"]);
  });

  test("close() stops callbacks and leaves the hub; nothing is reported as down", async () => {
    const s = await server();
    await s.signUp();
    const a = await device(s, "owner@example.com");
    const b = await device(s, "owner@example.com");
    const feed = await b.subscribe();
    await feed.close();
    assert.equal(feed.isLive(), false);
    assert.deepEqual(b.statuses, ["live"]);
    await a.backend.upsert("projects", project());
    assert.equal(s.deliverRealtime(), 0);
    const hubs = [...s.env.HUB.hubs.values()];
    assert.equal(hubs.reduce((n, ctx) => n + ctx.getWebSockets().length, 0), 0);
  });

  test("ping is answered by the hub's auto-response", async () => {
    const s = await server();
    const { session } = await s.signUp();
    const res = await upgrade(s, "worklogpro.v1, " + session.token);
    const got = [];
    res.webSocket.device = { _fromServer: (m) => got.push(m), _closedByServer() {} };
    res.webSocket.toServer("ping");
    assert.deepEqual(got, ["pong"]);
  });
});
