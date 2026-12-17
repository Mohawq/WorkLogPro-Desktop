// Realtime channel lifecycle (CLAUDE.md 4K, "Channel lifecycle", fixed
// 2026-12-09 — the suspected cause of the desktop renderer crashes).
// A fake client mimics the supabase-js 2.120.0 behaviors the fix depends
// on: channel(topic) hands back an already-registered channel with the
// same topic, and a channel stays in getChannels() until removal finishes.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

// removeMode: "ok" (server acks, channel removed), "timed out" (no ack:
// the channel stays registered, like 2.120.0), or "manual" (resolves only
// when the test calls release()).
function fakeRealtimeClient({ removeMode = "ok" } = {}) {
  const channels = [];
  const pending = [];
  const stats = { created: 0, maxRegistered: 0, topics: [] };
  const realtime = {
    setAuth: async () => {},
    isConnected: () => true,
    isConnecting: () => false,
    _remove(channel) {
      const i = channels.findIndex((c) => c.topic === channel.topic);
      if (i >= 0) channels.splice(i, 1);
    },
  };
  const client = {
    stats,
    realtime,
    auth: {
      getSession: async () => ({
        data: { session: { user: { id: "u1" }, access_token: "tok" } },
      }),
    },
    getChannels: () => channels.slice(),
    channel(topic) {
      const existing = channels.find((c) => c.topic === topic);
      if (existing) return existing; // 2.120.0: reuses a registered topic
      const ch = {
        topic,
        state: "closed",
        bindings: {},
        on(type, filter, cb) {
          (this.bindings[type] = this.bindings[type] || []).push({ filter, cb });
          return this;
        },
        subscribe(cb) {
          this.state = "joined";
          this._statusCb = cb;
          cb("SUBSCRIBED");
          return this;
        },
        teardown() {
          this.bindings = {};
          this.state = "closed";
        },
      };
      channels.push(ch);
      stats.created++;
      stats.topics.push(topic);
      stats.maxRegistered = Math.max(stats.maxRegistered, channels.length);
      return ch;
    },
    removeChannel(ch) {
      if (removeMode === "ok") {
        realtime._remove(ch);
        ch.state = "closed";
        return Promise.resolve("ok");
      }
      if (removeMode === "timed out") return Promise.resolve("timed out");
      return new Promise((resolve) =>
        pending.push(() => {
          realtime._remove(ch);
          ch.state = "closed";
          resolve("ok");
        }),
      );
    },
    release() {
      pending.splice(0).forEach((fn) => fn());
    },
  };
  return client;
}

function setup(opts) {
  const client = fakeRealtimeClient(opts);
  const h = loadCore();
  h.set("_supabaseClient", client);
  // auth.js isn't in the test harness; this is its getSession() verbatim.
  h.ctx.getSession = async () => h.ctx.window.backend.auth.getSession();
  return { h, client };
}

test("adapter: every feed gets a unique topic, so a leaving channel is never reused", async () => {
  const { h, client } = setup();
  const backend = h.ref("window").backend;
  const a = await backend.subscribe(["shifts"], () => {}, () => {});
  await a.close();
  const b = await backend.subscribe(["shifts"], () => {}, () => {});
  assert.equal(client.stats.created, 2);
  assert.notEqual(client.stats.topics[0], client.stats.topics[1]);
  assert.equal(client.getChannels().length, 1);
  await b.close();
  assert.equal(client.getChannels().length, 0);
});

test("adapter: close() force-removes a channel the server never acknowledged", async () => {
  const { h, client } = setup({ removeMode: "timed out" });
  const backend = h.ref("window").backend;
  const feed = await backend.subscribe(["shifts", "projects"], () => {}, () => {});
  assert.equal(client.getChannels().length, 1);
  await feed.close();
  assert.equal(client.getChannels().length, 0);
});

test("adapter: a closed feed ignores its own CLOSED status and late rows", async () => {
  const { h, client } = setup();
  const backend = h.ref("window").backend;
  const statuses = [];
  const rows = [];
  const feed = await backend.subscribe(
    ["shifts"],
    (table, row) => rows.push(row),
    (s) => statuses.push(s),
  );
  const ch = client.getChannels()[0];
  await feed.close();
  ch._statusCb("CLOSED");
  (ch.bindings.postgres_changes || []).forEach((b) =>
    b.cb({ eventType: "UPDATE", new: { id: "x" } }),
  );
  assert.deepEqual(statuses, ["live"]);
  assert.deepEqual(rows, []);
});

test("sync: overlapping start/ensure/force triggers open exactly one channel", async () => {
  const { h, client } = setup();
  const ctx = h.ctx;
  await Promise.all([
    ctx.startRealtime(),
    ctx.startRealtime(),
    ctx.ensureRealtime(),
    ctx.forceRealtimeResubscribe(),
  ]);
  await ctx.requestRealtime(false); // let any follow-up pass settle
  assert.equal(client.getChannels().length, 1);
  assert.equal(client.stats.maxRegistered, 1);
  ctx.stopRealtime();
});

test("sync: a forced resubscribe waits for the old channel to leave first", async () => {
  const { h, client } = setup({ removeMode: "manual" });
  const ctx = h.ctx;
  await ctx.startRealtime();
  assert.equal(client.getChannels().length, 1);

  const pass = ctx.requestRealtime(true);
  await new Promise((r) => setTimeout(r, 10));
  // Old channel still leaving: no second channel may be opened yet.
  assert.equal(client.stats.created, 1);
  client.release();
  await pass;
  assert.equal(client.stats.created, 2);
  assert.equal(client.getChannels().length, 1);
  assert.equal(client.stats.maxRegistered, 1);
  ctx.stopRealtime();
  client.release();
});

test("sync: stopRealtime() during a pass leaves no channel behind", async () => {
  const { h, client } = setup();
  const ctx = h.ctx;
  const pass = ctx.startRealtime();
  ctx.stopRealtime();
  await pass;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(client.getChannels().length, 0);
});
