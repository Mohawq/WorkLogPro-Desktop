// Manual entry: only a negative break is refused. A break longer than the
// shift is allowed on purpose (the owner's call, 2026-12-21) and saves as 0h.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

function submit({ start = "09:16", end = "11:30", breakMins }) {
  const h = loadCore();
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 5 }]);
  h.set("activeProjectId", "pA");
  h.set("logs", []);
  const doc = h.ref("document");
  const val = (id, v) => (doc.getElementById(id).value = v);
  val("mStartDate", "2026-12-16");
  val("mEndDate", "2026-12-16");
  val("mStartTime", start);
  val("mEndTime", end);
  val("mBreak", String(breakMins));
  val("mRate", "5");
  const brk = doc.getElementById("mBreak");
  brk.id = "mBreak";
  const attrs = {};
  brk.setAttribute = (k, v) => (attrs[k] = v);
  h.call("handleManualSubmit", { preventDefault() {} });
  return { logs: h.get("logs"), invalid: attrs["aria-invalid"] };
}

test("a break as long as or longer than the shift is allowed and saves as 0 hours", () => {
  for (const breakMins of [134, 173]) {
    const r = submit({ breakMins });
    assert.equal(r.logs.length, 1);
    assert.equal(r.logs[0].breakMs, breakMins * 60000);
    assert.equal(r.logs[0].netDurationMs, 0);
    assert.equal(r.invalid, "false");
  }
});

test("a negative break is refused", () => {
  assert.equal(submit({ breakMins: -10 }).logs.length, 0);
});

test("a normal break still saves, with net = gross - break", () => {
  const r = submit({ breakMins: 30 });
  assert.equal(r.logs.length, 1);
  assert.equal(r.logs[0].netDurationMs, (134 - 30) * 60000);
  assert.equal(r.invalid, "false");
});
