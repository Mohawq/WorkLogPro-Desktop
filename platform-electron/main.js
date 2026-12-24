/* STREAMING_CHUNK:Defining Electron main process window management */
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, crashReporter, Notification, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');

// Local-only minidumps for every process (main included), written under
// app.getPath('crashDumps') (%APPDATA%\worklog-pro\Crashpad\ on Windows).
// Nothing is uploaded. Must start before the app is ready to cover the
// earliest crashes. Complements crash-log.txt below, which can't record a
// main-process crash.
crashReporter.start({ uploadToServer: false });

// A second launch (e.g. double-clicking the app/shortcut again while it's
// already running) just starts a SECOND process, whose only job is to
// focus the first instance's window (via 'second-instance' below) and
// exit — never allowed to open its own window. This used to also matter
// for handing off a worklogpro:// protocol URL (magic-link sign-in,
// removed — see CLAUDE.md section 4L), but kept independent of that: two
// instances writing to the same localStorage/IndexedDB concurrently is
// its own real bug, the same class as the tray-icon duplicate-instance
// incident documented elsewhere in this project. Must run before any
// window/tray setup below.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

// Windows shows notifications only for an app id that matches the installed
// shortcut's (package.json build.appId).
if (process.platform === 'win32') app.setAppUserModelId('com.worklogpro.app');

let win = null;
let tray = null;
let isQuitting = false;

function focusExistingWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show(); // the window may be hidden to tray, not minimized
  win.focus();
}

// Gives keyboard focus back to the page. On Windows, after a dialog closes
// (the renderer's own alert/confirm, or the PDF save dialog), Electron can
// leave the page unable to take typing until the window is refocused by
// hand: fields click, number arrows work, but keys do nothing.
function refocusPage() {
  if (!win || win.isDestroyed()) return;
  win.focus();
  win.webContents.focus();
}

// Native replacement for the renderer's alert()/confirm() (see preload.js
// and shell.html). Returns true for OK.
ipcMain.on('dialog-sync', (event, { kind, message, buttons } = {}) => {
  const okLabel = String((buttons && buttons.ok) || 'OK');
  const cancelLabel = String((buttons && buttons.cancel) || 'Cancel');
  const isConfirm = kind === 'confirm';
  let ok = !isConfirm;
  try {
    const owner = win && !win.isDestroyed() ? win : undefined;
    const options = {
      type: isConfirm ? 'question' : 'info',
      title: 'WorkLog Pro',
      message: String(message ?? ''),
      buttons: isConfirm ? [okLabel, cancelLabel] : [okLabel],
      defaultId: 0,
      cancelId: isConfirm ? 1 : 0,
      noLink: true,
    };
    const choice = owner
      ? dialog.showMessageBoxSync(owner, options)
      : dialog.showMessageBoxSync(options);
    ok = isConfirm ? choice === 0 : true;
  } finally {
    event.returnValue = ok;
    setTimeout(refocusPage, 0);
  }
});

function createWindow() {
win = new BrowserWindow({
width: 1100,
height: 800,
minWidth: 800,
minHeight: 600,
icon: path.join(__dirname, '..', 'icon.png'),
// Shown until the page has loaded; slate-50 in styles/tailwind.input.css.
backgroundColor: nativeTheme.shouldUseDarkColors ? '#0B1220' : '#F8FAFC',
webPreferences: {
nodeIntegration: false,
contextIsolation: true,
preload: path.join(__dirname, 'preload.js')
}
});

// Remove top menu bar for a clean desktop app look
win.setMenuBarVisibility(false);

// Load the platform shell (loads core/*.js, then defines window.platformAdapter)
win.loadFile(path.join(__dirname, 'shell.html'));

// Intercept the close (X) button click
win.on('close', (event) => {
if (!isQuitting) {
event.preventDefault(); // Stop window from closing/destroying
win.hide();             // Hide window to system tray
return false;
}
});
}

function createTray() {
let iconPath = path.join(__dirname, '..', 'icon.png');
let icon;

try {
icon = nativeImage.createFromPath(iconPath);
if (icon.isEmpty()) {
// Create empty fallback image if icon.png is missing
icon = nativeImage.createEmpty();
}
} catch (e) {
icon = nativeImage.createEmpty();
}

tray = new Tray(icon);
tray.setToolTip('WorkLog Pro - Time Tracker');

updateTray({ state: 'off', canClockIn: false });

// Left-clicking the system tray icon toggles the window view
tray.on('click', () => {
if (win.isVisible()) {
win.hide();
} else {
win.show();
win.focus();
}
});
}

// Right-click menu and tooltip for the timer state the page last reported.
// Rebuilt only when it changes: replacing the menu closes it if it's open.
let trayStatusKey = null;

// The page sends these in the app's language (core/reminders.js).
const TRAY_LABELS = {
off: 'Clocked out',
working: 'Working, {worked} worked',
break: 'On break, {worked} worked',
clockIn: 'Clock In',
startBreak: 'Start Break',
endBreak: 'End Break',
clockOut: 'Clock Out',
open: 'Open WorkLog Pro',
quit: 'Quit'
};

function updateTray(status) {
if (!tray || tray.isDestroyed()) return;
const state = ['off', 'working', 'break'].includes(status.state) ? status.state : 'off';
const project = String(status.project || '').slice(0, 40);
const worked = String(status.worked || '').slice(0, 20);
const labels = { ...TRAY_LABELS };
Object.keys(labels).forEach((k) => {
if (status.labels && status.labels[k]) labels[k] = String(status.labels[k]).slice(0, 60);
});

// Windows cuts a tooltip at 127 characters.
tray.setToolTip(
`WorkLog Pro - ${labels[state].replace('{worked}', worked)}${state !== 'off' && project ? ` (${project})` : ''}`
);

const key = JSON.stringify([state, project, Boolean(status.canClockIn), labels]);
if (key === trayStatusKey) return;
trayStatusKey = key;

const action = (label, name, enabled = true) => ({
label,
enabled,
click: () => {
if (win && !win.isDestroyed()) win.webContents.send('tray-action', name);
}
});
const clockItems = {
off: [action(project ? `${labels.clockIn} (${project.replace(/&/g, '&&')})` : labels.clockIn, 'clock-in', Boolean(status.canClockIn))],
working: [action(labels.startBreak, 'start-break'), action(labels.clockOut, 'clock-out')],
break: [action(labels.endBreak, 'end-break'), action(labels.clockOut, 'clock-out')]
}[state];

tray.setContextMenu(Menu.buildFromTemplate([
...clockItems,
{ type: 'separator' },
{
label: labels.open,
click: () => {
win.show();
win.focus();
}
},
{ type: 'separator' },
{
label: labels.quit,
click: () => {
isQuitting = true;
app.quit();
}
}
]));
}

ipcMain.on('timer-status', (event, status) => updateTray(status || {}));

// Kept until closed, or Windows' click event is lost to garbage collection.
let notification = null;

ipcMain.on('notify', (event, message) => {
if (!Notification.isSupported()) return;
const { title, body } = message || {};
notification = new Notification({
title: String(title || 'WorkLog Pro'),
body: String(body || ''),
icon: path.join(__dirname, '..', 'icon.png')
});
notification.on('click', focusExistingWindow);
notification.show();
});

// Automatic copy of wt_state in a plain file in userData, outside
// Chromium's localStorage (core/storage.js's restoreStateFromBackupIfMissing()
// explains why). Written atomically: temp file, then rename. The previous
// copy is kept as .prev.json and read if the main file is missing or
// unreadable. Only a JSON string goes in and out; no paths come from the
// renderer.
const STATE_BACKUP_FILE = 'wt_state_backup.json';
const STATE_BACKUP_PREV = 'wt_state_backup.prev.json';
const MAX_STATE_BACKUP_CHARS = 200 * 1024 * 1024;

ipcMain.handle('state-backup-save', async (event, data) => {
if (typeof data !== 'string' || data.length === 0 || data.length > MAX_STATE_BACKUP_CHARS) {
throw new Error('Invalid backup data');
}
JSON.parse(data); // never store something that can't be read back
const dir = app.getPath('userData');
const file = path.join(dir, STATE_BACKUP_FILE);
const prev = path.join(dir, STATE_BACKUP_PREV);
const tmp = path.join(dir, `${STATE_BACKUP_FILE}.tmp`);
await fs.promises.writeFile(tmp, data, 'utf-8');
if (fs.existsSync(file)) await fs.promises.copyFile(file, prev);
await fs.promises.rename(tmp, file);
return true;
});

ipcMain.handle('state-backup-load', async () => {
const dir = app.getPath('userData');
for (const name of [STATE_BACKUP_FILE, STATE_BACKUP_PREV]) {
const file = path.join(dir, name);
try {
const data = await fs.promises.readFile(file, 'utf-8');
JSON.parse(data);
const { mtimeMs } = await fs.promises.stat(file);
return { data, savedAt: Math.round(mtimeMs) };
} catch (e) {
// missing or unreadable: try the previous copy
}
}
return null;
});

// Renders a fully self-contained invoice HTML string to PDF via a hidden,
// offscreen window (the renderer has no filesystem/print access under
// contextIsolation), then writes it to a path the user picks.
ipcMain.handle('export-invoice-pdf', async (event, { html, suggestedFileName }) => {
const { canceled, filePath } = await dialog.showSaveDialog(win, {
title: 'Export Invoice PDF',
defaultPath: suggestedFileName || 'Invoice.pdf',
filters: [{ name: 'PDF Documents', extensions: ['pdf'] }]
});

if (canceled || !filePath) {
refocusPage();
return { success: false, error: 'canceled' };
}

const tempHtmlPath = path.join(app.getPath('temp'), `worklogpro-invoice-${Date.now()}.html`);
let pdfWin = null;

try {
fs.writeFileSync(tempHtmlPath, html, 'utf-8');

pdfWin = new BrowserWindow({
show: false,
webPreferences: {
nodeIntegration: false,
contextIsolation: true
}
});

// loadFile's promise resolves after did-finish-load, so the page (and its
// inline styles/content) is fully ready before we print it.
await pdfWin.loadFile(tempHtmlPath);

const pdfBuffer = await pdfWin.webContents.printToPDF({
printBackground: true,
pageSize: 'A4',
margins: { top: 0, bottom: 0, left: 0, right: 0 }
});

await fs.promises.writeFile(filePath, pdfBuffer);

return { success: true, filePath };
} catch (err) {
return { success: false, error: err.message };
} finally {
if (pdfWin) pdfWin.destroy();
fs.unlink(tempHtmlPath, () => {});
refocusPage();
}
});

// Fired on the FIRST (already-running) instance whenever a second launch
// is attempted — just brings focus to the existing window instead of
// letting a second one open (see the requestSingleInstanceLock() comment
// at the top of this file).
app.on('second-instance', () => {
focusExistingWindow();
});

// Crash breadcrumbs: when a renderer or helper process (GPU, utility,
// network service, ...) dies, append one line to crash-log.txt in
// userData (%APPDATA%\worklog-pro\ on Windows), so a crash that the user
// only sees as a Windows "Exception Breakpoint 0x80000003" dialog leaves a
// record. details.reason === 'oom' means the renderer ran out of memory.
// Main-process crashes can't be caught here (they kill this code too);
// crashReporter's minidumps at the top of this file cover those.
const CRASH_LOG_FILE = 'crash-log.txt';

function appendCrashLog(kind, details, extra) {
try {
const line = JSON.stringify({
time: new Date().toISOString(),
kind,
reason: details && details.reason,
exitCode: details && details.exitCode,
type: details && details.type,
name: details && details.name,
serviceName: details && details.serviceName,
appVersion: app.getVersion(),
electron: process.versions.electron,
...extra,
});
fs.appendFileSync(path.join(app.getPath('userData'), CRASH_LOG_FILE), line + '\n', 'utf-8');
} catch (err) {
console.error('WorkLog Pro: could not write crash log:', err);
}
}

app.on('render-process-gone', (event, webContents, details) => {
let url = null;
try { url = webContents && !webContents.isDestroyed() ? webContents.getURL() : null; } catch (err) {}
appendCrashLog('render-process-gone', details, { url });
});

app.on('child-process-gone', (event, details) => {
appendCrashLog('child-process-gone', details);
});

app.whenReady().then(() => {
createWindow();
createTray();
});

// Ensure flag is set when quitting via taskbar or system commands
app.on('before-quit', () => {
isQuitting = true;
});

app.on('window-all-closed', () => {
// Keep app active in tray on Windows even if all windows are hidden
if (process.platform !== 'darwin') {
// Intentionally empty
}
});

app.on('activate', () => {
if (BrowserWindow.getAllWindows().length === 0) {
createWindow();
} else {
win.show();
}
});
