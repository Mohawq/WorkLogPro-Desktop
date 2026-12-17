// Two devices, one in-memory server (tests/helpers/fake-backend.js). The
// scenarios live in tests/helpers/sync-scenarios.js and also run against
// the real Cloudflare Worker (tests/cloudflare-backend.test.js).
"use strict";

const { createFakeServer } = require("./helpers/fake-backend.js");
const { defineSyncScenarios } = require("./helpers/sync-scenarios.js");

defineSyncScenarios({
  createServer: (opts) => createFakeServer(opts),
  realtime: true,
  supabaseStates: true,
});
