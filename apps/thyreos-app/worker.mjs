/**
 * Cloudflare Worker entrypoint for the Thyreos testnet web app.
 * API routes use the shared relay. Other requests serve Static Assets.
 * Anchor sessions use a Durable Object so one TCP connection stays open
 * for CHALLENGE, AUTH, and SUBMIT while the browser signs in memory.
 */

import { connect } from "cloudflare:sockets";
import { renderNetworkPage, selectThyreosNetwork } from "./shared/thyreos-client/network.mjs";
import { DurableObject } from "cloudflare:workers";
import {
  acquireGlobalSessionSlot,
  attachThyreosSessionWebSocket,
  clientIp,
  createThyreosRelayHandler,
  hashClientKey,
  isAllowedSessionOrigin,
  isThyreosSessionUpgrade,
  releaseGlobalSessionSlot,
  resolveMaxConcurrentSessions,
  resolveMaxConcurrentSessionsPerIp,
  ThyreosSessionGate as SharedThyreosSessionGate,
  withSecurityHeaders,
} from "./shared/thyreos-client/relay.mjs";
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from "./shared/thyreos-client/version.mjs";
import { handleRewardsRequest } from "./src/rewardsRelay.mjs";

const connectTcp = (address, options) => connect(address, options);

const handleApiRequest = createThyreosRelayHandler({
  connectTcp,
  fetchImpl: globalThis.fetch.bind(globalThis),
});

function jsonApi(status, body) {
  return withSecurityHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    }),
    { isApi: true },
  );
}

function sessionIdleTimeoutMs(env) {
  const n = Number(env?.SESSION_IDLE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

export class ThyreosSessionGate extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.gate = new SharedThyreosSessionGate(ctx, env);
  }

  fetch(request) {
    return this.gate.fetch(request);
  }
}

export class ThyreosNodeSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.liveSockets = new Set();
    this.sessionId = "";
    this.released = false;
  }

  async releaseSlot() {
    if (this.released || !this.sessionId) return;
    this.released = true;
    try {
      await releaseGlobalSessionSlot(this.env, this.sessionId);
    } catch {
      // Slot release is best-effort after the session ends.
    }
  }

  async fetch(request) {
    if (!isThyreosSessionUpgrade(request)) {
      return jsonApi(426, { ok: false, error: "Expected a Thyreos session WebSocket." });
    }
    if (!isAllowedSessionOrigin(request)) {
      return jsonApi(403, { ok: false, error: "Origin is not allowed." });
    }
    try {
      selectThyreosNetwork(this.env?.THYREOS_NETWORK ?? null);
    } catch {
      return jsonApi(503, { ok: false, error: "Unknown Thyreos network. The app did not start.", code: "unknown_network" });
    }
    this.sessionId = String(request.headers.get("X-Thyreos-Session-Id") || "").trim();
    this.released = false;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Standard accept keeps this object in memory while the node TCP
    // connection is open. Hibernation would drop that TCP socket, so the
    // session refuses to hibernate until AUTH and SUBMIT finish.
    this.liveSockets.add(server);
    const idleTimeoutMs = sessionIdleTimeoutMs(this.env);
    attachThyreosSessionWebSocket(server, { connectTcp, idleTimeoutMs }).finally(() => {
      this.liveSockets.delete(server);
      this.releaseSlot();
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    // Hibernation-safe fail closed: a woken object no longer holds the
    // node TCP connection, so the client must open a new session.
    if (!this.liveSockets.has(ws)) {
      try {
        ws.send(
          JSON.stringify({
            type: "result",
            ok: false,
            error: "The Thyreos session expired. Retry the anchor.",
            code: "session_expired",
          }),
        );
        ws.close(1011, "expired");
      } catch {
        // Socket may already be closed.
      }
      await this.releaseSlot();
    }
    void message;
  }

  async webSocketClose(ws) {
    this.liveSockets.delete(ws);
    try {
      ws.close();
    } catch {
      // Already closed.
    }
    await this.releaseSlot();
  }

  async webSocketError(ws) {
    this.liveSockets.delete(ws);
    await this.releaseSlot();
  }
}

export default {
  async fetch(request, env) {
    try {
      selectThyreosNetwork(env?.THYREOS_NETWORK ?? null);
    } catch {
      return jsonApi(503, { ok: false, error: "Unknown Thyreos network. The app did not start.", code: "unknown_network" });
    }
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (isThyreosSessionUpgrade(request)) {
      if (!isAllowedSessionOrigin(request)) {
        return jsonApi(403, { ok: false, error: "Origin is not allowed." });
      }
      if (!env.THYREOS_NODE_SESSION) {
        return jsonApi(500, { ok: false, error: "Session binding is missing." });
      }
      const limited = await handleApiRequest.enforceRateLimit(request, env, "session");
      if (limited) return limited;
      const sessionId = crypto.randomUUID();
      let hashedClientKey;
      try {
        hashedClientKey = await hashClientKey(clientIp(request), env, request);
      } catch (err) {
        return jsonApi(503, {
          ok: false,
          error: err.message || "IP_HASH_SALT is not configured.",
        });
      }
      const acquired = await acquireGlobalSessionSlot(
        env,
        sessionId,
        resolveMaxConcurrentSessions(env),
        hashedClientKey,
        resolveMaxConcurrentSessionsPerIp(env),
      );
      if (!acquired.ok) {
        return jsonApi(acquired.status === 429 ? 429 : 503, {
          ok: false,
          error: acquired.error || "Too many active sessions.",
          ...(acquired.code ? { code: acquired.code } : {}),
        });
      }
      const id = env.THYREOS_NODE_SESSION.newUniqueId();
      const headers = new Headers(request.headers);
      headers.set("X-Thyreos-Session-Id", sessionId);
      try {
        const response = await env.THYREOS_NODE_SESSION.get(id).fetch(
          new Request(request, { headers }),
        );
        if (response.status !== 101) {
          await releaseGlobalSessionSlot(env, sessionId);
        }
        return response;
      } catch (err) {
        await releaseGlobalSessionSlot(env, sessionId);
        throw err;
      }
    }
    if (pathname === "/api/rewards" || pathname.startsWith("/api/rewards/")) {
      return handleRewardsRequest(request, env);
    }
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return handleApiRequest(request, env);
    }
    const resp = await env.ASSETS.fetch(request);
    if (
      request.method === "GET" &&
      resp.ok &&
      (resp.headers.get("content-type") || "").toLowerCase().includes("text/html")
    ) {
      const headers = new Headers(resp.headers);
      headers.delete("content-length");
      headers.delete("etag");
      const rendered = new Response(renderNetworkPage(await resp.text()), {
        status: resp.status,
        statusText: resp.statusText,
        headers,
      });
      return withSecurityHeaders(rendered, { isApi: false });
    }
    return withSecurityHeaders(resp, { isApi: false });
  },
};
