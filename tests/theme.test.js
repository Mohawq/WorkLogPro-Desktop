// Light/dark mode (core/theme.js, styles/tailwind.input.css).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadCore } = require("./helpers/load-core.js");

const load = (deviceIsDark, saved) => {
  const media = { matches: deviceIsDark, addEventListener() {} };
  return loadCore({
    localStorage: saved ? { wt_ui_theme: saved } : {},
    globals: { matchMedia: () => media },
  }).ctx;
};

test("without a choice the app follows the device; a choice wins and is remembered", () => {
  assert.equal(load(true).isDarkTheme(), true);
  assert.equal(load(false).isDarkTheme(), false);
  assert.equal(load(true, "light").isDarkTheme(), false);
  assert.equal(load(false, "dark").isDarkTheme(), true);
  assert.equal(load(true, "nonsense").getThemeChoice(), "auto");

  const ctx = load(true);
  ctx.setTheme("light");
  assert.equal(ctx.isDarkTheme(), false);
  assert.equal(ctx.localStorage.getItem("wt_ui_theme"), "light");
});

test("every theme color has a light and a dark value", () => {
  const css = fs.readFileSync(path.join(__dirname, "../styles/tailwind.input.css"), "utf8");
  const names = (selector) => {
    const block = css.slice(css.indexOf(`${selector} {`)).split("}")[0];
    return [...block.matchAll(/(--[\w-]+):/g)].map((m) => m[1]).sort();
  };
  const light = names(":root");
  assert.deepEqual(names("html.dark"), light);

  const used = new Set();
  const { extend } = require("../styles/tailwind.config.js").theme;
  JSON.stringify(extend).replace(/var\((--[\w-]+)\)/g, (_, name) => used.add(name));
  assert.deepEqual([...used].sort(), light);
});
