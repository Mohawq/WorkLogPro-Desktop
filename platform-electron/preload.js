const { contextBridge, ipcRenderer } = require('electron');

// Minimal, safe bridge: the renderer can only ask the main process to export
// a given HTML string to a PDF the user picks via a native save dialog. No
// filesystem or Node API is exposed directly to the renderer.
contextBridge.exposeInMainWorld('invoiceAPI', {
  exportPDF: (htmlString, suggestedFileName) =>
    ipcRenderer.invoke('export-invoice-pdf', { html: htmlString, suggestedFileName }),
});

// The automatic wt_state copy kept in one fixed file in userData (see
// main.js). The renderer only passes a JSON string; it never names a path.
contextBridge.exposeInMainWorld('stateBackupAPI', {
  save: (data) => ipcRenderer.invoke('state-backup-save', data),
  load: () => ipcRenderer.invoke('state-backup-load'),
});

// Tray timer state, tray menu clicks and the forgotten-timer notification
// (core/reminders.js, via window.platformAdapter).
contextBridge.exposeInMainWorld('trayAPI', {
  setTimerStatus: (status) => ipcRenderer.send('timer-status', status),
  notify: (message) => ipcRenderer.send('notify', message),
  onAction: (callback) => ipcRenderer.on('tray-action', (event, action) => callback(action)),
});

// alert()/confirm() replacements (shell.html swaps them in). Synchronous on
// purpose, like the originals: core/ code reads confirm()'s answer inline.
contextBridge.exposeInMainWorld('dialogAPI', {
  alert: (message, buttons) => {
    ipcRenderer.sendSync('dialog-sync', { kind: 'alert', message: String(message ?? ''), buttons });
  },
  confirm: (message, buttons) =>
    ipcRenderer.sendSync('dialog-sync', { kind: 'confirm', message: String(message ?? ''), buttons }) === true,
});
