/**
 * Standalone Agent BV gated Thyreos relay Worker.
 * Wraps unmodified shared/thyreos-client 1.3.0.
 * Registered bots authenticate on /api/agentbv/bot/session before any node TCP.
 * Human testers use /api/thyreos/session. Split-connection submit routes are
 * disabled while ENFORCE_BOT_GATE is true.
 */

import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import {
  attachThyreosSessionWebSocket,
  createThyreosRelayHandler,
  isThyreosSessionUpgrade,
  runThyreosAnchorSession,
  withSecurityHeaders,
} from "./shared/thyreos-client/relay.mjs";
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from "./shared/thyreos-client/version.mjs";
import {
  bytesToHex,
  deriveThyreosAddress,
  hexToBytes,
} from "./shared/thyreos-client/wallet.mjs";
import {
  handleAgentBvGateVerify,
  isRegisteredBotSessionResult,
  resolveGateStore,
  verifyRegisteredBot,
} from "./src/botGate.mjs";
import { createDurableObjectReplayHelper } from "./src/replayStore.mjs";
import { knownBotAddressInStore } from "./src/stampStore.mjs";

export const BOT_SESSION_PATH = "/api/agentbv/bot/session";
export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const SPLIT_ANCHOR_DISABLED_ERROR =
  "Split-connection submit endpoints are disabled while the Agent BV gate is enforced.";

function sessionIdleTimeoutMs(env) {
  const n = Number(env?.SESSION_IDLE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

function flagTrue(value, defaultWhenUnset) {
  if (value == null || value === "") return defaultWhenUnset;
  return String(value).trim().toLowerCase() === "true";
}

export function enforceBotGate(env = {}) {
  if (env.ENFORCE_BOT_GATE == null || env.ENFORCE_BOT_GATE === "") return true;
  return String(env.ENFORCE_BOT_GATE).trim().toLowerCase() !== "false";
}

export function requireHumanCheck(env = {}) {
  return flagTrue(env.REQUIRE_HUMAN_CHECK, false);
}

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function jsonApi(status, body) {
  return withSecurityHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    }),
    { isApi: true },
  );
}

function decodeUtf8Bytes(bytes) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function decodeSocketMessage(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return decodeUtf8Bytes(data);
  if (ArrayBuffer.isView(data)) return decodeUtf8Bytes(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return decodeUtf8Bytes(await data.arrayBuffer());
  }
  throw Object.assign(new Error("Session message encoding is not supported."), { code: "bad_request" });
}

function canonicalizeSubmitObject(parsed) {
  const canonical = { ...parsed };
  if (Object.prototype.hasOwnProperty.call(canonical, "publicKey")) {
    canonical.publicKey = normalizeHex(canonical.publicKey);
  }
  return canonical;
}

function isBotSessionUpgrade(request) {
  const url = new URL(request.url);
  return (
    url.pathname === BOT_SESSION_PATH &&
    String(request.headers.get("Upgrade") || "").toLowerCase() === "websocket"
  );
}

function isSplitSubmitPath(pathname, method) {
  if (method === "GET" && pathname === "/api/thyreos/challenge") return true;
  if (method === "POST" && pathname === "/api/thyreos/anchor") return true;
  if (pathname === "/api/thyreos/transfer") return true;
  return false;
}

function parseDenylist(env) {
  if (!env?.AGENTBV_DENYLIST_JSON) return [];
  const parsed = JSON.parse(env.AGENTBV_DENYLIST_JSON);
  if (!Array.isArray(parsed)) {
    throw Object.assign(new Error("Denylist JSON is invalid."), { code: "gate_unconfigured" });
  }
  return parsed;
}

function stampStoreConfigured(env = {}) {
  return Boolean(
    env.AGENTBV_STAMP_STORE ||
      (env.AGENTBV_STAMP_STORE_JSON != null && env.AGENTBV_STAMP_STORE_JSON !== ""),
  );
}

export function enforceHumanBotKeyCheck(env = {}) {
  return enforceBotGate(env) || stampStoreConfigured(env);
}

function isHex(value, length) {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
}

function claimsSubmitFrame(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.type && parsed.type !== "submit") return false;
  return true;
}

export async function inspectHumanSessionSubmit(data, env = {}) {
  let parsed = data;
  if (typeof data === "string" || data instanceof ArrayBuffer || ArrayBuffer.isView(data) || (typeof Blob !== "undefined" && data instanceof Blob)) {
    try {
      parsed = JSON.parse(await decodeSocketMessage(data));
    } catch {
      return {
        forward: false,
        code: "bad_request",
        error: "Session submit must be JSON.",
      };
    }
  }
  if (!claimsSubmitFrame(parsed)) {
    return { forward: true, parsed, canonical: parsed && typeof parsed === "object" ? JSON.stringify(parsed) : null };
  }
  const publicKey = normalizeHex(parsed.publicKey);
  if (!isHex(publicKey, 5184)) {
    return {
      forward: false,
      code: "bad_request",
      error: "Submit publicKey could not be determined.",
    };
  }
  const canonicalObject = canonicalizeSubmitObject(parsed);
  const canonical = JSON.stringify(canonicalObject);
  if (!enforceHumanBotKeyCheck(env)) return { forward: true, parsed: canonicalObject, canonical, publicKey };
  try {
    const store = await resolveGateStore(env);
    if (!store) {
      return {
        forward: false,
        code: "stamp_store_unconfigured",
        error: "Stamp store is missing.",
      };
    }
    const botAddressHex = bytesToHex(deriveThyreosAddress(hexToBytes(publicKey)));
    const known = await knownBotAddressInStore(store, botAddressHex);
    if (known) {
      return {
        forward: false,
        code: "known_bot_key",
        error: "Known bot keys cannot use the human session route.",
      };
    }
    return { forward: true, parsed: canonicalObject, canonical, publicKey };
  } catch (err) {
    return {
      forward: false,
      code: err.code === "stamp_store_unconfigured" ? err.code : "bot_key_lookup_failed",
      error: "Bot key lookup failed.",
    };
  }
}

function wrapHumanSessionSocket(server, env) {
  const listeners = { message: [], close: [], error: [] };
  let refused = false;
  let closed = false;
  let chain = Promise.resolve();

  function notify(type, event) {
    for (const fn of listeners[type] || []) fn(event);
  }

  function enqueue(task) {
    chain = chain.then(task, task);
    return chain;
  }

  return {
    accept() {
      server.accept();
      server.addEventListener("message", (event) => {
        enqueue(async () => {
          if (refused || closed) return;
          const decision = await inspectHumanSessionSubmit(event.data, env);
          if (refused || closed) return;
          if (decision.forward) {
            notify("message", { data: decision.canonical ?? event.data });
            return;
          }
          refused = true;
          try {
            server.send(
              JSON.stringify({
                type: "result",
                ok: false,
                code: decision.code,
                error: decision.error,
              }),
            );
            server.close(1011, "refused");
          } catch {
            // Socket may already be closed.
          }
          closed = true;
          notify("close", {});
        });
      });
      server.addEventListener("close", () => {
        closed = true;
        notify("close", {});
      });
      server.addEventListener("error", () => {
        closed = true;
        notify("error", {});
      });
    },
    send(data) {
      if (refused || closed) return;
      server.send(data);
    },
    close(code, reason) {
      if (closed) return;
      closed = true;
      try {
        server.close(code, reason);
      } catch {
        // Already closed.
      }
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
  };
}

async function resolveReplayStore(env = {}) {
  if (env.AGENTBV_REPLAY_GUARD) {
    // Replay protection needs one shared Durable Object. A namespace without
    // idFromName cannot provide it, so fail closed instead of newUniqueId().
    if (typeof env.AGENTBV_REPLAY_GUARD.idFromName !== "function") return null;
    const id = env.AGENTBV_REPLAY_GUARD.idFromName("global");
    return createDurableObjectReplayHelper(env.AGENTBV_REPLAY_GUARD.get(id));
  }
  return null;
}

function turnstileToken(request) {
  const header = request.headers.get("X-Turnstile-Token");
  if (header && header.trim()) return header.trim();
  const url = new URL(request.url);
  const query = url.searchParams.get("turnstileToken");
  return query && query.trim() ? query.trim() : "";
}

export async function verifyTurnstileToken(request, env = {}, fetchImpl = globalThis.fetch) {
  const token = turnstileToken(request);
  if (!token) {
    return { ok: false, status: 403, code: "human_check_required", error: "A Turnstile token is required." };
  }
  const secret = String(env.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) {
    return {
      ok: false,
      status: 403,
      code: "human_check_unconfigured",
      error: "Turnstile verification is not configured.",
    };
  }
  try {
    const body = new URLSearchParams();
    body.set("secret", secret);
    body.set("response", token);
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) body.set("remoteip", ip);
    const response = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : {};
    if (parsed.success === true) return { ok: true };
    return { ok: false, status: 403, code: "human_check_failed", error: "Turnstile verification failed." };
  } catch {
    return { ok: false, status: 403, code: "human_check_failed", error: "Turnstile verification failed." };
  }
}

function attachInbox(ws) {
  const inbox = [];
  let waiter = null;
  let closed = false;

  function deliver(value) {
    if (waiter) {
      const current = waiter;
      waiter = null;
      current.resolve(value);
      return;
    }
    inbox.push(value);
  }

  ws.addEventListener("message", (event) => {
    deliver({ ok: true, data: event.data });
  });
  ws.addEventListener("close", () => {
    closed = true;
    deliver({ ok: false, error: "Session closed." });
  });
  ws.addEventListener("error", () => {
    closed = true;
    deliver({ ok: false, error: "Session failed." });
  });

  async function nextMessage() {
    const item = inbox.length
      ? inbox.shift()
      : await new Promise((resolve) => {
          waiter = { resolve };
        });
    if (!item.ok) throw new Error(item.error || "Session closed.");
    return item.data;
  }

  async function waitForSubmit() {
    for (;;) {
      const data = await nextMessage();
      let parsed;
      try {
        parsed = JSON.parse(await decodeSocketMessage(data));
      } catch {
        throw new Error("Session submit must be JSON.");
      }
      if (parsed && parsed.type && parsed.type !== "submit") continue;
      return parsed;
    }
  }

  return { nextMessage, waitForSubmit, isClosed: () => closed };
}

function sendResultAndClose(ws, payload, closeCode = 1011) {
  try {
    ws.send(JSON.stringify({ type: "result", ...payload }));
    ws.close(closeCode, payload.ok ? "done" : "refused");
  } catch {
    // Socket may already be closed.
  }
}

export class AgentBvReplayGuard extends DurableObject {
  async fetch(request) {
    const method = String(request?.method || "GET").toUpperCase();
    if (method !== "POST") {
      return jsonApi(405, { ok: false, error: "Method not allowed." });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonApi(400, { ok: false, code: "bad_request", error: "Replay consume body must be JSON." });
    }
    const address = normalizeHex(body.botAddressHex);
    const nonce = normalizeHex(body.proofNonce);
    const key = `replay:${address}:${nonce}`;
    const now = Date.now();
    const existing = await this.ctx.storage.get(key);
    if (existing && Number(existing) > now) {
      return jsonApi(409, {
        ok: false,
        code: "proof_replayed",
        error: "This bot proof nonce was already used.",
      });
    }
    const skew = Number(body.proofSkewSeconds) > 0 ? Number(body.proofSkewSeconds) : 300;
    const ttlSeconds = Math.max(Number(body.ttlSeconds) || 0, 2 * skew, 600);
    await this.ctx.storage.put(key, now + ttlSeconds * 1000);
    return jsonApi(200, { ok: true });
  }
}

export class ThyreosNodeSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.liveSockets = new Set();
    this.connectTcp = (address, options) => connect(address, options);
  }

  async fetch(request) {
    if (!isThyreosSessionUpgrade(request)) {
      return new Response("Expected a Thyreos session WebSocket.", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.liveSockets.add(server);
    const idleTimeoutMs = sessionIdleTimeoutMs(this.env);
    const connectTcp = this.env?.__TEST_CONNECT_TCP || this.connectTcp;
    const guarded = wrapHumanSessionSocket(server, this.env || {});
    attachThyreosSessionWebSocket(guarded, { connectTcp, idleTimeoutMs }).finally(() => {
      this.liveSockets.delete(server);
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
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

export class AgentBvGatedSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.liveSockets = new Set();
    this.connectTcp = (address, options) => connect(address, options);
  }

  async fetch(request) {
    if (!isBotSessionUpgrade(request)) {
      return new Response("Expected an Agent BV bot session WebSocket.", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.liveSockets.add(server);
    server.accept();
    this.runGatedSession(server).finally(() => {
      this.liveSockets.delete(server);
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async runGatedSession(ws) {
    const inbox = attachInbox(ws);
    const idleTimeoutMs = sessionIdleTimeoutMs(this.env);
    try {
      const firstRaw = await Promise.race([
        inbox.nextMessage(),
        new Promise((_, reject) => {
          setTimeout(() => reject(Object.assign(new Error("Timed out waiting for bot_auth."), { code: "bad_bot_proof" })), idleTimeoutMs);
        }),
      ]);
      let first;
      try {
        first = JSON.parse(await decodeSocketMessage(firstRaw));
      } catch {
        sendResultAndClose(ws, { ok: false, code: "bad_bot_proof", error: "First frame must be JSON bot_auth." });
        return;
      }
      if (!first || first.type !== "bot_auth") {
        sendResultAndClose(ws, { ok: false, code: "bad_bot_proof", error: "First frame must be bot_auth." });
        return;
      }

      const trusted = String(this.env?.TRUSTED_ATTESTOR_VK_HEX || "").trim();
      const store = await resolveGateStore(this.env || {});
      if (!trusted || !store) {
        sendResultAndClose(ws, {
          ok: false,
          code: "gate_unconfigured",
          error: "Registered-bot gate is not configured.",
        });
        return;
      }
      let denylist = [];
      try {
        denylist = parseDenylist(this.env || {});
      } catch {
        sendResultAndClose(ws, {
          ok: false,
          code: "gate_unconfigured",
          error: "Denylist JSON is invalid.",
        });
        return;
      }
      if (!this.env?.AGENTBV_REPLAY_GUARD) {
        sendResultAndClose(ws, {
          ok: false,
          code: "gate_unconfigured",
          error: "Registered-bot replay guard is not configured.",
        });
        return;
      }
      const replayStore = await resolveReplayStore(this.env || {});
      const commitment = normalizeHex(first.commitment);
      const nonce = first.nonce;
      const verified = await verifyRegisteredBot({
        botPublicKeyHex: first.botPublicKeyHex,
        botProof: first.botProof,
        expectedAction: "anchor",
        expectedCommitment: commitment,
        expectedNonce: nonce,
        store,
        replayStore,
        trustedAttestorVkHex: trusted,
        denylist,
        now: Math.floor(Date.now() / 1000),
      });
      if (!isRegisteredBotSessionResult(verified)) {
        sendResultAndClose(ws, {
          ok: false,
          code: verified.code || "bad_bot_proof",
          error: verified.reason || verified.code || "Bot session requires a fresh bot proof.",
        });
        return;
      }

      const verifiedBotPublicKeyHex = normalizeHex(first.botPublicKeyHex);
      const verifiedCommitment = commitment;
      const verifiedNonce = Number(nonce);
      const connectTcp = this.env?.__TEST_CONNECT_TCP || this.connectTcp;
      const result = await runThyreosAnchorSession({
        connectTcp,
        idleTimeoutMs,
        sendJson: async (payload) => {
          if (!inbox.isClosed()) ws.send(JSON.stringify(payload));
        },
        waitForSubmit: async () => {
          const body = await inbox.waitForSubmit();
          const publicKey = normalizeHex(body?.publicKey);
          const submitCommitment = normalizeHex(body?.commitment);
          const submitNonce = Number(body?.nonce);
          if (
            publicKey !== verifiedBotPublicKeyHex ||
            submitCommitment !== verifiedCommitment ||
            submitNonce !== verifiedNonce
          ) {
            const err = new Error("Submit frame does not match the verified bot auth.");
            err.code = "bot_submit_mismatch";
            throw err;
          }
          return body;
        },
      });
      sendResultAndClose(ws, result.ok === false ? result : { ...result, ok: true }, result.ok === false ? 1011 : 1000);
    } catch (err) {
      sendResultAndClose(ws, {
        ok: false,
        code: err.code || "session_error",
        error: err.message || "Session failed.",
      });
    }
  }

  async webSocketClose(ws) {
    this.liveSockets.delete(ws);
  }

  async webSocketError(ws) {
    this.liveSockets.delete(ws);
  }
}

export function createBotRegistrationWorker({ connectTcp, fetchImpl } = {}) {
  const tcp = connectTcp || ((address, options) => connect(address, options));
  const fetchFn = fetchImpl || globalThis.fetch.bind(globalThis);
  const handleApiRequest = createThyreosRelayHandler({
    connectTcp: tcp,
    fetchImpl: fetchFn,
  });

  return {
    async fetch(request, env = {}) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const method = request.method.toUpperCase();
      const gated = enforceBotGate(env);
      const envWithTcp = { ...env, __TEST_CONNECT_TCP: tcp };

      if (isBotSessionUpgrade(request)) {
        if (!env.AGENTBV_GATED_SESSION) {
          return jsonApi(500, { ok: false, error: "Gated session binding is missing." });
        }
        const limited = await handleApiRequest.enforceRateLimit(request, env, "agentbv-bot-session");
        if (limited) return limited;
        const id = env.AGENTBV_GATED_SESSION.newUniqueId();
        return env.AGENTBV_GATED_SESSION.get(id).fetch(request);
      }

      if (isThyreosSessionUpgrade(request)) {
        if (gated && requireHumanCheck(env)) {
          const check = await verifyTurnstileToken(request, env, fetchFn);
          if (!check.ok) {
            return jsonApi(check.status, { ok: false, code: check.code, error: check.error });
          }
        }
        if (!env.THYREOS_NODE_SESSION) {
          return jsonApi(500, { ok: false, error: "Session binding is missing." });
        }
        const limited = await handleApiRequest.enforceRateLimit(request, env, "session");
        if (limited) return limited;
        const id = env.THYREOS_NODE_SESSION.newUniqueId();
        return env.THYREOS_NODE_SESSION.get(id).fetch(
          new Request(request, { headers: request.headers }),
        );
      }

      if (gated && isSplitSubmitPath(pathname, method)) {
        const limited = await handleApiRequest.enforceRateLimit(request, env, "split-disabled");
        if (limited) return limited;
        return jsonApi(403, {
          ok: false,
          code: "split_anchor_disabled",
          error: SPLIT_ANCHOR_DISABLED_ERROR,
        });
      }

      if (pathname === "/api/agentbv/gate/verify") {
        const limited = await handleApiRequest.enforceRateLimit(request, env, "agentbv-gate");
        if (limited) return limited;
        if (method !== "POST") {
          return jsonApi(405, { ok: false, error: "Method not allowed." });
        }
        if (!env.AGENTBV_REPLAY_GUARD) {
          return jsonApi(503, {
            ok: false,
            code: "gate_unconfigured",
            error: "Registered-bot replay guard is not configured.",
          });
        }
        const replayStore = await resolveReplayStore(env);
        return withSecurityHeaders(
          await handleAgentBvGateVerify(request, env, { fetchImpl: fetchFn, replayStore }),
          { isApi: true },
        );
      }

      if (pathname === "/api/health" || pathname.startsWith("/api/")) {
        return handleApiRequest(request, env);
      }

      return jsonApi(404, { ok: false, error: "Not found." });
    },
  };
}

const defaultWorker = createBotRegistrationWorker();

export default {
  fetch(request, env, ctx) {
    void ctx;
    return defaultWorker.fetch(request, env);
  },
};
