// Loads the real core/*.js files into an isolated Node `vm` context, the
// same way the shells load them with plain <script> tags: one shared global
// scope, top-level `let` state (logs, projects, ...) visible across files.
//
// Nothing in core/ is changed or copied. The browser pieces core/ touches
// at load time or in the functions under test are replaced with small
// stubs: an in-memory localStorage, a do-nothing DOM, no network, and an
// enqueueSyncOp() that records ops instead of writing to IndexedDB.
//
// Not loaded: core/sync-queue.js (IndexedDB) and core/auth.js (Supabase
// auth + settings UI). Nothing under test needs them. core/receipt-store.js
// IS loaded, but no IndexedDB exists here: tests that exercise the receipt
// migration replace putReceiptVerified()/discardReceipt() on ctx.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Day keys and toLocaleDateString() depend on the machine's time zone, so
// pin it. Node applies a runtime change to TZ immediately.
process.env.TZ = "UTC";

const CORE_DIR = path.join(__dirname, "..", "..", "core");
const CORE_FILES = [
  "theme.js",
  "language-ar.js",
  "language.js",
  "state.js",
  "storage.js",
  "receipt-store.js",
  "backend-supabase.js",
  "sync.js",
  "i18n.js",
  "projects.js",
  "shift-tracking.js",
  "invoicing.js",
  "xlsx.js",
  "reports.js",
  "history.js",
  "reminders.js",
  "ui.js",
];

function makeLocalStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
    _dump: () => Object.fromEntries(map),
  };
}

// Any element core/ asks for: accepts every property write, returns
// harmless defaults for reads. Rendering is not under test.
function makeElement() {
  const el = {
    value: "",
    textContent: "",
    innerHTML: "",
    checked: false,
    disabled: false,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild: (c) => c,
    removeChild: (c) => c,
    insertAdjacentElement: (_, c) => c,
    insertAdjacentHTML() {},
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    contains: () => false,
    closest: () => null,
    click() {},
  };
  return el;
}

function makeDocument() {
  const els = new Map();
  return {
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeElement());
      return els.get(id);
    },
    createElement: () => makeElement(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: makeElement(),
    documentElement: makeElement(),
    visibilityState: "visible",
  };
}

/**
 * @param {object} [opts]
 * @param {object} [opts.localStorage] initial localStorage contents (key -> string)
 * @param {string} [opts.backendFile] core/ file to load instead of backend-supabase.js
 * @param {object} [opts.globals] extra globals set before core/ loads
 * @returns harness with get/set for core's script-scope state
 */
function loadCore(opts = {}) {
  const localStorage = makeLocalStorage(opts.localStorage);
  const document = makeDocument();
  const queuedOps = [];
  const errors = [];

  const sandbox = {
    console: {
      log() {},
      info() {},
      warn() {},
      error: (...args) => errors.push(args),
    },
    localStorage,
    document,
    navigator: { onLine: false },
    location: { href: "http://localhost/" },
    crypto: require("node:crypto").webcrypto,
    alert() {},
    confirm: () => true,
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      if (t.unref) t.unref();
      return t;
    },
    clearTimeout,
    setInterval: () => 0, // sync.js's 30s foreground poll: never runs here
    clearInterval() {},
    Promise,
    structuredClone,
    Blob,
    atob,
    // Stand-in for core/sync-queue.js: record what would be queued.
    enqueueSyncOp: (table, record) => {
      queuedOps.push({ table, record: JSON.parse(JSON.stringify(record)) });
      return Promise.resolve();
    },
  };
  // Globals a test needs in place before core/ loads (e.g. the
  // Cloudflare adapter's WORKLOGPRO_API_URL).
  Object.assign(sandbox, opts.globals || {});
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  // opts.backendFile swaps the backend adapter (e.g. backend-cloudflare.js
  // for the Cloudflare contract tests). Only one adapter is ever loaded:
  // both declare BackendError.
  const files = CORE_FILES.map((f) =>
    f === "backend-supabase.js" && opts.backendFile ? opts.backendFile : f,
  );
  for (const file of files) {
    const full = path.join(CORE_DIR, file);
    vm.runInContext(fs.readFileSync(full, "utf8"), ctx, { filename: full });
  }

  // Helpers living in the same script scope, so they can read and assign
  // core's top-level `let` bindings (which are not properties of the
  // global object).
  vm.runInContext(
    `function __get(name) { return eval(name); }
     function __set(name, value) {
       globalThis.__slot = value;
       eval(name + " = globalThis.__slot");
       delete globalThis.__slot;
     }`,
    ctx,
  );

  // Like TZ above: expense/log date strings are read in this device's own
  // day/month order (localeDateOrder(), core/sync.js), which follows the
  // machine's locale. Fixtures are written month-first, so pin that; a
  // day-first Windows otherwise fails them. Tests of other orders pass
  // `order` to expenseDayKey() explicitly.
  vm.runInContext(`if (typeof _localeDateOrder !== "undefined") _localeDateOrder = "mdy";`, ctx);

  // No sync cycles: they'd try the network and start timers.
  ctx.scheduleSync = () => {};
  ctx.renderUI = () => {};

  const toPlain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

  return {
    ctx,
    localStorage,
    queuedOps,
    errors,
    /** Read a core global (e.g. "logs"). Returns a plain deep copy. */
    get: (name) => toPlain(ctx.__get(name)),
    /** Read a core global by reference (mutations are visible to core). */
    ref: (name) => ctx.__get(name),
    /** Assign a core global (e.g. set("logs", [...])). */
    set: (name, value) => ctx.__set(name, value),
    /** Call a core function by name. Result returned as a plain copy. */
    call: (fn, ...args) => toPlain(ctx[fn](...args)),
  };
}

module.exports = { loadCore, CORE_FILES };
