// Small HTTP helpers shared by the Worker's modules. No dependencies.

// Every response is JSON with these headers. Auth is a bearer token in the
// Authorization header (never a cookie), so a wildcard origin can't be used
// for cross-site request forgery: a page on another origin has no token to
// send. The Electron shell runs from file:// (origin "null") and the PWA
// from its own host, so a fixed allowlist would need updating per host.
export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

export class HttpError extends Error {
  // kind: one of BackendError's kinds (core/backend-cloudflare.js), so the
  // client can map it without parsing messages.
  constructor(status, kind, message) {
    super(message || kind);
    this.status = status;
    this.kind = kind;
  }
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

export function errorResponse(err) {
  if (err instanceof HttpError) {
    return json({ error: { kind: err.kind, message: err.message } }, err.status);
  }
  console.error("WorkLog Pro worker: unexpected error", err);
  return json({ error: { kind: "other", message: "Server error" } }, 500);
}

// Signature images are capped at ~1MB in the app (base64 ~1.4MB), and D1's
// row limit is 2MB. Anything larger isn't from the app.
export const MAX_BODY_BYTES = 1_900_000;

export async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) {
    throw new HttpError(413, "other", "Request too large");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new HttpError(413, "other", "Request too large");
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch (e) {
    throw new HttpError(400, "other", "Body must be a JSON object");
  }
}

// The Worker's clock. Tests pass env.NOW to share their fake clock.
export function nowMs(env) {
  return typeof env.NOW === "function" ? env.NOW() : Date.now();
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

// Any timestamp the client sends -> canonical toISOString() form, so
// text comparison in SQL is time comparison. null/undefined -> null.
export function toIsoOrNull(value, field) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, "other", `Invalid timestamp for ${field}`);
  }
  return new Date(ms).toISOString();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireUuid(value, field) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new HttpError(400, "other", `${field} must be a uuid`);
  }
  return value.toLowerCase();
}

export function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

// The 101 response that hands a WebSocket to the client. Node (the tests)
// can't build a Response with status 101, so tests pass env.TEST_UPGRADE
// to receive the socket directly; the Workers runtime never sets it.
export function upgradeResponse(env, webSocket, protocol) {
  if (env && typeof env.TEST_UPGRADE === "function") {
    return env.TEST_UPGRADE(webSocket, protocol);
  }
  return new Response(null, {
    status: 101,
    webSocket,
    headers: { "Sec-WebSocket-Protocol": protocol },
  });
}
