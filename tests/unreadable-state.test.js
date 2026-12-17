// Unreadable or half-loaded wt_state must never be overwritten by the next
// save. See loadFailure / handleLoadFailure() in core/storage.js and the
// zero-projects branch of initProjectFlow() in core/projects.js.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const PREFIX = "wt_state_unreadable_";
const backupKeys = (h) =>
  Object.keys(h.localStorage._dump()).filter((k) => k.startsWith(PREFIX));

function bootWith(stored, before) {
  const h = loadCore({ localStorage: stored });
  if (before) before(h);
  h.call("loadStoredData");
  return h;
}

test("unparseable wt_state: an exact copy is kept before anything can save", () => {
  const h = bootWith({ wt_state: "{not json" });
  const keys = backupKeys(h);
  assert.equal(keys.length, 1);
  assert.equal(h.localStorage.getItem(keys[0]), "{not json");
  assert.equal(h.get("loadFailure").backupKey, keys[0]);
});

test("with a copy kept, saving works again and the copy survives the save", () => {
  const h = bootWith({ wt_state: "{not json" });
  const [key] = backupKeys(h);
  assert.equal(h.call("persistState"), true);
  assert.equal(JSON.parse(h.localStorage.getItem("wt_state")).schemaVersion, h.get("SCHEMA_VERSION"));
  assert.equal(h.localStorage.getItem(key), "{not json", "original still there");
});

test("relaunching on the same unreadable data reuses the existing copy", () => {
  const first = bootWith({ wt_state: "{not json" });
  const again = bootWith(first.localStorage._dump());
  assert.equal(backupKeys(again).length, 1);
});

test("no room for a copy: saving is refused, so the original is never overwritten", () => {
  const h = bootWith({ wt_state: "{not json" }, (h) => {
    const realSet = h.localStorage.setItem;
    h.localStorage.setItem = (k, v) => {
      if (k.startsWith(PREFIX)) {
        const e = new Error("quota");
        e.name = "QuotaExceededError";
        throw e;
      }
      return realSet(k, v);
    };
  });
  assert.equal(h.get("loadFailure").backupKey, null);
  assert.equal(h.call("persistState"), false);
  assert.equal(h.localStorage.getItem("wt_state"), "{not json");
});

test("load aborting part-way (valid JSON) also keeps a copy of the original", () => {
  const raw = JSON.stringify({
    schemaVersion: 7,
    projects: [{ id: "p1", name: "A", hourlyRate: 20, syncId: "s1", updatedAt: 1 }],
    activeProjectId: "p1",
    logs: [],
    expenses: [],
    invoices: [{ id: 9, projectId: "p1" }],
  });
  const h = bootWith({ wt_state: raw }, (h) => {
    h.ctx.consolidateDailyLogs = () => {
      throw new RangeError("Invalid time value");
    };
  });
  const [key] = backupKeys(h);
  assert.equal(h.localStorage.getItem(key), raw);
  assert.equal(h.get("projects").length, 1, "projects still read first (4H)");
});

test("clean load: no failure recorded, no copy made", () => {
  const h = bootWith({});
  assert.equal(h.get("loadFailure"), null);
  assert.equal(backupKeys(h).length, 0);
});

test("after an unreadable load, the project picker is closable instead of forced", () => {
  const h = bootWith({ wt_state: "{not json" });
  const calls = [];
  h.ctx.openProjectPicker = (allowClose, warning) => calls.push({ allowClose, warning });
  h.call("initProjectFlow");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowClose, true);
  assert.match(calls[0].warning, /could not be read/);
});

test("a genuine fresh install still forces the first-project picker", () => {
  const h = bootWith({});
  const calls = [];
  h.ctx.openProjectPicker = (allowClose) => calls.push(allowClose);
  h.call("initProjectFlow");
  assert.deepEqual(calls, [false]);
});
