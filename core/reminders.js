// core/reminders.js — catches a timer that was left running (2026-12-24:
// the history had breaks of 638 and 173 minutes). Three parts:
//  - a warning in the Shift Tracker card once a break or shift runs past the
//    limits set in Settings, plus a system notification where the shell
//    offers one (window.platformAdapter.notify, desktop only today);
//  - "Forgot to stop the timer?", which ends the break or the shift at a
//    time in the past instead of now;
//  - the running timer's state for the desktop tray
//    (window.platformAdapter.setTimerStatus).
// Both adapter methods are optional: a shell without them just shows the
// card.

// Limits live in their own localStorage key, per device: like
// ONBOARDING_DISMISSED_KEY, not a wt_state field, so never synced.
const REMINDER_SETTINGS_KEY = "wt_ui_reminders";
const REMINDER_DEFAULTS = { breakMinutes: 60, shiftHours: 8 }; // 0 = off
const REMINDER_CHECK_MS = 30 * 1000;
const REMINDER_REPEAT_MS = 60 * 60 * 1000;
const REMINDER_MAX_NOTIFICATIONS = 3;

let reminderHidden = null; // reminder key the user pressed "It's correct" on
let reminderNotified = { key: null, count: 0, at: 0 };
let stopTimeFormOpen = false;
let reminderRenderedKey = null;

function getReminderSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(REMINDER_SETTINGS_KEY)) || {};
    const read = (k) =>
      Number.isFinite(saved[k]) && saved[k] >= 0 ? saved[k] : REMINDER_DEFAULTS[k];
    return { breakMinutes: read("breakMinutes"), shiftHours: read("shiftHours") };
  } catch (e) {
    return { ...REMINDER_DEFAULTS };
  }
}

function saveReminderSetting(key, value) {
  const n = parseFloat(value);
  const settings = getReminderSettings();
  settings[key] = Number.isFinite(n) && n >= 0 ? n : REMINDER_DEFAULTS[key];
  try {
    localStorage.setItem(REMINDER_SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error("WorkLog Pro: couldn't save the reminder setting:", e);
  }
  renderReminderSettings();
  checkTimer();
}

// Time worked so far in the running shift, breaks taken out.
function currentShiftWorkedMs(now) {
  let breakMs = Number(currentShift.totalBreakMs) || 0;
  if (currentShift.breakStart) breakMs += now - getMsTimestamp(currentShift.breakStart);
  return Math.max(0, now - getMsTimestamp(currentShift.startTime) - breakMs);
}

// The warning due right now, or null: { kind, key, sinceMs }.
function getTimerReminder(now = Date.now()) {
  if (!currentShift) return null;
  const limits = getReminderSettings();
  const startMs = getMsTimestamp(currentShift.startTime);
  if (currentShift.breakStart) {
    const breakStart = getMsTimestamp(currentShift.breakStart);
    if (!limits.breakMinutes || now - breakStart < limits.breakMinutes * 60000) return null;
    return { kind: "break", key: `break:${breakStart}`, sinceMs: breakStart };
  }
  if (!limits.shiftHours || currentShiftWorkedMs(now) < limits.shiftHours * 3600000) return null;
  return { kind: "shift", key: `shift:${startMs}`, sinceMs: startMs };
}

function formatReminderTime(ms) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const today = d.toDateString() === new Date().toDateString();
  return today ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function reminderText(reminder) {
  const since = formatReminderTime(reminder.sinceMs);
  return reminder.kind === "break"
    ? `You've been on break since ${since}. Still on break?`
    : `Your shift has been running since ${since}. Still working?`;
}

// Every 30 seconds and after every change (renderUI()).
function checkTimer(now = Date.now()) {
  renderTimerReminder();
  const adapter = window.platformAdapter || {};

  if (adapter.setTimerStatus) {
    const project = getActiveProject();
    const shiftProject = currentShift && projects.find((p) => p.id === currentShift.projectId);
    adapter.setTimerStatus({
      state: !currentShift ? "off" : currentShift.breakStart ? "break" : "working",
      project: (shiftProject || project || {}).name || "",
      canClockIn: Boolean(project),
      worked: currentShift ? formatMinutesHM(currentShiftWorkedMs(now) / 60000) : "",
    });
  }

  const reminder = getTimerReminder(now);
  if (!reminder || reminder.key === reminderHidden || !adapter.notify) return;
  if (reminderNotified.key !== reminder.key) {
    reminderNotified = { key: reminder.key, count: 0, at: 0 };
  }
  if (
    reminderNotified.count >= REMINDER_MAX_NOTIFICATIONS ||
    now - reminderNotified.at < REMINDER_REPEAT_MS
  ) {
    return;
  }
  reminderNotified.count += 1;
  reminderNotified.at = now;
  adapter.notify({
    title: reminder.kind === "break" ? "Still on break?" : "Still working?",
    body: reminderText(reminder),
  });
}

function dismissTimerReminder() {
  const reminder = getTimerReminder();
  reminderHidden = reminder ? reminder.key : null;
  stopTimeFormOpen = false;
  renderTimerReminder();
}

function toggleStopTimeForm() {
  stopTimeFormOpen = !stopTimeFormOpen;
  renderTimerReminder();
}

// "yyyy-mm-ddThh:mm" in local time, for a datetime-local input.
function localDateTimeInputValue(ms) {
  const d = new Date(ms);
  return `${localDateInputValue(d)}T${d.toTimeString().substring(0, 5)}`;
}

// Only rebuilt when what it says changes, so a sync finishing in the
// background can't wipe a time being typed.
function renderTimerReminder() {
  const box = document.getElementById("timerReminder");
  if (!box) return;
  if (!currentShift) {
    stopTimeFormOpen = false;
    reminderHidden = null;
    reminderRenderedKey = null;
    box.innerHTML = "";
    return;
  }

  const due = getTimerReminder();
  const reminder = due && due.key !== reminderHidden ? due : null;
  const onBreak = Boolean(currentShift.breakStart);
  const open = stopTimeFormOpen || Boolean(reminder);
  const key = [currentShift.startTime, currentShift.breakStart, currentShift.totalBreakMs, reminder && reminder.key, open].join("|");
  if (key === reminderRenderedKey) return;
  reminderRenderedKey = key;

  if (!open) {
    box.innerHTML = `
      <button type="button" onclick="toggleStopTimeForm()" class="w-full min-h-[44px] sm:min-h-0 text-xs text-slate-500 hover:text-slate-700 font-medium transition">
        Forgot to stop the timer?
      </button>`;
    return;
  }

  const button =
    "min-h-[44px] sm:min-h-0 px-3 py-2 text-xs font-semibold rounded-xl transition";
  box.innerHTML = `
    <div class="rounded-xl border p-4 space-y-3 ${reminder ? "bg-amber-50 border-amber-200" : "bg-slate-50 border-slate-200"}">
      ${reminder ? `<p class="text-sm font-semibold text-amber-900">${escapeHtml(reminderText(reminder))}</p>` : ""}
      <div>
        <label for="stopTimeInput" class="block text-xs font-medium text-slate-700 mb-1">
          ${onBreak ? "When did the break or your work really end?" : "When did you really finish?"}
        </label>
        <input type="datetime-local" id="stopTimeInput" value="${localDateTimeInputValue(onBreak ? currentShift.breakStart : Date.now())}"
          class="block w-full min-h-[44px] rounded-xl border border-slate-300 px-3 py-2 text-base sm:text-sm bg-white focus:ring-2 focus:ring-primary focus:outline-none" />
      </div>
      <div class="flex flex-wrap gap-2">
        ${onBreak ? `<button type="button" onclick="stopTimerAt('break')" class="${button} bg-white hover:bg-slate-100 text-slate-700 border border-slate-300">Break ended then</button>` : ""}
        <button type="button" onclick="stopTimerAt('shift')" class="${button} bg-primary hover:bg-primary/90 text-white">${onBreak ? "Finished work then" : "Clock out at that time"}</button>
        <button type="button" onclick="${reminder ? "dismissTimerReminder()" : "toggleStopTimeForm()"}" class="${button} text-slate-600 hover:bg-slate-100">${reminder ? "The timer is right" : "Cancel"}</button>
      </div>
    </div>`;
}

// Ends the running break or shift at the time in #stopTimeInput.
function stopTimerAt(what) {
  if (!currentShift) return;
  const input = document.getElementById("stopTimeInput");
  setFieldError(input, "");
  const now = Date.now();
  const startMs = getMsTimestamp(currentShift.startTime);
  const breakStart = currentShift.breakStart ? getMsTimestamp(currentShift.breakStart) : null;
  let at = new Date(input.value).getTime();
  if (!Number.isFinite(at)) {
    setFieldError(input, "Enter a date and time.");
    return;
  }
  // The field has no seconds: an untouched "break started" value means the
  // exact moment, not up to 59 seconds before it.
  if (breakStart && input.value === localDateTimeInputValue(breakStart)) at = breakStart;
  if (at > now) {
    setFieldError(input, "That's in the future.");
    return;
  }

  if (what === "break") {
    if (!breakStart || at <= breakStart) {
      setFieldError(input, `The break started at ${formatReminderTime(breakStart)}. Enter a later time.`);
      return;
    }
    endBreak(at);
  } else {
    if (at - startMs <= (Number(currentShift.totalBreakMs) || 0)) {
      setFieldError(input, `The shift started at ${formatReminderTime(startMs)}, so that leaves no work time.`);
      return;
    }
    clockOut(at);
  }
  stopTimeFormOpen = false;
  renderTimerReminder();
}

function renderReminderSettings() {
  const box = document.getElementById("reminderSettings");
  if (!box) return;
  const s = getReminderSettings();
  const field = (key, label, value, step) => `
    <div>
      <label for="reminder-${key}" class="block text-xs font-medium text-slate-700 mb-1">${label}</label>
      <input type="number" id="reminder-${key}" min="0" step="${step}" value="${value}" onchange="saveReminderSetting('${key}', this.value)"
        class="block w-full min-h-[44px] sm:min-h-0 rounded-xl border border-slate-300 px-3 py-2 text-base sm:text-sm focus:ring-2 focus:ring-primary focus:outline-none" />
    </div>`;
  box.innerHTML = `
    <div class="grid grid-cols-2 gap-3">
      ${field("breakMinutes", "Break longer than (min)", s.breakMinutes, 5)}
      ${field("shiftHours", "Work longer than (hours)", s.shiftHours, 0.5)}
    </div>
    <p class="text-xs text-slate-500 mt-1">Warns you if a timer looks forgotten. 0 turns a warning off. Set separately on each device.</p>`;
}

function initReminders() {
  renderReminderSettings();
  checkTimer();
  setInterval(() => checkTimer(), REMINDER_CHECK_MS);
}
