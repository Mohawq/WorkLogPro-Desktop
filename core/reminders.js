// core/reminders.js — catches a timer that was left running (2026-12-24:
// the history had breaks of 638 and 173 minutes). The parts:
//  - a warning in the Shift Tracker card once a break or shift runs past the
//    limits set in Settings, plus a system notification where the shell
//    offers one (window.platformAdapter.notify, desktop only);
//  - "Forgot to stop the timer?", which ends the break or the shift at a
//    time in the past instead of now;
//  - the running timer's state for the desktop tray
//    (window.platformAdapter.setTimerStatus).
//  - on the phone, a notification from the server while the app is closed
//    (cloudflare/src/push.js; window.platformAdapter.push, web only).
// All adapter methods are optional: a shell without them just shows the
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
  refreshPhoneAlerts();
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
  const time = appTime(d, { hour: "2-digit", minute: "2-digit" });
  const today = d.toDateString() === new Date().toDateString();
  return today ? time : `${d.toLocaleDateString(appLocale(), { month: "short", day: "numeric" })}${isAppRtl() ? "،" : ","} ${time}`;
}

function reminderText(reminder) {
  const since = formatReminderTime(reminder.sinceMs);
  return reminder.kind === "break"
    ? tx("You've been on break since {since}. Still on break?", { since })
    : tx("Your shift has been running since {since}. Still working?", { since });
}

// The desktop tray's texts, in the app's language. {project} and {worked}
// are filled in by platform-electron/main.js.
function trayLabels() {
  return {
    off: tx("Clocked out"),
    working: tx("Working, {worked} worked"),
    break: tx("On break, {worked} worked"),
    clockIn: tx("Clock In"),
    startBreak: tx("Start Break"),
    endBreak: tx("End Break"),
    clockOut: tx("Clock Out"),
    open: tx("Open WorkLog Pro"),
    quit: tx("Quit"),
  };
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
      labels: trayLabels(),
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
    title: reminder.kind === "break" ? tx("Still on break?") : tx("Still working?"),
    body: reminderText(reminder),
  });
}

function dismissTimerReminder() {
  const reminder = getTimerReminder();
  reminderHidden = reminder ? reminder.key : null;
  // Stops the phone's notifications about it too, from whichever device.
  if (reminder && window.backend && window.backend.push && phoneAlerts.signedIn) {
    window.backend.push.mute(reminder.key).catch(() => {});
  }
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
  const key = [currentShift.startTime, currentShift.breakStart, currentShift.totalBreakMs, reminder && reminder.key, open, getAppLanguage()].join("|");
  if (key === reminderRenderedKey) return;
  reminderRenderedKey = key;

  if (!open) {
    box.innerHTML = `
      <button type="button" onclick="toggleStopTimeForm()" class="w-full min-h-[44px] sm:min-h-0 text-xs text-slate-500 hover:text-slate-700 font-medium transition">
        ${tx("Forgot to stop the timer?")}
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
          ${onBreak ? tx("When did the break or your work really end?") : tx("When did you really finish?")}
        </label>
        <input type="datetime-local" id="stopTimeInput" value="${localDateTimeInputValue(onBreak ? currentShift.breakStart : Date.now())}"
          class="block w-full min-h-[44px] rounded-xl border border-slate-300 px-3 py-2 text-base sm:text-sm bg-white focus:ring-2 focus:ring-primary focus:outline-none" />
      </div>
      <div class="flex flex-wrap gap-2">
        ${onBreak ? `<button type="button" onclick="stopTimerAt('break')" class="${button} bg-white hover:bg-slate-100 text-slate-700 border border-slate-300">${tx("Break ended then")}</button>` : ""}
        <button type="button" onclick="stopTimerAt('shift')" class="${button} bg-primary hover:bg-primary/90 text-white">${onBreak ? tx("Finished work then") : tx("Clock out at that time")}</button>
        <button type="button" onclick="${reminder ? "dismissTimerReminder()" : "toggleStopTimeForm()"}" class="${button} text-slate-600 hover:bg-slate-100">${reminder ? tx("The timer is right") : tx("Cancel")}</button>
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
    setFieldError(input, tx("Enter a date and time."));
    return;
  }
  // The field has no seconds: an untouched "break started" value means the
  // exact moment, not up to 59 seconds before it.
  if (breakStart && input.value === localDateTimeInputValue(breakStart)) at = breakStart;
  if (at > now) {
    setFieldError(input, tx("That's in the future."));
    return;
  }

  if (what === "break") {
    if (!breakStart || at <= breakStart) {
      setFieldError(input, tx("The break started at {time}. Enter a later time.", { time: formatReminderTime(breakStart) }));
      return;
    }
    endBreak(at);
  } else {
    if (at - startMs <= (Number(currentShift.totalBreakMs) || 0)) {
      setFieldError(input, tx("The shift started at {time}, so that leaves no work time.", { time: formatReminderTime(startMs) }));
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
      ${field("breakMinutes", tx("Break longer than (min)"), s.breakMinutes, 5)}
      ${field("shiftHours", tx("Work longer than (hours)"), s.shiftHours, 0.5)}
    </div>
    <p class="text-xs text-slate-500 mt-1">${tx("Warns you if a timer looks forgotten. 0 turns a warning off. Set separately on each device.")}</p>
    <div id="phoneAlerts"></div>`;
  renderPhoneAlerts();
}

// --- Phone notifications while the app is closed ------------------------

// status: "off" | "on" | "blocked" (refused in the phone's settings) |
// "install" (iPhone: only works from the Home Screen icon) | "unsupported"
const phoneAlerts = { status: "off", signedIn: false, busy: false, message: "", isError: false };

function phoneAlertsHtml() {
  if (!(window.platformAdapter && window.platformAdapter.push) || !(window.backend && window.backend.push)) return "";
  const { status, signedIn, busy, message, isError } = phoneAlerts;
  const button = "min-h-[44px] px-4 py-2 text-sm font-semibold rounded-xl transition disabled:opacity-50";
  const off = busy ? "disabled" : "";
  let body;
  if (!signedIn) {
    body = `<p class="text-xs text-slate-500">${tx("Sign in under Cloud Sync to get a notification even when the app is closed.")}</p>`;
  } else if (status === "install") {
    body = `<p class="text-xs text-slate-500">${tx("Add WorkLog Pro to your Home Screen and open it from there to turn on notifications.")}</p>`;
  } else if (status === "unsupported") {
    body = `<p class="text-xs text-slate-500">${tx("This browser doesn't support notifications.")}</p>`;
  } else if (status === "blocked") {
    body = `<p class="text-xs text-slate-500">${tx("Notifications are blocked. Allow them for WorkLog Pro in your phone's settings, then reopen the app.")}</p>`;
  } else if (status === "on") {
    body = `
      <p class="text-xs text-slate-500">${tx("On. You'll get a notification when a timer passes these limits, even with the app closed.")}</p>
      <div class="flex flex-wrap gap-2">
        <button type="button" ${off} onclick="testPhoneAlerts()" class="${button} bg-white hover:bg-slate-100 text-slate-700 border border-slate-300">${tx("Send a test")}</button>
        <button type="button" ${off} onclick="disablePhoneAlerts()" class="${button} text-slate-600 hover:bg-slate-100">${tx("Turn off")}</button>
      </div>`;
  } else {
    body = `
      <p class="text-xs text-slate-500">${tx("Get a notification when a timer passes these limits, even with the app closed.")}</p>
      <button type="button" ${off} onclick="enablePhoneAlerts()" class="${button} w-full bg-primary hover:bg-primary/90 text-white">${tx("Turn on notifications")}</button>`;
  }
  return `
    <div class="mt-3 pt-3 border-t border-slate-200 space-y-3">
      <p class="text-xs font-medium text-slate-700">${tx("Phone notifications")}</p>
      ${body}
      ${message ? `<p role="status" class="text-xs ${isError ? "text-destructive" : "text-accent"}">${escapeHtml(message)}</p>` : ""}
    </div>`;
}

// Its own box, so an update arriving late can't wipe a limit being typed.
function renderPhoneAlerts() {
  const box = document.getElementById("phoneAlerts");
  if (box) box.innerHTML = phoneAlertsHtml();
}

async function runPhoneAlerts(action) {
  if (phoneAlerts.busy) return;
  Object.assign(phoneAlerts, { busy: true, message: "", isError: false });
  renderPhoneAlerts();
  try {
    phoneAlerts.message = (await action(window.platformAdapter.push, window.backend.push)) || "";
  } catch (err) {
    console.error("WorkLog Pro: phone notifications:", err);
    phoneAlerts.message = tx(err.message || "That didn't work. Please try again.");
    phoneAlerts.isError = true;
  }
  phoneAlerts.busy = false;
  renderPhoneAlerts();
}

// Subscribes this device (or finds its subscription) and tells the server
// its limits.
async function registerPhoneAlerts(device, server) {
  const subscription = await device.subscribe(await server.getKey());
  await server.subscribe({ ...subscription, ...getReminderSettings() });
  return subscription.endpoint;
}

function enablePhoneAlerts() {
  return runPhoneAlerts(async (device, server) => {
    // First, straight from the tap: iPhone refuses to ask later.
    phoneAlerts.status = await device.requestPermission();
    if (phoneAlerts.status === "blocked") return "";
    await registerPhoneAlerts(device, server);
    phoneAlerts.status = "on";
    return tx("Notifications are on.");
  });
}

function testPhoneAlerts() {
  return runPhoneAlerts(async (device, server) => {
    await server.test(await registerPhoneAlerts(device, server));
    return tx("Sent. It should arrive in a few seconds.");
  });
}

function disablePhoneAlerts() {
  return runPhoneAlerts(async (device, server) => {
    // The device's own subscription goes first: with it gone nothing can
    // arrive, even if the server can't be reached.
    const endpoint = await device.unsubscribe();
    phoneAlerts.status = "off";
    if (endpoint) await server.unsubscribe(endpoint).catch(() => {});
    return tx("Notifications are off.");
  });
}

// At launch, after signing in or out and when a limit changes: shows the
// real state, and keeps the server's copy (limits, session) current.
async function refreshPhoneAlerts() {
  const device = window.platformAdapter && window.platformAdapter.push;
  const server = window.backend && window.backend.push;
  if (!server) return;
  try {
    phoneAlerts.signedIn = Boolean(await window.backend.auth.getSession());
    if (!device) return;
    phoneAlerts.status = await device.status();
    if (phoneAlerts.signedIn && phoneAlerts.status === "on") await registerPhoneAlerts(device, server);
  } catch (err) {
    console.warn("WorkLog Pro: couldn't refresh phone notifications:", err);
  } finally {
    renderPhoneAlerts();
  }
}

function initReminders() {
  refreshPhoneAlerts();
  if (window.backend && window.backend.push) window.backend.auth.onChange(() => refreshPhoneAlerts());
  renderReminderSettings();
  checkTimer();
  let today = localDateInputValue(new Date());
  setInterval(() => {
    checkTimer();
    // An invoice can turn overdue overnight while the app stays open.
    const day = localDateInputValue(new Date());
    if (day === today) return;
    today = day;
    renderInvoiceHistory();
    renderReports();
  }, REMINDER_CHECK_MS);
}
