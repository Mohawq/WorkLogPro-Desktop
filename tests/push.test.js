// Phone notifications for a forgotten timer: the Worker's push module
// (cloudflare/src/push.js) and the switch in Settings (core/reminders.js).
"use strict";

const { test, describe, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { webcrypto } = require("node:crypto");
const { createClock } = require("./helpers/fake-backend.js");
const { createCloudflareServer, sqliteAvailable, API } = require("./helpers/cloudflare-server.js");
const { loadCore } = require("./helpers/load-core.js");

const MIN = 60000;
const HOUR = 60 * MIN;
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const loadPush = () => import(pathToFileURL(path.join(__dirname, "../cloudflare/src/push.js")).href);
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

test("messages are encrypted exactly like the example in RFC 8291", async () => {
  const push = await loadPush();
  const point = push.fromB64url(
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  );
  const jwk = { kty: "EC", crv: "P-256", x: b64(point.slice(1, 33)), y: b64(point.slice(33)) };
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const keyPair = {
    publicKey: await webcrypto.subtle.importKey("jwk", jwk, ecdh, true, []),
    privateKey: await webcrypto.subtle.importKey(
      "jwk", { ...jwk, d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" }, ecdh, false, ["deriveBits"],
    ),
  };
  const body = await push.encryptPayload(
    "When I grow up, I want to be a watermelon",
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg",
    { salt: push.fromB64url("DGv6ra1nlYgDCS1FRnbzlw"), keyPair },
  );
  assert.equal(
    b64(body),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

describe("Worker: forgotten-timer notifications", { skip: !sqliteAvailable && "needs node:sqlite" }, () => {
  const ENDPOINT = "https://web.push.apple.com/device-1";

  async function setup({ breakMinutes = 60, shiftHours = 8 } = {}) {
    const s = await createCloudflareServer({ clock: createClock() });
    const push = await loadPush();
    const pushes = [];
    const service = { status: 201 };
    globalThis.fetch = async (url, init) => {
      pushes.push({ url, ...init });
      return new Response(null, { status: service.status });
    };
    const call = async (method, route, body, token) => {
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await s.worker.handleFetch(
        new Request(API + route, { method, headers, body: body && JSON.stringify(body) }),
        s.env,
      );
      return { status: res.status, body: await res.json() };
    };
    const phone = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const subscription = {
      endpoint: ENDPOINT,
      keys: {
        p256dh: b64(await webcrypto.subtle.exportKey("raw", phone.publicKey)),
        auth: b64(webcrypto.getRandomValues(new Uint8Array(16))),
      },
      breakMinutes,
      shiftHours,
    };
    const up = await call("POST", "/v1/auth/signup", { email: "owner@example.com", password: "correct horse" });
    const token = up.body.session.token;
    const start = Date.parse("2026-12-20T08:00:00.000Z");
    const shift = (over = {}, updated = start) =>
      call("POST", "/v1/rows/shifts", {
        id: "11111111-1111-4111-8111-111111111111",
        status: "active",
        clock_in: new Date(start).toISOString(),
        clock_out: null,
        break_start: null,
        total_break_ms: 0,
        updated_at: new Date(updated).toISOString(),
        ...over,
      }, token);
    assert.equal((await call("POST", "/v1/push/subscribe", subscription, token)).status, 200);
    const check = (ms) => push.sendDueReminders(s.env, start + ms);
    return { s, call, token, subscription, pushes, service, shift, check, start };
  }

  test("a long shift is notified at its limit, then hourly, three times at most", async () => {
    const t = await setup();
    await t.shift();
    const at = [];
    for (let ms = 0; ms <= 20 * HOUR; ms += 5 * MIN) if (await t.check(ms)) at.push(ms / HOUR);
    assert.deepEqual(at, [8, 9, 10]);
    const [p] = t.pushes;
    assert.equal(p.url, ENDPOINT);
    assert.equal(p.headers["Content-Encoding"], "aes128gcm");
    assert.equal(p.redirect, "manual");
  });

  test("the request is signed with the key the phone subscribed to", async () => {
    const t = await setup();
    await t.shift();
    await t.check(8 * HOUR);
    const { key } = (await t.call("GET", "/v1/push/key", undefined, t.token)).body;
    const [, jwt, k] = /^vapid t=(.+), k=(.+)$/.exec(t.pushes[0].headers.Authorization);
    assert.equal(k, key);
    const [head, claims, signature] = jwt.split(".");
    const publicKey = await webcrypto.subtle.importKey(
      "raw", Buffer.from(key, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
    );
    assert.ok(await webcrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), Buffer.from(`${head}.${claims}`),
    ));
    const c = JSON.parse(Buffer.from(claims, "base64url"));
    assert.equal(c.aud, "https://web.push.apple.com");
    assert.equal(c.exp, (t.start + 20 * HOUR) / 1000);
  });

  test("a break counts from its own start, and past breaks aren't work time", async () => {
    const t = await setup();
    await t.shift({ break_start: new Date(t.start + 2 * HOUR).toISOString() }, t.start + 2 * HOUR);
    assert.equal(await t.check(3 * HOUR - 5 * MIN), 0);
    assert.equal(await t.check(3 * HOUR), 1);
    await t.shift({ total_break_ms: 2 * HOUR }, t.start + 4 * HOUR);
    assert.equal(await t.check(9 * HOUR), 0);
    assert.equal(await t.check(10 * HOUR), 1);
  });

  test("0 turns a limit off; a finished shift and 'The timer is right' stop it", async () => {
    const off = await setup({ shiftHours: 0 });
    await off.shift();
    assert.equal(await off.check(20 * HOUR), 0);

    const t = await setup();
    await t.shift();
    await t.call("POST", "/v1/push/mute", { key: `shift:${t.start}` }, t.token);
    assert.equal(await t.check(9 * HOUR), 0);

    const done = await setup();
    await done.shift();
    await done.shift({ status: "completed", clock_out: new Date(done.start + HOUR).toISOString() }, done.start + HOUR);
    assert.equal(await done.check(9 * HOUR), 0);
  });

  test("reopening the app updates the limits without restarting the count", async () => {
    const t = await setup();
    await t.shift();
    assert.equal(await t.check(8 * HOUR), 1);
    await t.call("POST", "/v1/push/subscribe", { ...t.subscription, shiftHours: 7 }, t.token);
    assert.equal(await t.check(8 * HOUR + 5 * MIN), 0);
    assert.equal(await t.check(9 * HOUR), 1);
  });

  test("signing out stops notifications, and the daily run removes the device", async () => {
    const t = await setup();
    await t.shift();
    await t.call("POST", "/v1/auth/signout", {}, t.token);
    assert.equal(await t.check(9 * HOUR), 0);
    await t.s.worker.handleScheduled(t.s.env, t.start);
    assert.equal(t.s.db.raw.prepare("SELECT count(*) n FROM push_subscriptions").get().n, 0);
  });

  test("a failed push is retried; a device that's gone is forgotten", async () => {
    const t = await setup();
    await t.shift();
    const quiet = console.error;
    console.error = () => {};
    t.service.status = 500;
    assert.equal(await t.check(8 * HOUR), 0);
    console.error = quiet;
    t.service.status = 201;
    assert.equal(await t.check(8 * HOUR + 5 * MIN), 1);
    t.service.status = 410;
    await t.check(10 * HOUR);
    assert.equal(t.s.db.raw.prepare("SELECT count(*) n FROM push_subscriptions").get().n, 0);
  });

  test("only real notification services are accepted, and everything needs a sign-in", async () => {
    const t = await setup();
    for (const endpoint of [
      "http://web.push.apple.com/x", "https://example.com/x", "https://evilpush.apple.com.example.com/x",
      "https://web.push.apple.com:8443/x", "nonsense",
    ]) {
      const r = await t.call("POST", "/v1/push/subscribe", { ...t.subscription, endpoint }, t.token);
      assert.equal(r.status, 400, endpoint);
    }
    assert.equal((await t.call("GET", "/v1/push/key")).status, 401);
    assert.equal((await t.call("POST", "/v1/push/subscribe", t.subscription)).status, 401);
    assert.equal((await t.call("POST", "/v1/push/test", { endpoint: ENDPOINT + "x" }, t.token)).status, 404);
    assert.equal((await t.call("POST", "/v1/push/test", { endpoint: ENDPOINT }, t.token)).status, 200);
  });

  test("cron: the daily entry purges, the other one checks timers", async () => {
    const t = await setup();
    await t.shift();
    const toml = require("node:fs").readFileSync(path.join(__dirname, "../cloudflare/wrangler.toml"), "utf8");
    const crons = [.../^crons = \[(.*)\]/m.exec(toml)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const run = async (cron) => {
      const jobs = [];
      t.s.worker.default.scheduled({ cron, scheduledTime: t.start + 9 * HOUR }, t.s.env, { waitUntil: (p) => jobs.push(p) });
      await Promise.all(jobs);
      return t.pushes.length;
    };
    assert.equal(crons.length, 2);
    assert.equal(await run(crons[0]), 0);
    assert.equal(await run(crons[1]), 1);
  });
});

describe("Settings switch", () => {
  function app({ permission = "off", session = { userId: "u" } } = {}) {
    const calls = [];
    const log = (name, result) => async (...args) => {
      calls.push([name, ...args]);
      return result;
    };
    const h = loadCore({
      globals: {
        platformAdapter: {
          push: {
            status: async () => "off",
            requestPermission: log("ask", permission),
            subscribe: log("subscribe", { endpoint: "e", keys: {} }),
            unsubscribe: log("unsubscribe", "e"),
          },
        },
      },
    });
    h.ctx.backend = {
      auth: { getSession: async () => session },
      push: { getKey: async () => "KEY", subscribe: log("save"), unsubscribe: log("remove"), mute: log("mute"), test: log("test") },
    };
    return { h, calls, html: () => h.ref("document").getElementById("phoneAlerts").innerHTML };
  }

  test("turning on asks first, then sends this device's limits; off removes it", async () => {
    const { h, calls, html } = app();
    await h.ctx.refreshPhoneAlerts();
    assert.match(html(), /Turn on notifications/);
    await h.ctx.enablePhoneAlerts();
    assert.deepEqual(calls.map((c) => c[0]), ["ask", "subscribe", "save"]);
    assert.deepEqual({ ...calls[2][1] }, { endpoint: "e", keys: {}, breakMinutes: 60, shiftHours: 8 });
    assert.match(html(), /Send a test/);
    await h.ctx.disablePhoneAlerts();
    assert.deepEqual(calls.slice(3).map((c) => c[0]), ["unsubscribe", "remove"]);
    assert.match(html(), /Turn on notifications/);
  });

  test("a refusal subscribes nothing; signed out there's no switch", async () => {
    const refused = app({ permission: "blocked" });
    await refused.h.ctx.refreshPhoneAlerts();
    await refused.h.ctx.enablePhoneAlerts();
    assert.deepEqual(refused.calls.map((c) => c[0]), ["ask"]);
    assert.match(refused.html(), /blocked/);

    const out = app({ session: null });
    await out.h.ctx.refreshPhoneAlerts();
    assert.match(out.html(), /Sign in/);
  });
});
