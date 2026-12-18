// The automatic copy of wt_state outside localStorage (core/storage.js's
// scheduleStateBackup()/restoreStateFromBackupIfMissing()). 2026-12-18
// incident: twice that day, installing a new desktop build recreated the
// app's localStorage empty and the app came up as a fresh install.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

// A platformAdapter whose saved copy lives in `store`.
function adapter(store = { copy: null }) {
  return {
    store,
    saves: 0,
    saveStateBackup(data) {
      this.saves++;
      store.copy = { data, savedAt: 1797600000000 };
      return Promise.resolve(true);
    },
    loadStateBackup() {
      return Promise.resolve(store.copy);
    },
  };
}

function boot(stored, platformAdapter) {
  const h = loadCore({ localStorage: stored, globals: { platformAdapter } });
  return h;
}

const project = { id: "p1", name: "School", hourlyRate: 20, createdAt: "2026-12-01T00:00:00.000Z" };

test("a saved state with records is copied out, byte for byte", async () => {
  const a = adapter();
  const h = boot({}, a);
  h.call("loadStoredData");
  h.ref("projects").push(project);
  assert.equal(h.call("persistState"), true);
  assert.equal(await h.ctx.writeStateBackupNow(), true);
  assert.equal(a.store.copy.data, h.localStorage.getItem("wt_state"));
});

test("an empty state never overwrites the copy (a wiped app can't destroy it)", async () => {
  const a = adapter({ copy: { data: JSON.stringify({ schemaVersion: 8, projects: [project] }), savedAt: 1 } });
  const good = a.store.copy.data;
  const h = boot({}, a); // no wt_state, and the restore step is skipped here
  h.call("loadStoredData");
  h.call("persistState");
  assert.equal(await h.ctx.writeStateBackupNow(), false);
  assert.equal(a.saves, 0);
  assert.equal(a.store.copy.data, good);
});

test("after a failed load nothing is copied (the in-memory state is partial)", async () => {
  const a = adapter();
  const h = boot({ wt_state: "{not json" }, a);
  h.call("loadStoredData");
  h.ref("projects").push(project);
  assert.equal(await h.ctx.writeStateBackupNow(), false);
  assert.equal(a.saves, 0);
});

test("missing wt_state is restored from the copy before loading (2026-12-18 incident)", async () => {
  // The app had data and saved a copy...
  const a = adapter();
  const before = boot({}, a);
  before.call("loadStoredData");
  before.ref("projects").push(project);
  before.ref("logs").push({
    id: 1,
    projectId: "p1",
    startTimeISO: "2026-12-10T08:00:00.000Z",
    endTimeISO: "2026-12-10T12:00:00.000Z",
    breakMs: 0,
    hourlyRate: 20,
  });
  before.call("persistState");
  await before.ctx.writeStateBackupNow();

  // ...then localStorage came back empty.
  const after = boot({}, a);
  assert.equal(await after.ctx.restoreStateFromBackupIfMissing(), true);
  after.call("loadStoredData");
  assert.deepEqual(after.get("projects").map((p) => p.id), ["p1"], "same local ids as before");
  assert.equal(after.get("logs").length, 1);
  assert.equal(after.get("restoredFromStateBackup").savedAt, 1797600000000);
});

test("an existing wt_state is never replaced by the copy", async () => {
  const a = adapter({ copy: { data: JSON.stringify({ schemaVersion: 8, projects: [project] }), savedAt: 1 } });
  const current = JSON.stringify({ schemaVersion: 8, projects: [{ ...project, name: "Current" }] });
  const h = boot({ wt_state: current }, a);
  assert.equal(await h.ctx.restoreStateFromBackupIfMissing(), false);
  assert.equal(h.localStorage.getItem("wt_state"), current);
});

test("no copy, an empty copy or a broken copy: nothing restored, fresh start as before", async () => {
  for (const copy of [null, { data: JSON.stringify({ schemaVersion: 8, projects: [] }) }, { data: "{broken" }]) {
    const h = boot({}, adapter({ copy }));
    assert.equal(await h.ctx.restoreStateFromBackupIfMissing(), false);
    assert.equal(h.localStorage.getItem("wt_state"), null);
  }
});

test("a shell without the adapter methods works exactly as before", async () => {
  const h = boot({}, { exportPDF() {} });
  assert.equal(await h.ctx.restoreStateFromBackupIfMissing(), false);
  h.call("loadStoredData");
  h.ref("projects").push(project);
  assert.equal(h.call("persistState"), true);
  assert.equal(await h.ctx.writeStateBackupNow(), false);
});
