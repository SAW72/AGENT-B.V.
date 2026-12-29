/**
 * Cloudflare Worker entrypoint for the Thyreos testnet web app.
 * API routes use the shared relay. Other requests serve Static Assets.
 * Anchor sessions use a Durable Object so one TCP connection stays open
 * for CHALLENGE, AUTH, and SUBMIT while the browser signs in memory.
 * Registered-bot checks live on POST /api/agentbv/gate/verify.
 * Human testers keep using the public throwaway-wallet routes.
 */

import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import {
  attachThyreosSessionWebSocket,
  createThyreosRelayHandler,
  isThyreosSessionUpgrade,
  withSecurityHeaders,
} from "./shared/thyreos-client/relay.mjs";
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from "./shared/thyreos-client/version.mjs";
import {
  HUMAN_TESTER_POLICY,
  handleAgentBvGateVerify,
} from "./src/botGate.mjs";

const connectTcp = (address, options) => connect(address, options);

const handleApiRequest = createThyreosRelayHandler({
  connectTcp,
  fetchImpl: globalThis.fetch.bind(globalThis),
});

function sessionIdleTimeoutMs(env) {
  const n = Number(env?.SESSION_IDLE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

function withActorPolicy(response, policy) {
  const headers = new Headers(response.headers);
  headers.set("X-AgentBV-Actor-Policy", policy);
  headers.set("X-AgentBV-Human-Tester-Policy", HUMAN_TESTER_POLICY);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class ThyreosNodeSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.liveSockets = new Set();
  }

  async fetch(request) {
    if (!isThyreosSessionUpgrade(request)) {
      return new Response("Expected a Thyreos session WebSocket.", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Standard accept keeps this object in memory while the node TCP
    // connection is open. Hibernation would drop that TCP socket, so the
    // session refuses to hibernate until AUTH and SUBMIT finish.
    this.liveSockets.add(server);
    const idleTimeoutMs = sessionIdleTimeoutMs(this.env);
    attachThyreosSessionWebSocket(server, { connectTcp, idleTimeoutMs }).finally(() => {
      this.liveSockets.delete(server);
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
  }

  async webSocketError(ws) {
    this.liveSockets.delete(ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (isThyreosSessionUpgrade(request)) {
      if (!env.THYREOS_NODE_SESSION) {
        return withSecurityHeaders(
          new Response(JSON.stringify({ ok: false, error: "Session binding is missing." }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
          { isApi: true },
        );
      }
      const limited = await handleApiRequest.enforceRateLimit(request, env, "session");
      if (limited) return limited;
      const id = env.THYREOS_NODE_SESSION.newUniqueId();
      return env.THYREOS_NODE_SESSION.get(id).fetch(request);
    }
    if (pathname === "/api/agentbv/gate/verify") {
      const limited = await handleApiRequest.enforceRateLimit(request, env, "agentbv-gate");
      if (limited) return withActorPolicy(limited, "registered-bot-required");
      if (request.method.toUpperCase() !== "POST") {
        return withSecurityHeaders(
          withActorPolicy(
            new Response(JSON.stringify({ ok: false, error: "Method not allowed." }), {
              status: 405,
              headers: { "content-type": "application/json; charset=utf-8" },
            }),
            "registered-bot-required",
          ),
          { isApi: true },
        );
      }
      const gate = await handleAgentBvGateVerify(request, env, {
        fetchImpl: globalThis.fetch.bind(globalThis),
      });
      return withSecurityHeaders(gate, { isApi: true });
    }
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      const resp = await handleApiRequest(request, env);
      return withActorPolicy(resp, "human-tester-unauthenticated");
    }
    const resp = await env.ASSETS.fetch(request);
    return withActorPolicy(withSecurityHeaders(resp, { isApi: false }), "human-tester-unauthenticated");
  },
};
