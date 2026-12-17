// Realtime (phase 2): one Durable Object per user, UserHub, holds that
// user's open WebSockets (one per signed-in device) and forwards every
// applied write to them. It replaces Supabase Realtime's postgres_changes.
//
// Flow:
//   client  -> GET /v1/realtime (WebSocket upgrade). Browsers can't set an
//              Authorization header on a WebSocket, so the session token is
//              sent as the second subprotocol: ["worklogpro.v1", <token>].
//              The token never goes in the URL (URLs end up in logs).
//   worker  -> checks the token like any other call, then passes the
//              upgrade to this user's hub (idFromName(userId)).
//   hub     -> accepts the socket with the Hibernation API, tagged with the
//              session's token hash, and answers with "worklogpro.v1".
//   writes  -> after an applied upsert, the worker POSTs the row to the hub,
//              which sends it to every socket of that user (the writer's
//              own included: its echo is a no-op on the client, same as
//              with Supabase).
//   sign-out-> the worker tells the hub to close that session's sockets.
//
// Messages, server -> client, JSON:
//   { type: "change", table, row }   a wire row, same shape as GET /v1/rows
//   { type: "changed", table, id }   the row was too big for one WebSocket
//                                    message (Workers cap: 1 MiB; a
//                                    signature image can be ~1.3 MB); the
//                                    client fetches it itself
//   { type: "revoked" }              this session signed out; the client
//                                    closes the socket (the hub closes it
//                                    too, but a server-side close can sit
//                                    in CLOSING on some clients)
//   "pong"                            reply to the client's "ping"
// Client -> server: only "ping" (answered by the runtime's auto-response,
// so pings don't wake a hibernating hub).
//
// Nothing is stored in the hub: a device that's offline or between
// sockets misses events, and its catch-up pull (sync.js runs one on every
// "live") covers them, exactly like with Supabase.

import { HttpError, upgradeResponse } from "./http.js";

export const REALTIME_PROTOCOL = "worklogpro.v1";
export const PING = "ping";
export const PONG = "pong";
// Leaves room under the 1 MiB WebSocket message cap.
const MAX_MESSAGE_CHARS = 900 * 1024;
// A runaway client can't pile up sockets in the hub.
const MAX_SOCKETS_PER_USER = 20;

function hubFor(env, userId) {
  return env.HUB.get(env.HUB.idFromName(userId));
}

// The session token from Sec-WebSocket-Protocol: "worklogpro.v1, <token>".
export function tokenFromProtocols(request) {
  const header = request.headers.get("Sec-WebSocket-Protocol") || "";
  const list = header.split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.includes(REALTIME_PROTOCOL)) return null;
  return list.find((p) => p !== REALTIME_PROTOCOL) || null;
}

// GET /v1/realtime, after authentication. Returns the hub's 101 response.
export async function connect(request, env, session) {
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    throw new HttpError(426, "other", "Expected a WebSocket upgrade");
  }
  if (!env.HUB) throw new HttpError(503, "other", "Realtime isn't set up on this server");
  return hubFor(env, session.userId).fetch("https://hub/connect", {
    headers: { Upgrade: "websocket", "X-Token-Hash": session.tokenHash },
  });
}

// Sends an applied write to the user's devices. Never throws: realtime is
// the fast path, the cursor pull is the safety net, so a failed broadcast
// must not fail the write.
export async function broadcast(env, userId, table, row) {
  if (!env.HUB || !row) return;
  try {
    await hubFor(env, userId).fetch("https://hub/broadcast", {
      method: "POST",
      body: JSON.stringify({ table, row }),
    });
  } catch (err) {
    console.error("WorkLog Pro worker: realtime broadcast failed", err);
  }
}

// Closes the sockets opened with this session (after sign-out).
export async function revoke(env, userId, tokenHash) {
  if (!env.HUB || !userId || !tokenHash) return;
  try {
    await hubFor(env, userId).fetch("https://hub/revoke", {
      method: "POST",
      body: JSON.stringify({ tokenHash }),
    });
  } catch (err) {
    console.error("WorkLog Pro worker: realtime revoke failed", err);
  }
}

function safeClose(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch (err) {
    try {
      ws.close(1000, "closed");
    } catch (e) {}
  }
}

// The Durable Object. A plain class (no "cloudflare:workers" import) so the
// tests can run it in Node with a stand-in ctx.
export class UserHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/connect") {
      const open = this.ctx.getWebSockets();
      if (open.length >= MAX_SOCKETS_PER_USER) {
        safeClose(open[0], 4000, "too many connections");
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const tag = request.headers.get("X-Token-Hash");
      this.ctx.acceptWebSocket(server, tag ? [tag] : []);
      return upgradeResponse(this.env, client, REALTIME_PROTOCOL);
    }
    if (url.pathname === "/broadcast" && request.method === "POST") {
      const { table, row } = await request.json();
      let msg = JSON.stringify({ type: "change", table, row });
      if (msg.length > MAX_MESSAGE_CHARS) {
        msg = JSON.stringify({ type: "changed", table, id: row.id || null });
      }
      let sent = 0;
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(msg);
          sent++;
        } catch (err) {}
      }
      return new Response(String(sent));
    }
    if (url.pathname === "/revoke" && request.method === "POST") {
      const { tokenHash } = await request.json();
      const list = tokenHash ? this.ctx.getWebSockets(tokenHash) : [];
      list.forEach((ws) => {
        try {
          ws.send(JSON.stringify({ type: "revoked" }));
        } catch (err) {}
        safeClose(ws, 4001, "signed out");
      });
      return new Response(String(list.length));
    }
    return new Response("Not found", { status: 404 });
  }

  // Only "ping" is expected, and the auto-response answers it before this
  // runs; anything else is ignored.
  webSocketMessage(ws, message) {
    if (message === PING) {
      try {
        ws.send(PONG);
      } catch (err) {}
    }
  }

  // Completes the closing handshake. 1005/1006 ("no code"/"abnormal")
  // can't be sent back, so those answer with a normal 1000.
  webSocketClose(ws, code, reason) {
    safeClose(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
  }

  webSocketError(ws) {
    safeClose(ws, 1011, "error");
  }
}
