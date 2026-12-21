// Editing shifts by hand (2026-12-21): Work Time field + live summary,
// overlap refusal, and moving a running shift's start.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const MIN = 60000;

function setup(logs = []) {
  const h = loadCore();
  h.set("projects", [{ id: "pA", syncId: "proj-A", name: "A", hourlyRate: 5 }]);
  h.set("activeProjectId", "pA");
  h.set("logs", logs);
  const doc = h.ref("document");
  const el = (id) => {
    const e = doc.getElementById(id);
    e.id = id;
    return e;
  };
  const errors = {};
  ["mBreak", "mWork", "ebStartTime", "ebBreakMinutes"].forEach((id) => {
    el(id).setAttribute = (k, v) => {
      if (k === "aria-invalid") errors[id] = v === "true";
    };
  });
  return { h, el, errors };
}

function fillForm(el, { start = "09:00", end = "11:00", brk = "0", day = "2026-12-16" } = {}) {
  el("mStartDate").value = day;
  el("mEndDate").value = day;
  el("mStartTime").value = start;
  el("mEndTime").value = end;
  el("mBreak").value = brk;
  el("mRate").value = "5";
}

test("typing Work Time sets the break to span - work, and the summary shows the result", () => {
  const { h, el } = setup();
  fillForm(el, { start: "09:16", end: "11:30", brk: "173" });
  h.call("updateManualEntrySummary");
  assert.equal(el("mWork").value, "0");
  assert.match(el("mSummary").textContent, /covers the whole shift/);

  el("mWork").value = "90";
  h.call("updateManualEntrySummary", "work");
  assert.equal(String(el("mBreak").value), "44");
  assert.match(el("mSummary").textContent, /Work 1h 30m · \$7\.50/);
});

test("changing the end time keeps the break and recomputes Work Time", () => {
  const { h, el } = setup();
  fillForm(el, { start: "09:00", end: "13:00", brk: "30" });
  h.call("updateManualEntrySummary");
  assert.equal(el("mWork").value, "210");
  el("mEndTime").value = "11:00";
  h.call("updateManualEntrySummary");
  assert.equal(el("mWork").value, "90");
});

test("Work Time longer than the shift is refused inline and leaves the break alone", () => {
  const { h, el, errors } = setup();
  fillForm(el, { start: "09:00", end: "10:00", brk: "10" });
  el("mWork").value = "75";
  h.call("updateManualEntrySummary", "work");
  assert.equal(errors.mWork, true);
  assert.equal(el("mBreak").value, "10");
});

test("an entry overlapping another entry of the project is refused (it would count twice)", () => {
  const { h, el } = setup([
    {
      id: 1, syncId: "s1", projectId: "pA", date: "12/16/2026",
      startTimeISO: "2026-12-16T10:00:00.000Z", endTimeISO: "2026-12-16T11:00:00.000Z",
      breakMs: 0, netDurationMs: 60 * MIN, hourlyRate: 5,
    },
  ]);
  fillForm(el, { start: "10:30", end: "11:00" });
  h.call("handleManualSubmit", { preventDefault() {} });
  assert.equal(h.get("logs").length, 1);
  assert.match(el("mDateTimeError").textContent, /overlaps/);

  fillForm(el, { start: "08:00", end: "08:30" }); // before it: fine, merges
  h.call("handleManualSubmit", { preventDefault() {} });
  const day = h.get("logs").filter((l) => l.projectId === "pA");
  assert.equal(day.length, 1);
  assert.equal(day[0].netDurationMs, 90 * MIN);
});

test("an overlap under a minute (seconds the form can't show) is allowed", () => {
  const { h, el } = setup([
    {
      id: 1, syncId: "s1", projectId: "pA", date: "12/16/2026",
      startTimeISO: "2026-12-16T10:00:00.000Z", endTimeISO: "2026-12-16T11:00:40.000Z",
      breakMs: 0, netDurationMs: 60 * MIN, hourlyRate: 5,
    },
  ]);
  fillForm(el, { start: "11:00", end: "11:30" });
  h.call("handleManualSubmit", { preventDefault() {} });
  assert.equal(h.get("logs").length, 1);
  assert.equal(h.get("logs")[0].sessionCount, 2);
});

test("editing an entry doesn't count as overlapping itself", () => {
  const { h, el } = setup([
    {
      id: 1, syncId: "s1", projectId: "pA", date: "12/16/2026",
      startTimeISO: "2026-12-16T10:00:00.000Z", endTimeISO: "2026-12-16T11:00:00.000Z",
      breakMs: 0, netDurationMs: 60 * MIN, hourlyRate: 5,
    },
  ]);
  h.call("editLog", 1);
  assert.equal(el("mStartDate").value, "2026-12-16");
  el("mEndTime").value = "10:45";
  h.call("handleManualSubmit", { preventDefault() {} });
  assert.equal(h.get("logs")[0].netDurationMs, 45 * MIN);
});

test("moving a running shift's start back keeps a break in progress running", () => {
  const { h, el } = setup();
  const now = Date.now();
  h.set("currentShift", {
    syncId: "cs", projectId: "pA", startTime: now - 60 * MIN,
    breakStart: now - 10 * MIN, totalBreakMs: 0,
  });
  h.call("openEditActiveBreakModal");
  const start = new Date(now - 90 * MIN);
  el("ebStartDate").value = h.call("localDateInputValue", start);
  el("ebStartTime").value = start.toTimeString().substring(0, 5);
  h.call("saveActiveBreakEdit", { preventDefault() {} });
  const cs = h.get("currentShift");
  assert.ok(Math.abs(cs.startTime - (now - 90 * MIN)) < 61 * 1000);
  assert.ok(cs.breakStart, "break still running");
});

test("a running shift's start can't move into the future, and the break must fit", () => {
  const { h, el, errors } = setup();
  const now = Date.now();
  h.set("currentShift", { syncId: "cs", projectId: "pA", startTime: now - 60 * MIN, breakStart: null, totalBreakMs: 0 });
  h.call("openEditActiveBreakModal");
  el("ebBreakMinutes").value = "70";
  h.call("saveActiveBreakEdit", { preventDefault() {} });
  assert.equal(errors.ebBreakMinutes, true);
  assert.equal(h.get("currentShift").totalBreakMs, 0);

  const future = new Date(now + 60 * MIN);
  el("ebBreakMinutes").value = "0";
  el("ebStartDate").value = h.call("localDateInputValue", future);
  el("ebStartTime").value = future.toTimeString().substring(0, 5);
  h.call("saveActiveBreakEdit", { preventDefault() {} });
  assert.equal(errors.ebStartTime, true);
  assert.equal(h.get("currentShift").startTime, now - 60 * MIN);
});
