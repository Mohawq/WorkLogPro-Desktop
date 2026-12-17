// `npm test` entry point: runs every tests/*.test.js with Node's built-in
// test runner (node:test), no dependencies. Listing the files here instead
// of `node --test <glob>` keeps it working on any Node 18+ on Windows,
// where cmd.exe doesn't expand globs, and keeps it out of dist/.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).sort()) {
  require(path.join(__dirname, file));
}
