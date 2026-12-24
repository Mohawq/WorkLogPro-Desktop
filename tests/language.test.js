// The app's own screens in Arabic (core/language.js, core/language-ar.js).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadCore } = require("./helpers/load-core.js");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8").replace(/\r\n/g, "\n");
const SHELLS = ["platform-electron/shell.html", "platform-web/index.html"];
const load = (language) => loadCore({ localStorage: language ? { wt_ui_language: language } : {} }).ctx;
const arabic = vm.runInNewContext(`${read("core/language-ar.js")}; APP_ARABIC`);

const STRING = `"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'`;
const unquote = (literal) => vm.runInNewContext(literal);

// Sample values and marks in the markup that aren't words to translate.
const NOT_TRANSLATED = new Set(["00:00:00 AM", "Monday, Jan 1", "0.00 hrs", "EN", "AR"]);

test("every text passed to tx() and txCount() has Arabic", () => {
  const files = fs.readdirSync(path.join(root, "core")).map((f) => `core/${f}`);
  const missing = [];
  let found = 0;
  [...files, ...SHELLS, "platform-web/pdf-export.js"].forEach((file) => {
    const source = read(file);
    // tx("..."), tx(x ? "..." : "...")
    const single = new RegExp(`\\btx\\(\\s*(?:[^"'()]*\\?\\s*)?(${STRING})(?:\\s*:\\s*(${STRING}))?`, "g");
    for (const m of source.matchAll(single)) {
      [m[1], m[2]].filter(Boolean).map(unquote).forEach((text) => {
        found += 1;
        if (typeof arabic[text] !== "string") missing.push(`${file}: ${text}`);
      });
    }
    for (const m of source.matchAll(new RegExp(`\\btxCount\\(\\s*[^"']*?(${STRING}),\\s*(${STRING})`, "g"))) {
      const many = unquote(m[2]);
      if (!arabic[many] || arabic[many].length !== 5) missing.push(`${file}: ${many}`);
    }
  });
  assert.deepEqual(missing, []);
  assert.ok(found > 250, `only ${found} texts found: does the search still match the code?`);
});

test("every text in the shells' markup has Arabic", () => {
  const missing = new Set();
  SHELLS.forEach((file) => {
    const markup = read(file)
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/g, "");
    const texts = [
      ...markup.matchAll(/>([^<>]+)</g),
      ...markup.matchAll(/\s(?:placeholder|title|aria-label|alt)="([^"]*)"/g),
    ];
    assert.ok(texts.length > 100);
    texts.forEach(([, raw]) => {
      const text = raw.replace(/&amp;/g, "&").replace(/&#10;/g, "\n").trim().replace(/\s+/g, " ");
      if (/[A-Za-z]/.test(text) && !NOT_TRANSLATED.has(text) && typeof arabic[text] !== "string") {
        missing.add(`${file}: ${text}`);
      }
    });
  });
  assert.deepEqual([...missing], []);
});

test("a translation uses the same {values} as its English", () => {
  const values = (s) => [...new Set((s.match(/\{\w+\}/g) || []).filter((v) => v !== "{n}"))].sort().join();
  Object.entries(arabic).forEach(([english, translation]) => {
    [].concat(typeof translation === "string" ? translation : [...translation]).forEach((t) =>
      assert.equal(values(t), values(english), english),
    );
  });
});

test("English is the default and is returned unchanged", () => {
  const ctx = load();
  assert.equal(ctx.getAppLanguage(), "en");
  assert.equal(ctx.tx("Applies to {name}", { name: "A" }), "Applies to A");
  assert.equal(ctx.txCount(1, "{n} entry", "{n} entries"), "1 entry");
  assert.equal(ctx.txCount(2, "{n} entry", "{n} entries"), "2 entries");
  assert.equal(load("nonsense").getAppLanguage(), "en");
});

test("Arabic uses the right number form", () => {
  const ctx = load("ar");
  const count = (n) => ctx.txCount(n, "{n} invoice", "{n} invoices");
  assert.deepEqual([1, 2, 3, 11, 100].map(count), ["فاتورة واحدة", "فاتورتان", "3 فواتير", "11 فاتورة", "100 فاتورة"]);
});

test("in Arabic, names, amounts and dates keep their own direction", () => {
  const ctx = load("ar");
  assert.equal(ctx.tx("Applies to {name}", { name: "A (B)" }), "ينطبق على \u2066A (B)\u2069");
  assert.equal(ctx.tx("Due {date}", { date: "2026-12-05" }), "تستحق \u20662026-12-05\u2069");
  assert.equal(ctx.formatMoney(5), "\u2066$5.00\u2069");
  assert.equal(load().formatMoney(5), "$5.00");
});

test("the app's own notes are shown translated, the user's words never", () => {
  const ctx = load("ar");
  assert.equal(ctx.displayNote("Normal Shift"), "دوام عادي");
  assert.equal(ctx.displayNote("Paid"), "Paid");
  assert.equal(load().displayNote("Normal Shift"), "Normal Shift");
});

test("stored dates never follow the app's language", () => {
  ["core/ui.js", "core/sync.js", "core/shift-tracking.js"].forEach((file) =>
    assert.doesNotMatch(read(file), /\bdate: [^\n]*(appLocale|appTime|appDateTime|isAppRtl)/, file),
  );
});

test("the Excel export follows the language, and amounts stay numbers", () => {
  const [summary] = load("ar").buildReportSheets(2026, "");
  assert.equal(summary.name, "ملخص");
  assert.equal(summary.rtl, true);
  assert.equal(summary.rows[0][0], "يناير 2026");
  assert.equal(summary.rows[0][2], 0);
});
