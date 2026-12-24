// Phone notifications for a forgotten timer (Web Push). core/reminders.js
// warns while the app is open; this covers a phone whose app is closed.
// Every 5 minutes (Cron Trigger) sendDueReminders() looks for running shifts
// past the limits their device registered, and sends that device a push.
//
// No library and no secret to configure:
// - The VAPID key pair (it identifies this server to Apple/Google) is made
//   on first use and kept in D1 (push_keys). It can only send notifications
//   to this app's own subscribers.
// - Messages are encrypted per RFC 8291 (aes128gcm), so the push service
//   can't read them. They carry only { kind, sinceMs, key }: the phone writes
//   the text in its own time zone (platform-web/service-worker.js).
//
// A subscription belongs to the session that registered it: signing out or
// an expired session stops its notifications.

import { HttpError, iso, nowMs } from "./http.js";

// Same rules as core/reminders.js: hourly, three at most per break/shift.
const REPEAT_MS = 60 * 60 * 1000;
const MAX_REMINDERS = 3;
const CRON_JITTER_MS = 60 * 1000;
const TTL_SECONDS = 60 * 60;
const JWT_LIFETIME_MS = 12 * 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
// The contact push services ask for. A URL, because the repo is public.
const VAPID_SUBJECT = "https://worklogpro-app.mohammad-al-masri.workers.dev";

// The only hosts this Worker will POST to: an endpoint comes from the
// client, and must not be able to point it anywhere else.
const PUSH_HOSTS = [
  /\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

const enc = new TextEncoder();

export function b64url(bytes) {
  let s = "";
  new Uint8Array(bytes).forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(str) {
  const s = atob(String(str).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  parts.forEach((p) => {
    out.set(p, at);
    at += p.length;
  });
  return out;
}

// ---------------------------------------------------------------
// VAPID (RFC 8292)
// ---------------------------------------------------------------

async function getKeys(env) {
  const read = () => env.DB.prepare("SELECT public_key, private_jwk FROM push_keys WHERE id = 1").first();
  let row = await read();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    // Two first requests at once: one insert wins and both read that one.
    await env.DB.prepare(
      "INSERT INTO push_keys (id, public_key, private_jwk, created_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    )
      .bind(publicKey, JSON.stringify(jwk), iso(nowMs(env)))
      .run();
    row = await read();
  }
  return row;
}

async function vapidHeader(keys, endpoint, now) {
  const part = (o) => b64url(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor((now + JWT_LIFETIME_MS) / 1000),
    sub: VAPID_SUBJECT,
  })}`;
  const key = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(keys.private_jwk),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64url(signature)}, k=${keys.public_key}`;
}

// ---------------------------------------------------------------
// Message encryption (RFC 8291 + 8188)
// ---------------------------------------------------------------

async function hkdf(salt, secret, info, length) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

// `fixed` ({ salt, keyPair }) is for the RFC's test vector only.
export async function encryptPayload(text, p256dh, authSecret, fixed = null) {
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const phoneKey = fromB64url(p256dh);
  const salt = fixed ? fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const pair = fixed ? fixed.keyPair : await crypto.subtle.generateKey(ecdh, true, ["deriveBits"]);
  const ownKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: await crypto.subtle.importKey("raw", phoneKey, ecdh, false, []) },
      pair.privateKey,
      256,
    ),
  );
  const secret = await hkdf(fromB64url(authSecret), shared, concat(enc.encode("WebPush: info\0"), phoneKey, ownKey), 32);
  const contentKey = await hkdf(salt, secret, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, secret, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    aes,
    concat(enc.encode(text), new Uint8Array([2])), // 2 = last record
  );
  const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, recordSize, new Uint8Array([ownKey.length]), ownKey, new Uint8Array(body));
}

// -> "sent" | "gone" (the phone removed the app or its permission) | "failed"
async function send(env, keys, sub, message, now) {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: {
        Authorization: await vapidHeader(keys, sub.endpoint, now),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(TTL_SECONDS),
        Urgency: "high",
      },
      body: await encryptPayload(JSON.stringify(message), sub.p256dh, sub.auth),
    });
    if (res.ok) return "sent";
    if (res.status === 404 || res.status === 410) {
      await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(sub.endpoint).run();
      return "gone";
    }
    console.error(`WorkLog Pro: push refused (${res.status})`, (await res.text()).slice(0, 200));
  } catch (err) {
    console.error("WorkLog Pro: push failed", err);
  }
  return "failed";
}

// ---------------------------------------------------------------
// Routes
// ---------------------------------------------------------------

export async function publicKey(env) {
  return (await getKeys(env)).public_key;
}

function requireEndpoint(value) {
  let url = null;
  try {
    url = new URL(value);
  } catch (e) {}
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    String(value).length > 1000 ||
    !PUSH_HOSTS.some((host) => host.test(url.hostname))
  ) {
    throw new HttpError(400, "other", "Unknown notification service");
  }
  return url.href;
}

function requireKey(value, bytes, field) {
  let ok = false;
  try {
    ok = fromB64url(value).length === bytes;
  } catch (e) {}
  if (!ok) throw new HttpError(400, "other", `Invalid ${field}`);
  return value;
}

function limit(value, field) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, "other", `Invalid ${field}`);
  return n;
}

// Registers this device, or updates its limits and session. What was already
// sent for the running break/shift is kept, so reopening the app doesn't
// restart the count.
export async function subscribe(env, session, body) {
  const keys = body.keys || {};
  await env.DB.prepare(
    `INSERT INTO push_subscriptions
       (endpoint, user_id, token_hash, p256dh, auth, break_minutes, shift_hours, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = excluded.user_id, token_hash = excluded.token_hash,
       p256dh = excluded.p256dh, auth = excluded.auth,
       break_minutes = excluded.break_minutes, shift_hours = excluded.shift_hours`,
  )
    .bind(
      requireEndpoint(body.endpoint),
      session.userId,
      session.tokenHash,
      requireKey(keys.p256dh, 65, "p256dh"),
      requireKey(keys.auth, 16, "auth"),
      limit(body.breakMinutes, "breakMinutes"),
      limit(body.shiftHours, "shiftHours"),
      iso(nowMs(env)),
    )
    .run();
  return { ok: true };
}

export async function unsubscribe(env, userId, body) {
  await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
    .bind(String(body.endpoint || ""), userId)
    .run();
  return { ok: true };
}

// "The timer is right", on any of the user's devices: no more
// notifications about that one break or shift.
export async function mute(env, userId, body) {
  if (!/^(break|shift):\d{1,16}$/.test(body.key)) throw new HttpError(400, "other", "Invalid key");
  await env.DB.prepare("UPDATE push_subscriptions SET muted_key = ? WHERE user_id = ?").bind(body.key, userId).run();
  return { ok: true };
}

export async function sendTest(env, userId, body) {
  const sub = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
    .bind(String(body.endpoint || ""), userId)
    .first();
  if (!sub) throw new HttpError(404, "not-found", "This device isn't registered for notifications");
  const result = await send(env, await getKeys(env), sub, { kind: "test" }, nowMs(env));
  if (result !== "sent") throw new HttpError(502, "other", "The notification service refused the message");
  return { ok: true };
}

// ---------------------------------------------------------------
// Cron
// ---------------------------------------------------------------

// The reminder due for one running shift, or null. Mirrors
// getTimerReminder() in core/reminders.js, `key` format included.
export function dueReminder(row, now) {
  if (row.break_start) {
    const since = Date.parse(row.break_start);
    if (!row.break_minutes || now - since < row.break_minutes * 60_000) return null;
    return { kind: "break", sinceMs: since, key: `break:${since}` };
  }
  const start = Date.parse(row.clock_in);
  if (!row.shift_hours || !(now - start - row.total_break_ms >= row.shift_hours * 3_600_000)) return null;
  return { kind: "shift", sinceMs: start, key: `shift:${start}` };
}

export async function sendDueReminders(env, now = nowMs(env)) {
  const { results } = await env.DB.prepare(
    `SELECT p.*, s.clock_in, s.break_start, s.total_break_ms
       FROM push_subscriptions p
       JOIN sessions t ON t.token_hash = p.token_hash AND t.expires_at > ?
       JOIN shifts s ON s.user_id = p.user_id AND s.status = 'active' AND s.deleted_at IS NULL`,
  )
    .bind(iso(now))
    .all();

  let keys = null;
  let sent = 0;
  for (const row of results) {
    const due = dueReminder(row, now);
    if (!due || due.key === row.muted_key) continue;
    const count = row.reminder_key === due.key ? row.reminder_count : 0;
    if (count >= MAX_REMINDERS) continue;
    if (count && now - Date.parse(row.reminder_at) < REPEAT_MS - CRON_JITTER_MS) continue;
    keys = keys || (await getKeys(env));
    if ((await send(env, keys, row, due, now)) !== "sent") continue; // retried on the next run
    sent++;
    await env.DB.prepare(
      "UPDATE push_subscriptions SET reminder_key = ?, reminder_count = ?, reminder_at = ? WHERE endpoint = ?",
    )
      .bind(due.key, count + 1, iso(now), row.endpoint)
      .run();
  }
  return sent;
}

// Daily: subscriptions whose session has ended.
export async function cleanup(env) {
  await env.DB.prepare(
    "DELETE FROM push_subscriptions WHERE token_hash NOT IN (SELECT token_hash FROM sessions)",
  ).run();
}
