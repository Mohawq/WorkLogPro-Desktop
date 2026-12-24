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
//   PUT  /v1/receipts/:id         raw file bytes -> { ok, size } (receipts.js)
//   GET  /v1/receipts/:id         -> the raw file, or 404 kind "not-found"
//   GET  /v1/push/key           -> { key }  (phone notifications, push.js)
//   POST /v1/push/subscribe|unsubscribe|mute|test -> { ok }
//   GET  /v1/health               -> { ok }   (no auth; for deploy checks)
//   GET  /v1/realtime             WebSocket upgrade, token as subprotocol
//                                 (see realtime.js)
//   HUB              Durable Object namespace (UserHub, realtime.js)
//   RECEIPTS         R2 bucket for expense receipt files (receipts.js)

import { CORS_HEADERS, HttpError, errorResponse, json, nowMs, readJson } from "./http.js";
import * as auth from "./auth.js";
import * as data from "./data.js";
import * as push from "./push.js";
import * as realtime from "./realtime.js";
import * as receipts from "./receipts.js";

export { UserHub } from "./realtime.js";

// Runs a broadcast after the response when the runtime allows it (ctx from
// the Workers runtime), else inline (tests), so a test's next step sees it.
async function afterWrite(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(promise);
  else await promise;
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["v1", ...]
  const method = request.method;
  if (parts[0] !== "v1") throw new HttpError(404, "other", "Not found");
  const [, a, b, c] = parts;

  if (a === "health" && method === "GET") return { ok: true };

  if (a === "auth") {
    if (b === "signup" && method === "POST") return auth.signUp(request, env, await readJson(request));
    if (b === "signin" && method === "POST") return auth.signIn(request, env, await readJson(request));
    if (b === "signout" && method === "POST") {
      const ended = await auth.signOut(request, env);
      if (ended) await afterWrite(ctx, realtime.revoke(env, ended.userId, ended.tokenHash));
      return { ok: true };
    }
    if (b === "session" && method === "GET") {
      const s = await auth.authenticate(request, env);
      return { user: { userId: s.userId, email: s.email } };
    }
    throw new HttpError(404, "other", "Not found");
  }

  const session = await auth.authenticate(request, env);
  const { userId } = session;

  if (a === "rows" && b && !c && method === "POST") {
    data.requireTable(b);
    const result = await data.upsert(env, userId, b, await readJson(request));
    if (result.applied) await afterWrite(ctx, realtime.broadcast(env, userId, b, result.row));
    return result;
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
    const result = await data.upsertUserSettings(env, userId, await readJson(request));
    if (result.applied) {
      await afterWrite(ctx, realtime.broadcast(env, userId, "user_settings", result.row));
    }
    return result;
  }
  if (a === "receipts" && b && !c && method === "PUT") {
    return receipts.putReceipt(request, env, userId, b);
  }
  if (a === "receipts" && b && !c && method === "GET") {
    return receipts.getReceipt(env, userId, b); // a raw Response
  }
  if (a === "invoice-number" && method === "POST") {
    return { number: await data.nextInvoiceNumber(env, userId) };
  }
  if (a === "push" && b === "key" && method === "GET") {
    return { key: await push.publicKey(env) };
  }
  if (a === "push" && method === "POST") {
    if (b === "subscribe") return push.subscribe(env, session, await readJson(request));
    if (b === "unsubscribe") return push.unsubscribe(env, userId, await readJson(request));
    if (b === "mute") return push.mute(env, userId, await readJson(request));
    if (b === "test") return push.sendTest(env, userId, await readJson(request));
  }
  throw new HttpError(404, "other", "Not found");
}

export async function handleFetch(request, env, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  try {
    const url = new URL(request.url);
    if (url.pathname === "/v1/realtime" && request.method === "GET") {
      const session = await auth.authenticateToken(env, realtime.tokenFromProtocols(request));
      return await realtime.connect(request, env, session);
    }
    const result = await route(request, env, ctx);
    return result instanceof Response ? result : json(result);
  } catch (err) {
    return errorResponse(err);
  }
}

// Daily Cron Trigger: contract item 9 plus auth housekeeping.
export async function handleScheduled(env, now = nowMs(env)) {
  const purged = await data.purgeDeleted(env, now);
  await env.DB.batch(auth.authCleanupStatements(env, now));
  await push.cleanup(env);
  return purged;
}

// Must match the daily entry in wrangler.toml; the other one is the timer check.
const DAILY_CRON = "15 3 * * *";

export default {
  fetch: (request, env, ctx) => handleFetch(request, env, ctx),
  scheduled: (event, env, ctx) => {
    const now = event.scheduledTime || Date.now();
    ctx.waitUntil(event.cron === DAILY_CRON ? handleScheduled(env, now) : push.sendDueReminders(env, now));
  },
};
