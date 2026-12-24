// platform-web/service-worker.js
//
// Minimal service worker whose only job is to satisfy PWA installability
// criteria ("Add to Home Screen" on iOS, install prompts on
// Chrome/Android/desktop) and give repeat visits a small speed-up by
// caching the app shell. This is explicitly NOT an offline data strategy —
// core/storage.js still reads/writes localStorage directly and has no
// awareness of this cache. If the network is unavailable, cached shell
// files will still load, but nothing here queues writes or syncs data;
// that's future Supabase-backed work, out of scope for this pass.

// Bumped to v4 because index.html itself changed substantially (the
// Phase 1-3 UI/UX redesign — Cloud Sync promoted to its own card, Shift
// Settings split into sections, stacked mobile tables, etc.) — this is
// cache-first (see the fetch handler below), so a same-named cache would
// have kept serving the pre-redesign index.html to already-installed
// PWAs indefinitely, exactly the failure mode the v1->v2/v2->v3 bumps
// above were already guarding against.
//
// v5: realtime/instant-push sync touched core/sync.js, storage.js,
// auth.js, shift-tracking.js and index.html. Also adds the three sync
// files to SHELL_ASSETS — they were missing, so an installed PWA ran a
// MIX of cache-first (stale) core files and network-fresh sync files, and
// an offline launch couldn't load sync.js at all (ui.js then threw on
// isSupabaseConfigured). Every core file now updates together, on bump.
//
// v10: receipts moved to IndexedDB — adds core/receipt-store.js and
// changes storage.js, state.js, ui.js, projects.js, sync.js, index.html.
//
// v11: adds core/backend-supabase.js (the backend adapter, which now owns
// the Supabase client) and removes those definitions from core/sync.js —
// both must update together.
// v12: backend adapter phase 2 — auth.js, invoicing.js and sync.js changed.
// v13: backend adapter phase 3 — sync.js and backend-supabase.js changed.
// v14: supabase-js is now the vendored, pinned build (vendor/, added to
// SHELL_ASSETS below) instead of the unpkg @2 CDN script; realtime channel
// lifecycle rewrite (sync.js, backend-supabase.js), auth.js and
// sync-queue.js changed.
// v15: backend adapter phase 5 — auth.js and ui.js check backendReady()
// instead of isSupabaseConfigured(); backend-supabase.js comment.
// v16: two sync fixes — sync-queue.js (removePendingOpIfUnchanged) and
// sync.js (re-queue the running shift once a server blocker is gone).
// v17: Create Invoice hides already-invoiced items — invoicing.js and ui.js
// changed.
// v18: invoice renumbering (PR 13) — invoicing.js/sync.js changed.
// v19: phones share a real PDF (pdf-export.js, index.html) — adds the
// vendored html2canvas and jsPDF builds, loaded on first share.
// v21: Create Invoice button moved to the Invoices tab (index.html).
// v22: sync.js stops re-queueing a flagged invoice the server still refuses.
// v23: the backend moves to Cloudflare — loads core/backend-cloudflare.js
// instead of supabase-js + core/backend-supabase.js; sync.js changed.
// v27: automatic wt_state backup copy (state-backup.js, storage.js, ui.js).
// v28: receipts sync through R2 (sync.js, receipt-store.js, ui.js,
// backend-cloudflare.js, backend-supabase.js).
// v34: styling, icons and font are local (styles/), the page itself opens
// offline, and state-backup.js is cached (it was missing). Adds reports.js,
// xlsx.js and reminders.js.
// v35: phone notifications (push.js, reminders.js, backend-cloudflare.js).
// v36: invoice due dates and payment details.
// v37: history search and month groups (history.js, ui.js, invoicing.js).
// v38: dark mode (theme.js, index.html, app.css).
const CACHE_NAME = "worklogpro-shell-v40";

// Paths are relative to this file's own location (platform-web/), matching
// how index.html references core/*.js.
const SHELL_ASSETS = [
  // "./", not "index.html": the host redirects /index.html to /, and a
  // redirected response can't answer a page load.
  "./",
  "manifest.json",
  "icon.png",
  "pdf-export.js",
  "mobile-nav.js",
  "state-backup.js",
  "push.js",
  "./styles/app.css",
  "./styles/fontawesome.css",
  "./styles/fonts/fa-solid-900.woff2",
  "./styles/fonts/public-sans-latin-wght-normal.woff2",
  "./styles/fonts/public-sans-latin-ext-wght-normal.woff2",
  "./vendor/html2canvas-1.4.1.min.js",
  "./vendor/jspdf-4.2.1.umd.min.js",
  "./core/theme.js",
  "./core/language-ar.js",
  "./core/language.js",
  "./core/state.js",
  "./core/storage.js",
  "./core/receipt-store.js",
  "./core/sync-queue.js",
  "./core/backend-cloudflare.js",
  "./core/sync.js",
  "./core/auth.js",
  "./core/i18n.js",
  "./core/projects.js",
  "./core/shift-tracking.js",
  "./core/invoicing.js",
  "./core/xlsx.js",
  "./core/reports.js",
  "./core/history.js",
  "./core/reminders.js",
  "./core/ui.js",
];

// The app's language, written by index.html for the notifications below.
const PREFS_CACHE = "worklogpro-prefs";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME && key !== PREFS_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

// The page itself: network first, so a new version shows up as before, but
// the cached copy answers when there's no connection or it's slower than
// PAGE_TIMEOUT_MS.
const PAGE_TIMEOUT_MS = 3000;

async function loadPage(request) {
  const cached = await caches.match("./");
  if (!cached) return fetch(request);
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(cached), PAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([fetch(request), timeout]);
  } catch (err) {
    return cached;
  } finally {
    clearTimeout(timer);
  }
}

// Cache-first for the app shell files above; everything else (sync calls)
// passes through to the network untouched.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  if (event.request.mode === "navigate") {
    event.respondWith(loadPage(event.request));
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request);
    }),
  );
});

// Forgotten-timer notification from the server (cloudflare/src/push.js):
// { kind: "break" | "shift" | "test", sinceMs, key }. The text is written
// here so the time is in this phone's time zone. iPhone requires every push
// to show a notification, so an unreadable one still shows something.
self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data.json();
  } catch (e) {}
  event.waitUntil(showTimerNotification(message));
});

const NOTIFICATION_TEXTS = {
  en: {
    break: ["Still on break?", "You've been on break since {when}."],
    shift: ["Still working?", "Your shift has been running since {when}."],
    test: ["WorkLog Pro", "Notifications work on this device."],
    other: ["WorkLog Pro", "Check your timer."],
  },
  ar: {
    break: ["ما زلت في استراحة؟", "أنت في استراحة منذ {when}."],
    shift: ["ما زلت تعمل؟", "دوامك مستمر منذ {when}."],
    test: ["WorkLog Pro", "الإشعارات تعمل على هذا الجهاز."],
    other: ["WorkLog Pro", "تحقق من المؤقت."],
  },
};

async function showTimerNotification(message) {
  let language = "en";
  try {
    const saved = await (await caches.open(PREFS_CACHE)).match("app-language");
    if (saved && (await saved.text()) === "ar") language = "ar";
  } catch (e) {}
  const locale = language === "ar" ? "ar-u-nu-latn" : [];
  const since = new Date(message.sinceMs);
  const time = since.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const today = since.toDateString() === new Date().toDateString();
  const when = today ? time : `${since.toLocaleDateString(locale, { month: "short", day: "numeric" })}${language === "ar" ? "،" : ","} ${time}`;
  const texts = NOTIFICATION_TEXTS[language];
  const [title, body] = texts[message.kind] || texts.other;
  return self.registration.showNotification(title, {
    body: body.replace("{when}", when),
    dir: language === "ar" ? "rtl" : "ltr",
    lang: language,
    icon: "icon.png",
    tag: message.key || "worklogpro",
    renotify: true,
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((open) => (open.length ? open[0].focus() : self.clients.openWindow("./"))),
  );
});
