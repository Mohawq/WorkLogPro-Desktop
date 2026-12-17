// WorkLog Pro API — the Cloudflare Worker that replaces Supabase.
// core/backend-cloudflare.js is its only client. Bindings (wrangler.toml):
//   DB               D1 database (cloudflare/schema.sql)
//   SIGNUP_ALLOWLIST comma-separated emails allowed to create an account
//   PBKDF2_ITERATIONS optional, tests only (default 100,000)
//
// Routes (all JSON; all but /v1/auth/signup|signin need a bearer token):
//   POST /v1/auth/signup          { email, password } -> { user, session }
//   POST /v1/auth/signin          { email, password } -> { user, session }
//   POST /v1/auth/signout
//   GET  /v1/auth/session         -> { user }
//   POST /v1/rows/:table          wire row -> { applied, row? }
//   GET  /v1/rows/:table/:id      -> { row }
//   GET  /v1/changes/:table?since=<ms> -> { rows, cursorField }
//   GET  /v1/ids/:table           -> { rows: [{ id, updated_at }] }
//   GET  /v1/active-shifts?limit= -> { rows }
//   GET  /v1/invoices/by-number/:n -> { rows }
//   GET  /v1/settings             -> { row }
//   PUT  /v1/settings             -> { applied, row? }
//   POST /v1/invoice-number       -> { number }
//   GET  /v1/health               -> { ok }   (no auth; for deploy checks)
// Realtime (Durable Object) comes in phase 2.

import { CORS_HEADERS, HttpError, errorResponse, json, nowMs, readJson } from "./http.js";
import * as auth from "./auth.js";
import * as data from "./data.js";

async function route(request, env) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["v1", ...]
  const method = request.method;
  if (parts[0] !== "v1") throw new HttpError(404, "other", "Not found");
  const [, a, b, c] = parts;

  if (a === "health" && method === "GET") return { ok: true };

  if (a === "auth") {
    if (b === "signup" && method === "POST") return auth.signUp(request, env, await readJson(request));
    if (b === "signin" && method === "POST") return auth.signIn(request, env, await readJson(request));
    if (b === "signout" && method === "POST") return auth.signOut(request, env);
    if (b === "session" && method === "GET") {
      const s = await auth.authenticate(request, env);
      return { user: { userId: s.userId, email: s.email } };
    }
    throw new HttpError(404, "other", "Not found");
  }

  const { userId } = await auth.authenticate(request, env);

  if (a === "rows" && b && !c && method === "POST") {
    data.requireTable(b);
    return data.upsert(env, userId, b, await readJson(request));
  }
  if (a === "rows" && b && c && method === "GET") {
    return { row: await data.getRow(env, userId, b, c) };
  }
  if (a === "changes" && b && method === "GET") {
    return data.listChangedSince(env, userId, b, Number(url.searchParams.get("since") || 0));
  }
  if (a === "ids" && b && method === "GET") {
    return { rows: await data.listIdsAndTimestamps(env, userId, b) };
  }
  if (a === "active-shifts" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") || 0);
    return { rows: await data.listActiveShifts(env, userId, limit) };
  }
  if (a === "invoices" && b === "by-number" && c && method === "GET") {
    return { rows: await data.listInvoicesByNumber(env, userId, c) };
  }
  if (a === "settings" && method === "GET") {
    return { row: await data.getUserSettings(env, userId) };
  }
  if (a === "settings" && method === "PUT") {
    return data.upsertUserSettings(env, userId, await readJson(request));
  }
  if (a === "invoice-number" && method === "POST") {
    return { number: await data.nextInvoiceNumber(env, userId) };
  }
  throw new HttpError(404, "other", "Not found");
}

export async function handleFetch(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  try {
    return json(await route(request, env));
  } catch (err) {
    return errorResponse(err);
  }
}

// Daily Cron Trigger: contract item 9 plus auth housekeeping.
export async function handleScheduled(env, now = nowMs(env)) {
  const purged = await data.purgeDeleted(env, now);
  await env.DB.batch(auth.authCleanupStatements(env, now));
  return purged;
}

export default {
  fetch: (request, env) => handleFetch(request, env),
  scheduled: (event, env, ctx) => {
    ctx.waitUntil(handleScheduled(env, event.scheduledTime || Date.now()));
  },
};
