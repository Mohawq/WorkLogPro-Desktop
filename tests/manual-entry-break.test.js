// Manual entry: a break as long as the shift used to save silently as a
// 0-hour log (2026-12-16: 09:16-11:30 with a 173-minute break ended up on
// invoice #20 as 0h). Now the form refuses it with an error under the field.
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

test("a break as long as the shift is refused with an inline error (the 16/12 173-minute break)", () => {
  const r = submit({ breakMins: 173 });
  assert.equal(r.logs.length, 0);
  assert.equal(r.invalid, "true");
  assert.equal(submit({ breakMins: 134 }).logs.length, 0); // exactly the shift length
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
