// styles/app.css is generated (`npm run css`), so a class added to the markup
// without regenerating it would silently have no effect. Also: the app must
// load nothing from other sites, or it opens unstyled with no internet.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const SHELLS = ["platform-electron/shell.html", "platform-web/index.html"];
const coreFiles = fs.readdirSync(path.join(root, "core")).filter((f) => f.endsWith(".js"));

// Class names that aren't Tailwind's: hooks for JS and the shells' own CSS.
const NOT_TAILWIND = /^(fa-.*|inv-(shift-check|expense-check|select-all)|group|modal-transition|safe-.*|tab-btn|active|stack-table.*|pulse-subtle)$/;

test("every class used in the markup is in styles/app.css (run `npm run css`)", () => {
  const css = read("styles/app.css").replace(/\\/g, "");
  const missing = new Set();
  [...SHELLS, ...coreFiles.map((f) => `core/${f}`)].forEach((file) => {
    // Invoice documents carry their own <style>, not Tailwind.
    const source = file.endsWith("invoicing.js")
      ? read(file).replace(/function generateInvoiceHTML[\s\S]*?async function exportInvoiceToPDF/, "")
      : read(file);
    for (const [, value] of source.matchAll(/class="([^"]*)"/g)) {
      value
        .replace(/\$\{[^}]*(\}|$)/g, " ")
        .split(/\s+/)
        .filter((c) => /^[a-z\-][\w\-:./[\]()%]*$/.test(c) && !NOT_TAILWIND.test(c))
        .forEach((c) => {
          if (!css.includes(`.${c}`)) missing.add(`${c} (${file})`);
        });
    }
  });
  assert.deepEqual([...missing], []);
});

test("the shells load no script, style or font from another site", () => {
  SHELLS.forEach((file) => {
    const external = read(file).match(/<(script|link)[^>]*(src|href)="https?:[^>]*>/g);
    assert.equal(external, null, file);
  });
  ["styles/app.css", "styles/fontawesome.css"].forEach((file) =>
    assert.doesNotMatch(read(file), /url\(["']?https?:/),
  );
});

test("the service worker caches every local file the web page loads", () => {
  const worker = read("platform-web/service-worker.js");
  const normalize = (f) => f.replace(/^\.\//, "");
  const cached = new Set(
    [...worker.match(/SHELL_ASSETS = \[([\s\S]*?)\];/)[1].matchAll(/^\s*"([^"]+)"/gm)].map((m) => normalize(m[1])),
  );
  const loaded = [
    ...read("platform-web/index.html").matchAll(/<script src="([^"]+)"|<link rel="stylesheet" href="([^"]+)"/g),
  ].map((m) => normalize(m[1] || m[2]));
  assert.ok(loaded.length > 15);
  assert.deepEqual(loaded.filter((f) => !cached.has(f)), []);
});

test("both shells load the same core files in the same order", () => {
  const list = (file) => [...read(file).matchAll(/<script src="[./]*\/core\/([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(list(SHELLS[0]), list(SHELLS[1]));
});
