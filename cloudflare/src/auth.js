// Self-built password auth for the WorkLog Pro Worker. The highest-risk
// part of the Cloudflare move, so it's deliberately small:
//
// - Passwords: PBKDF2-SHA256 via WebCrypto, 100,000 iterations (the most
//   Cloudflare's runtime accepts), 16-byte random salt, 32-byte hash.
//   Stored as "pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>", so the
//   cost can be raised later without breaking old hashes. Compared in
//   constant time. Unknown emails still run one hash, so a sign-in for a
//   missing account takes as long as a wrong password.
// - Sessions: a random 256-bit token, given to the client once. Only its
//   SHA-256 is stored, so a leaked database can't be replayed as a login.
//   60-day sliding expiry (extended at most once a day while used), so an
//   app opened at least every two months stays signed in, like Supabase's
//   refresh token. Sign-out deletes the row.
// - Sign-up: only emails in env.SIGNUP_ALLOWLIST (comma-separated). There
//   is no email sending on Cloudflare, so the allowlist stands in for
//   confirmation. Empty or unset = sign-ups closed.
// - Rate limits: failed sign-ins per email and per IP, fixed 15-minute
//   windows, stored in D1 (auth_attempts).
//
// Error messages match what core/auth.js's friendlyAuthError() already
// recognizes ("Invalid login credentials", "already exists").

import { HttpError, iso, nowMs } from "./http.js";

export const DEFAULT_PBKDF2_ITERATIONS = 100_000;
const SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const SESSION_EXTEND_EVERY_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_EMAIL = 10;
const MAX_FAILS_PER_IP = 50;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const enc = new TextEncoder();

function b64(bytes) {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s);
}

function fromB64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function b64url(bytes) {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function iterationsFor(env) {
  const n = Number(env.PBKDF2_ITERATIONS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_PBKDF2_ITERATIONS;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashPassword(password, iterations = DEFAULT_PBKDF2_ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2-sha256$${iterations}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password, stored) {
  const parts = typeof stored === "string" ? stored.split("$") : [];
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  const expected = fromB64(parts[3]);
  const actual = await pbkdf2(password, fromB64(parts[2]), iterations);
  return constantTimeEqual(actual, expected);
}

// Fixed salt, only used to burn the same time for unknown emails.
const DUMMY_SALT = enc.encode("worklogpro-dummy");

async function sha256Hex(text) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

function normalizeEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new HttpError(400, "auth", "Please enter a valid email address.");
  }
  return email;
}

function checkPassword(value) {
  if (typeof value !== "string" || value.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, "auth", `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (value.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, "auth", "Password is too long.");
  }
  return value;
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

function allowlist(env) {
  return String(env.SIGNUP_ALLOWLIST || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

// ---------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------

async function failCount(env, key, now) {
  const row = await env.DB.prepare(
    "SELECT count, window_start FROM auth_attempts WHERE key = ?",
  )
    .bind(key)
    .first();
  if (!row || Date.parse(row.window_start) <= now - RATE_WINDOW_MS) return 0;
  return row.count;
}

function recordFailStmt(env, key, now) {
  const cutoff = iso(now - RATE_WINDOW_MS);
  return env.DB.prepare(
    `INSERT INTO auth_attempts (key, count, window_start) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN auth_attempts.window_start <= ?3 THEN 1 ELSE auth_attempts.count + 1 END,
       window_start = CASE WHEN auth_attempts.window_start <= ?3 THEN ?2 ELSE auth_attempts.window_start END`,
  ).bind(key, iso(now), cutoff);
}

async function enforceRateLimit(env, email, ip, now) {
  const [byEmail, byIp] = await Promise.all([
    failCount(env, `email:${email}`, now),
    failCount(env, `ip:${ip}`, now),
  ]);
  if (byEmail >= MAX_FAILS_PER_EMAIL || byIp >= MAX_FAILS_PER_IP) {
    throw new HttpError(429, "auth", "Too many sign-in attempts. Please wait 15 minutes and try again.");
  }
}

async function recordFailure(env, email, ip, now) {
  await env.DB.batch([
    recordFailStmt(env, `email:${email}`, now),
    recordFailStmt(env, `ip:${ip}`, now),
  ]);
}

// ---------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------

async function createSession(env, userId, now) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = iso(now + SESSION_TTL_MS);
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(await sha256Hex(token), userId, iso(now), iso(now), expiresAt)
    .run();
  return { token, expiresAt };
}

function bearerToken(request) {
  const header = request.headers.get("Authorization") || "";
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(header);
  return match ? match[1] : null;
}

// -> { userId, email, tokenHash } or throws 401.
export async function authenticate(request, env) {
  return authenticateToken(env, bearerToken(request));
}

// Same check for a token that didn't come in the Authorization header
// (the realtime WebSocket sends it as a subprotocol).
export async function authenticateToken(env, token) {
  if (!token || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw new HttpError(401, "auth", "Not signed in");
  const now = nowMs(env);
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.user_id, s.last_seen, s.expires_at, u.email
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first();
  if (!row || Date.parse(row.expires_at) <= now) {
    throw new HttpError(401, "auth", "Your session has expired. Please sign in again.");
  }
  if (Date.parse(row.last_seen) <= now - SESSION_EXTEND_EVERY_MS) {
    await env.DB.prepare(
      "UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?",
    )
      .bind(iso(now), iso(now + SESSION_TTL_MS), tokenHash)
      .run();
  }
  return { userId: row.user_id, email: row.email, tokenHash };
}

function sessionResponse(user, session) {
  return {
    user: { userId: user.id, email: user.email },
    session: { token: session.token, expiresAt: session.expiresAt },
  };
}

// ---------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------

// POST /v1/auth/signup { email, password }
export async function signUp(request, env, body) {
  const email = normalizeEmail(body.email);
  const password = checkPassword(body.password);
  const now = nowMs(env);
  const ip = clientIp(request);
  await enforceRateLimit(env, email, ip, now);

  if (!allowlist(env).includes(email)) {
    await recordFailure(env, email, ip, now);
    throw new HttpError(403, "auth", "Sign-up isn't open for this email.");
  }
  const existing = await env.DB.prepare("SELECT id, password_hash FROM users WHERE email = ?")
    .bind(email)
    .first();
  if (existing && existing.password_hash) {
    throw new HttpError(409, "auth", "An account with this email already exists.");
  }

  const passwordHash = await hashPassword(password, iterationsFor(env));
  let user;
  if (existing) {
    // A user row created by the one-time data copy from Supabase (same id,
    // no password yet). Claimed by the first sign-up for that email, which
    // only the allowlisted owner can do. The WHERE stops a race.
    const res = await env.DB.prepare(
      "UPDATE users SET password_hash = ? WHERE id = ? AND password_hash IS NULL",
    )
      .bind(passwordHash, existing.id)
      .run();
    if (!res.meta || res.meta.changes !== 1) {
      throw new HttpError(409, "auth", "An account with this email already exists.");
    }
    user = { id: existing.id, email };
  } else {
    user = { id: crypto.randomUUID(), email };
    try {
      await env.DB.prepare(
        "INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
      )
        .bind(user.id, email, passwordHash, iso(now))
        .run();
    } catch (e) {
      if (/UNIQUE constraint failed/i.test(String(e && e.message))) {
        throw new HttpError(409, "auth", "An account with this email already exists.");
      }
      throw e;
    }
  }
  return sessionResponse(user, await createSession(env, user.id, now));
}

// POST /v1/auth/signin { email, password }
export async function signIn(request, env, body) {
  const now = nowMs(env);
  const ip = clientIp(request);
  let email;
  try {
    email = normalizeEmail(body.email);
  } catch (e) {
    throw new HttpError(401, "auth", "Invalid login credentials");
  }
  const password = typeof body.password === "string" ? body.password : "";
  await enforceRateLimit(env, email, ip, now);

  const user = await env.DB.prepare("SELECT id, email, password_hash FROM users WHERE email = ?")
    .bind(email)
    .first();
  let ok = false;
  if (user && user.password_hash && password.length <= MAX_PASSWORD_LENGTH) {
    ok = await verifyPassword(password, user.password_hash);
  } else {
    await pbkdf2(password.slice(0, MAX_PASSWORD_LENGTH), DUMMY_SALT, iterationsFor(env));
  }
  if (!ok) {
    await recordFailure(env, email, ip, now);
    throw new HttpError(401, "auth", "Invalid login credentials");
  }
  await env.DB.prepare("DELETE FROM auth_attempts WHERE key = ?").bind(`email:${email}`).run();
  return sessionResponse(user, await createSession(env, user.id, now));
}

// POST /v1/auth/signout (bearer) — always succeeds; an unknown or expired
// token is already signed out.
// -> { userId, tokenHash } of the ended session (so the worker can close
// its realtime sockets), or null if there was none.
export async function signOut(request, env) {
  const token = bearerToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ? RETURNING user_id")
    .bind(tokenHash)
    .first();
  return row ? { userId: row.user_id, tokenHash } : null;
}

// Cron: drop expired sessions and stale rate-limit windows.
export function authCleanupStatements(env, now) {
  return [
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(iso(now)),
    env.DB.prepare("DELETE FROM auth_attempts WHERE window_start <= ?").bind(
      iso(now - RATE_WINDOW_MS),
    ),
  ];
}
