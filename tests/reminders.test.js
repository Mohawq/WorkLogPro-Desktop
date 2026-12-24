// Forgotten timers (core/reminders.js): the warning limits, and ending a
// break or shift at a past time.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./helpers/load-core.js");

const MIN = 60000;
const HOUR = 60 * MIN;

function running({ startedAgo, breakAgo = null, totalBreakMs = 0 }) {
  const sent = [];
  const statuses = [];
  const h = loadCore({
    globals: { platformAdapter: { notify: (m) => sent.push(m), setTimerStatus: (s) => statuses.push(s) } },
  });
  const now = Math.floor(Date.now() / MIN) * MIN; // the input has no seconds
  h.set("projects", [{ id: "A", syncId: "pA", name: "A", hourlyRate: 10 }]);
  h.set("activeProjectId", "A");
  h.set("currentShift", {
    startTime: now - startedAgo,
    breakStart: breakAgo === null ? null : now - breakAgo,
    totalBreakMs,
    projectId: "A",
    syncId: "s1",
    notes: "",
  });
  const input = h.ref("document").getElementById("stopTimeInput");
  const stopAt = (ms, what) => {
    input.value = h.ctx.localDateTimeInputValue(ms);
    h.call("stopTimerAt", what);
  };
  return { h, now, sent, statuses, stopAt };
}

test("a long break and a long shift are flagged at their limits, breaks not counted as work", () => {
  const kind = (opts) => {
    const { h, now } = running(opts);
    return h.ctx.getTimerReminder(now)?.kind ?? null;
  };
  assert.equal(kind({ startedAgo: 2 * HOUR, breakAgo: 59 * MIN }), null);
  assert.equal(kind({ startedAgo: 2 * HOUR, breakAgo: 60 * MIN }), "break");
  assert.equal(kind({ startedAgo: 8 * HOUR }), "shift");
  assert.equal(kind({ startedAgo: 8 * HOUR, totalBreakMs: 30 * MIN }), null);
});

test("0 turns a warning off", () => {
  const { h, now } = running({ startedAgo: 20 * HOUR });
  h.call("saveReminderSetting", "shiftHours", "0");
  assert.equal(h.ctx.getTimerReminder(now), null);
});

test("notifies hourly, at most three times, and not after 'The timer is right'", () => {
  const { h, now, sent } = running({ startedAgo: 9 * HOUR });
  for (let m = 0; m < 600; m++) h.ctx.checkTimer(now + m * MIN);
  assert.equal(sent.length, 3);

  const other = running({ startedAgo: 9 * HOUR });
  other.h.call("dismissTimerReminder");
  other.h.ctx.checkTimer(other.now);
  assert.equal(other.sent.length, 0);
});

test("finishing at the moment the forgotten break began drops that break (the 638-minute break)", () => {
  const { h, now, stopAt } = running({ startedAgo: 14 * HOUR, breakAgo: 10 * HOUR, totalBreakMs: 20 * MIN });
  stopAt(now - 10 * HOUR, "shift");
  const [log] = h.get("logs");
  assert.equal(h.get("currentShift"), null);
  assert.equal(log.netDurationMs, 4 * HOUR - 20 * MIN);
  assert.equal(log.breakMs, 20 * MIN);
  assert.equal(new Date(log.endTimeISO).getTime(), now - 10 * HOUR);
  assert.equal(log.syncId, "s1");
  assert.equal(h.queuedOps.at(-1).record.syncId, "s1");
});

test("ending a break in the past keeps the shift running", () => {
  const { h, now, stopAt } = running({ startedAgo: 5 * HOUR, breakAgo: 3 * HOUR });
  stopAt(now - 150 * MIN, "break");
  const shift = h.get("currentShift");
  assert.equal(shift.breakStart, null);
  assert.equal(shift.totalBreakMs, 30 * MIN);
});

test("impossible times are refused and change nothing", () => {
  const { h, now, stopAt } = running({ startedAgo: 5 * HOUR, breakAgo: 3 * HOUR });
  const before = h.get("currentShift");
  stopAt(now + 2 * HOUR, "shift");
  stopAt(now - 6 * HOUR, "shift");
  stopAt(now - 3 * HOUR, "break");
  h.ref("document").getElementById("stopTimeInput").value = "";
  h.call("stopTimerAt", "shift");
  assert.deepEqual(h.get("currentShift"), before);
  assert.equal(h.get("logs").length, 0);
});

test("the tray is told the state, project and time worked", () => {
  const { h, now, statuses } = running({ startedAgo: 2 * HOUR, breakAgo: 30 * MIN });
  h.ctx.checkTimer(now);
  const { labels, ...status } = statuses.at(-1);
  assert.equal(labels.endBreak, "End Break");
  assert.deepEqual(status, { state: "break", project: "A", canClockIn: true, worked: "1h 30m" });
});
