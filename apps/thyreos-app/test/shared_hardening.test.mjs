import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";
import {
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  DEFAULT_MAX_CONCURRENT_SESSIONS_PER_IP,
  DEFAULT_RELAY_FAUCET_RATE_LIMIT,
  DEFAULT_RELAY_SESSION_RATE_LIMIT,
  MAX_UPSTREAM_RESPONSE_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MAX_WS_QUEUED_MESSAGES,
  PINNED_CHAIN_ID,
  THYREOS_SHARED_LAYER_VERSION,
} from "../shared/thyreos-client/version.mjs";
import {
  SECURITY_HEADERS,
  attachThyreosSessionWebSocket,
  createSessionConcurrencyGate,
  clientIp,
  createThyreosRelayHandler,
  isAllowedSessionOrigin,
  resolveRateLimitConfig,
  ThyreosSessionGate,
  acquireGlobalSessionSlot,
  releaseGlobalSessionSlot,
} from "../shared/thyreos-client/relay.mjs";
import {
  createThrowawayWallet,
  wipeWallet,
} from "../shared/thyreos-client/index.mjs";
import { wipeWallet as wipeWalletFromWallet } from "../shared/thyreos-client/wallet.mjs";

function jsonResponse(body, status = 200, extra = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: extra.redirected === true,
    headers: {
      get(name) {
        if (String(name).toLowerCase() === "content-length") {
          return extra.contentLength ?? String(new TextEncoder().encode(text).byteLength);
        }
        return null;
      },
    },
    async text() {
      return text;
    },
  };
}

function request(path, init = {}) {
  return new Request(`https://relay.test${path}`, init);
}

function edgeRequest(path, init = {}) {
  const req = request(path, init);
  Object.defineProperty(req, "cf", { value: { colo: "TEST" } });
  return req;
}

function edgeExampleRequest(path, init = {}) {
  const req = new Request(`https://relay.example${path}`, init);
  Object.defineProperty(req, "cf", { value: { colo: "TEST" } });
  return req;
}

const TEST_IP_HASH_SALT = "test-salt-not-a-secret";

function createMockSocket(onCommand) {
  const encoder = new TextEncoder();
  let controller;
  const readable = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  const writable = new WritableStream({
    write(chunk) {
      const text = new TextDecoder().decode(chunk);
      for (const raw of text.split("\n")) {
        const line = raw.replace(/\r$/, "");
        if (!line) continue;
        const reply = onCommand(line);
        if (reply != null) {
          const payload = String(reply).endsWith("\n") ? String(reply) : `${reply}\n`;
          controller.enqueue(encoder.encode(payload));
        }
      }
    },
  });
  return {
    readable,
    writable,
    opened: Promise.resolve({ remoteAddress: "5.222.133.241:19741" }),
    async close() {
      try {
        controller.close();
      } catch {
        // Stream may already be closed.
      }
    },
  };
}

function createMockWs() {
  const listeners = { message: [], close: [], error: [] };
  const sent = [];
  const closed = [];
  return {
    sent,
    closed,
    accept() {},
    send(text) {
      sent.push(String(text));
    },
    close(code, reason) {
      closed.push({ code, reason });
    },
    addEventListener(type, fn) {
      listeners[type].push(fn);
    },
    emit(type, event) {
      for (const fn of listeners[type] || []) fn(event);
    },
  };
}

describe("shared layer 1.4.1 hardening", () => {
  it("keeps exactly nine app-agnostic shared files and version 1.4.1", () => {
    const files = readdirSync(new URL("../shared/thyreos-client/", import.meta.url)).sort();
    assert.deepEqual(files, [
      "README.md",
      "anchorGuard.mjs",
      "client.mjs",
      "index.mjs",
      "network.mjs",
      "relay.mjs",
      "txRecovery.mjs",
      "version.mjs",
      "wallet.mjs",
    ]);
    assert.equal(THYREOS_SHARED_LAYER_VERSION, "1.4.1");
    assert.equal(SECURITY_HEADERS["strict-transport-security"], "max-age=31536000; includeSubDomains");
    assert.equal(MAX_UPSTREAM_RESPONSE_BYTES, 256 * 1024);
    assert.equal(MAX_WS_MESSAGE_BYTES, 64 * 1024);
    assert.equal(MAX_WS_QUEUED_MESSAGES, 4);
    assert.equal(DEFAULT_MAX_CONCURRENT_SESSIONS, 64);
    assert.equal(DEFAULT_MAX_CONCURRENT_SESSIONS_PER_IP, 4);
    assert.equal(DEFAULT_RELAY_FAUCET_RATE_LIMIT, 30);
    assert.equal(DEFAULT_RELAY_SESSION_RATE_LIMIT, 60);
  });

  it("exports wipeWallet and zeros the in-memory secret key", () => {
    assert.equal(typeof wipeWallet, "function");
    assert.equal(wipeWallet, wipeWalletFromWallet);
    const wallet = createThrowawayWallet();
    assert.equal(wallet.secretKey.some((byte) => byte !== 0), true);
    wipeWallet(wallet);
    assert.equal(wallet.secretKey.every((byte) => byte === 0), true);
  });

  it("ignores X-Forwarded-For and uses CF-Connecting-IP or local", async () => {
    const handle = createThyreosRelayHandler({
      fallbackRateLimit: { limit: 1, periodMs: 60_000 },
    });
    const first = await handle(
      request("/api/health", { headers: { "X-Forwarded-For": "198.51.100.7" } }),
      {},
    );
    const second = await handle(
      request("/api/health", { headers: { "X-Forwarded-For": "203.0.113.9" } }),
      {},
    );
    assert.equal(first.status, 200);
    assert.equal(second.status, 429);

    const cf = createThyreosRelayHandler({
      fallbackRateLimit: { limit: 1, periodMs: 60_000 },
    });
    const edgeSaltEnv = { IP_HASH_SALT: TEST_IP_HASH_SALT };
    const a = await cf(edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": "198.51.100.7" } }), edgeSaltEnv);
    const b = await cf(edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": "203.0.113.9" } }), edgeSaltEnv);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
  });

  it("ignores a spoofed CF-Connecting-IP on non-edge requests and trusts it on the edge", async () => {
    const { clientIp } = await import("../shared/thyreos-client/relay.mjs");
    const spoofed = request("/api/health", {
      headers: {
        "CF-Connecting-IP": "198.51.100.7",
        "X-Forwarded-For": "203.0.113.9",
        "True-Client-IP": "192.0.2.10",
      },
    });
    assert.equal(clientIp(spoofed), "local");

    const edge = new Request("https://relay.example/api/health", {
      headers: { "CF-Connecting-IP": "198.51.100.7" },
    });
    Object.defineProperty(edge, "cf", { value: { colo: "TEST" } });
    assert.equal(clientIp(edge), "198.51.100.7");

    const faucet = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const faucetEnv = { RELAY_FAUCET_RATE_LIMIT: "1", RELAY_RATE_PERIOD_MS: "60000" };
    const firstDrip = await faucet(
      request("/api/faucet/drip", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://relay.test",
          "CF-Connecting-IP": "198.51.100.11",
        },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
      faucetEnv,
    );
    const secondDrip = await faucet(
      request("/api/faucet/drip", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://relay.test",
          "CF-Connecting-IP": "203.0.113.22",
        },
        body: JSON.stringify({ address: "cd".repeat(32) }),
      }),
      faucetEnv,
    );
    assert.equal(firstDrip.status, 200);
    assert.equal(secondDrip.status, 429);

    const sessions = createThyreosRelayHandler({});
    const sessionEnv = { RELAY_SESSION_RATE_LIMIT: "1", RELAY_RATE_PERIOD_MS: "60000" };
    const firstSession = await sessions.enforceRateLimit(
      request("/api/thyreos/session", { headers: { "CF-Connecting-IP": "198.51.100.11" } }),
      sessionEnv,
      "session",
    );
    const secondSession = await sessions.enforceRateLimit(
      request("/api/thyreos/session", { headers: { "CF-Connecting-IP": "203.0.113.22" } }),
      sessionEnv,
      "session",
    );
    assert.equal(firstSession, null);
    assert.equal(secondSession.status, 429);

    const edgeFaucet = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    function edgeDrip(ip, address) {
      return edgeExampleRequest("/api/faucet/drip", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://relay.example",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({ address }),
      });
    }
    const edgeGate = new ThyreosSessionGate({}, {});
    const edgeCounts = new Map();
    const edgeFaucetEnv = {
      IP_HASH_SALT: TEST_IP_HASH_SALT,
      FAUCET_RATE_LIMITER: {
        async limit({ key }) {
          const next = (edgeCounts.get(key) || 0) + 1;
          edgeCounts.set(key, next);
          return { success: next <= 1 };
        },
      },
      SESSION_GATE: {
        idFromName() {
          return "global";
        },
        get() {
          return {
            fetch(url, init) {
              return edgeGate.fetch(new Request(url, init));
            },
          };
        },
      },
    };
    const edgeFirst = await edgeFaucet(edgeDrip("198.51.100.11", "ab".repeat(32)), edgeFaucetEnv);
    const edgeSecond = await edgeFaucet(edgeDrip("203.0.113.22", "cd".repeat(32)), edgeFaucetEnv);
    assert.equal(edgeFirst.status, 200);
    assert.equal(edgeSecond.status, 200);
  });

  it("ignores CF-Connecting-IP on localhost and .test hosts even when request.cf is set", async () => {
    function cfRequest(url, ip, init = {}) {
      const headers = { ...(init.headers || {}), "CF-Connecting-IP": ip };
      const req = new Request(url, { ...init, headers });
      Object.defineProperty(req, "cf", { value: { colo: "TEST" } });
      return req;
    }

    assert.equal(clientIp(cfRequest("http://localhost/api/health", "198.51.100.7")), "local");
    assert.equal(clientIp(cfRequest("https://relay.test/api/health", "198.51.100.7")), "local");
    assert.equal(clientIp(cfRequest("https://relay.example/api/health", "198.51.100.7")), "198.51.100.7");

    async function dripPair(base, env) {
      let fetches = 0;
      const handle = createThyreosRelayHandler({
        fetchImpl: async () => {
          fetches += 1;
          return jsonResponse({ ok: true });
        },
      });
      const origin = new URL(base).origin;
      const first = await handle(
        cfRequest(`${base}/api/faucet/drip`, "198.51.100.11", {
          method: "POST",
          headers: { "content-type": "application/json", Origin: origin },
          body: JSON.stringify({ address: "ab".repeat(32) }),
        }),
        env,
      );
      const second = await handle(
        cfRequest(`${base}/api/faucet/drip`, "203.0.113.22", {
          method: "POST",
          headers: { "content-type": "application/json", Origin: origin },
          body: JSON.stringify({ address: "cd".repeat(32) }),
        }),
        env,
      );
      return { first, second, fetches };
    }

    const localLimitEnv = { RELAY_FAUCET_RATE_LIMIT: "1", RELAY_RATE_PERIOD_MS: "60000" };
    const localDrips = await dripPair("http://localhost", localLimitEnv);
    assert.equal(localDrips.first.status, 200);
    assert.equal(localDrips.second.status, 429);
    assert.equal(localDrips.fetches, 1);

    const testDrips = await dripPair("https://relay.test", localLimitEnv);
    assert.equal(testDrips.first.status, 200);
    assert.equal(testDrips.second.status, 429);
    assert.equal(testDrips.fetches, 1);

    async function sessionPair(base, env) {
      const handle = createThyreosRelayHandler({});
      const first = await handle.enforceRateLimit(
        cfRequest(`${base}/api/thyreos/session`, "198.51.100.11"),
        env,
        "session",
      );
      const second = await handle.enforceRateLimit(
        cfRequest(`${base}/api/thyreos/session`, "203.0.113.22"),
        env,
        "session",
      );
      return { first, second };
    }

    const sessionLimitEnv = { RELAY_SESSION_RATE_LIMIT: "1", RELAY_RATE_PERIOD_MS: "60000" };
    const localSessions = await sessionPair("http://localhost", sessionLimitEnv);
    assert.equal(localSessions.first, null);
    assert.equal(localSessions.second.status, 429);

    const testSessions = await sessionPair("https://relay.test", sessionLimitEnv);
    assert.equal(testSessions.first, null);
    assert.equal(testSessions.second.status, 429);

    const edgeCounts = new Map();
    function countingLimiter() {
      return {
        async limit({ key }) {
          const next = (edgeCounts.get(key) || 0) + 1;
          edgeCounts.set(key, next);
          return { success: next <= 1 };
        },
      };
    }
    const edgeGate = new ThyreosSessionGate({}, { IP_HASH_SALT: TEST_IP_HASH_SALT });
    const edgeDrips = await dripPair("https://relay.example", {
      IP_HASH_SALT: TEST_IP_HASH_SALT,
      FAUCET_RATE_LIMITER: countingLimiter(),
      SESSION_GATE: {
        idFromName() {
          return "global";
        },
        get() {
          return {
            fetch(url, init) {
              return edgeGate.fetch(new Request(url, init));
            },
          };
        },
      },
    });
    assert.equal(edgeDrips.first.status, 200);
    assert.equal(edgeDrips.second.status, 200);
    assert.equal(edgeDrips.fetches, 2);

    const edgeSessions = await sessionPair("https://relay.example", {
      IP_HASH_SALT: TEST_IP_HASH_SALT,
      SESSION_RATE_LIMITER: countingLimiter(),
    });
    assert.equal(edgeSessions.first, null);
    assert.equal(edgeSessions.second, null);
  });

  it("refuses redirected upstream responses and bodies larger than 256 KiB", async () => {
    const redirected = createThyreosRelayHandler({
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, "manual");
        return jsonResponse({ height: 1 }, 302, { redirected: true });
      },
    });
    const redirectResp = await redirected(request("/api/thyreos/height"), {});
    assert.equal(redirectResp.status, 502);

    const opaque = createThyreosRelayHandler({
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, "manual");
        return { ...jsonResponse({ height: 1 }, 0), type: "opaqueredirect", status: 0 };
      },
    });
    const opaqueResp = await opaque(request("/api/thyreos/height"), {});
    assert.equal(opaqueResp.status, 502);

    const statusOnly = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ height: 1 }, 301),
    });
    const statusResp = await statusOnly(request("/api/thyreos/height"), {});
    assert.equal(statusResp.status, 502);

    const oversized = "x".repeat(MAX_UPSTREAM_RESPONSE_BYTES + 1);
    const tooBig = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse(oversized, 200, { contentLength: String(oversized.length) }),
    });
    const bigResp = await tooBig(request("/api/thyreos/height"), {});
    assert.equal(bigResp.status, 502);

    const faucet = createThyreosRelayHandler({
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, "manual");
        return jsonResponse({ ok: true });
      },
    });
    const drip = await faucet(
      request("/api/faucet/drip", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://relay.test" },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
      {},
    );
    assert.equal(drip.status, 200);
  });

  it("requires a matching Origin header for session upgrades", () => {
    const missing = new Request("https://agentbv.test/api/thyreos/session", {
      headers: { Upgrade: "websocket" },
    });
    const mismatch = new Request("https://agentbv.test/api/thyreos/session", {
      headers: { Upgrade: "websocket", Origin: "https://evil.test" },
    });
    const allowed = new Request("https://agentbv.test/api/thyreos/session", {
      headers: { Upgrade: "websocket", Origin: "https://agentbv.test" },
    });
    assert.equal(isAllowedSessionOrigin(missing), false);
    assert.equal(isAllowedSessionOrigin(mismatch), false);
    assert.equal(isAllowedSessionOrigin(allowed), true);
  });

  it("uses lower configurable faucet and session rate limits and prunes expired keys", async () => {
    assert.deepEqual(resolveRateLimitConfig({}, undefined, "faucet"), { limit: 30, periodMs: 60000 });
    assert.deepEqual(resolveRateLimitConfig({}, undefined, "session"), { limit: 60, periodMs: 60000 });
    assert.deepEqual(
      resolveRateLimitConfig({ RELAY_FAUCET_RATE_LIMIT: "2", RELAY_SESSION_RATE_LIMIT: "3" }, undefined, "faucet"),
      { limit: 2, periodMs: 60000 },
    );

    let clock = 1_000_000;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
      now: () => clock,
    });
    const env = {
      RELAY_FAUCET_RATE_LIMIT: "2",
      RELAY_RATE_PERIOD_MS: "40",
    };
    const headers = {
      "content-type": "application/json",
      Origin: "https://relay.test",
      "CF-Connecting-IP": "198.51.100.20",
    };
    const first = await handle(edgeRequest("/api/faucet/drip", {
      method: "POST",
      headers,
      body: JSON.stringify({ address: "ab".repeat(32) }),
    }), env);
    const second = await handle(edgeRequest("/api/faucet/drip", {
      method: "POST",
      headers,
      body: JSON.stringify({ address: "cd".repeat(32) }),
    }), env);
    const third = await handle(edgeRequest("/api/faucet/drip", {
      method: "POST",
      headers,
      body: JSON.stringify({ address: "ef".repeat(32) }),
    }), env);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.equal(handle.fallbackSize() > 0, true);
    clock += 50;
    assert.equal(handle.fallbackSize(), 0);
    const after = await handle(edgeRequest("/api/faucet/drip", {
      method: "POST",
      headers,
      body: JSON.stringify({ address: "12".repeat(32) }),
    }), env);
    assert.equal(after.status, 200);
  });

  it("caps concurrent sessions with a configurable maximum", () => {
    const gate = createSessionConcurrencyGate();
    const env = { MAX_CONCURRENT_SESSIONS: "1" };
    assert.equal(gate.tryAcquire(env, "a", 60_000), true);
    assert.equal(gate.tryAcquire(env, "b", 60_000), false);
    gate.release("a");
    assert.equal(gate.tryAcquire(env, "c", 60_000), true);
  });

  it("caps sessions globally through ThyreosSessionGate and the in-memory fallback", async () => {
    const gate = new ThyreosSessionGate({}, {});
    const first = await gate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s1", maxSessions: 1, ttlMs: 60_000 }),
      }),
    );
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.activeCount, 1);

    const second = await gate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s2", maxSessions: 1, ttlMs: 60_000 }),
      }),
    );
    assert.equal(second.status, 503);
    const secondBody = await second.json();
    assert.equal(secondBody.ok, false);
    assert.equal(secondBody.error, "Too many active sessions.");

    const released = await gate.fetch(
      new Request("https://thyreos-session-gate/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s1" }),
      }),
    );
    assert.equal(released.status, 200);

    const env = {
      MAX_CONCURRENT_SESSIONS: "1",
      SESSION_GATE: {
        idFromName(name) {
          assert.equal(name, "global");
          return "global-id";
        },
        get() {
          return {
            fetch(url, init) {
              return gate.fetch(new Request(url, init));
            },
          };
        },
      },
    };
    const acquired = await acquireGlobalSessionSlot(env, "s3", 1);
    assert.equal(acquired.ok, true);
    const denied = await acquireGlobalSessionSlot(env, "s4", 1);
    assert.equal(denied.ok, false);
    assert.equal(denied.error, "Too many active sessions.");
    await releaseGlobalSessionSlot(env, "s3");
    const again = await acquireGlobalSessionSlot(env, "s4", 1);
    assert.equal(again.ok, true);
    await releaseGlobalSessionSlot(env, "s4");

    const fallbackEnv = { MAX_CONCURRENT_SESSIONS: "1" };
    const fallbackFirst = await acquireGlobalSessionSlot(fallbackEnv, "fallback-a", 1);
    const fallbackDenied = await acquireGlobalSessionSlot(fallbackEnv, "fallback-b", 1);
    assert.equal(fallbackFirst.ok, true);
    assert.equal(fallbackDenied.ok, false);
    await releaseGlobalSessionSlot(fallbackEnv, "fallback-a");
    const fallbackAgain = await acquireGlobalSessionSlot(fallbackEnv, "fallback-b", 1);
    assert.equal(fallbackAgain.ok, true);
    await releaseGlobalSessionSlot(fallbackEnv, "fallback-b");
  });

  it("caps concurrent sessions per IP without blocking a second IP", async () => {
    const gate = new ThyreosSessionGate({}, { IP_HASH_SALT: TEST_IP_HASH_SALT });
    async function acquire(sessionId, clientKey, ttlMs = 60_000) {
      return gate.fetch(
        new Request("https://thyreos-session-gate/acquire", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId,
            maxSessions: 64,
            maxPerIp: 4,
            clientKey,
            ttlMs,
          }),
        }),
      );
    }

    for (let i = 1; i <= 4; i += 1) {
      const response = await acquire(`ip-a-${i}`, "203.0.113.10");
      assert.equal(response.status, 200, `ip-a-${i}`);
      const body = await response.json();
      assert.equal(body.ok, true);
    }

    const fifth = await acquire("ip-a-5", "203.0.113.10");
    assert.equal(fifth.status, 429);
    const fifthBody = await fifth.json();
    assert.equal(fifthBody.ok, false);
    assert.equal(fifthBody.code, "too_many_sessions_for_ip");

    const other = await acquire("ip-b-1", "203.0.113.20");
    assert.equal(other.status, 200);
    const otherBody = await other.json();
    assert.equal(otherBody.ok, true);

    const released = await gate.fetch(
      new Request("https://thyreos-session-gate/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "ip-a-1" }),
      }),
    );
    assert.equal(released.status, 200);
    const again = await acquire("ip-a-5", "203.0.113.10");
    assert.equal(again.status, 200);

    const expiryGate = new ThyreosSessionGate({}, { IP_HASH_SALT: TEST_IP_HASH_SALT });
    for (let i = 1; i <= 4; i += 1) {
      const response = await expiryGate.fetch(
        new Request("https://thyreos-session-gate/acquire", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: `exp-${i}`,
            maxSessions: 64,
            maxPerIp: 4,
            clientKey: "203.0.113.30",
            ttlMs: 20,
          }),
        }),
      );
      assert.equal(response.status, 200);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    const afterExpiry = await expiryGate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "exp-5",
          maxSessions: 64,
          maxPerIp: 4,
          clientKey: "203.0.113.30",
          ttlMs: 60_000,
        }),
      }),
    );
    assert.equal(afterExpiry.status, 200);
  });

  it("uses FAUCET_RATE_LIMITER and SESSION_RATE_LIMITER bindings when present", async () => {
    const faucetKeys = [];
    const sessionKeys = [];
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const faucetDenied = await handle(
      edgeExampleRequest("/api/faucet/drip", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://relay.example", "CF-Connecting-IP": "198.51.100.30" },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
      {
        IP_HASH_SALT: TEST_IP_HASH_SALT,
        FAUCET_RATE_LIMITER: {
          async limit({ key }) {
            faucetKeys.push(key);
            return { success: false };
          },
        },
        RELAY_RATE_LIMITER: {
          async limit() {
            throw new Error("faucet must not use RELAY_RATE_LIMITER");
          },
        },
      },
    );
    assert.equal(faucetDenied.status, 429);
    assert.deepEqual(faucetKeys, [`${await expectedIpHash("198.51.100.30", TEST_IP_HASH_SALT)}:faucet`]);

    const sessionDenied = await handle.enforceRateLimit(
      edgeExampleRequest("/api/thyreos/session", { headers: { "CF-Connecting-IP": "198.51.100.31" } }),
      {
        IP_HASH_SALT: TEST_IP_HASH_SALT,
        SESSION_RATE_LIMITER: {
          async limit({ key }) {
            sessionKeys.push(key);
            return { success: false };
          },
        },
      },
      "session",
    );
    assert.equal(sessionDenied.status, 429);
    assert.deepEqual(sessionKeys, [`${await expectedIpHash("198.51.100.31", TEST_IP_HASH_SALT)}:session`]);
  });

  it("closes the session socket on oversized, unexpected, or excess queued messages", async () => {
    const connectTcp = async () =>
      createMockSocket((line) => {
        if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
        if (line === "CHALLENGE") return null;
        return "ERR wait";
      });

    const oversized = createMockWs();
    attachThyreosSessionWebSocket(oversized, { connectTcp, idleTimeoutMs: 200 });
    oversized.emit("message", { data: "x".repeat(MAX_WS_MESSAGE_BYTES + 1) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(oversized.closed[0]?.code, 1009);

    const unexpected = createMockWs();
    attachThyreosSessionWebSocket(unexpected, { connectTcp, idleTimeoutMs: 200 });
    unexpected.emit("message", { data: JSON.stringify({ type: "ping" }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(unexpected.closed[0]?.code, 1008);
    assert.match(unexpected.sent.join("\n"), /Unexpected session message type/);

    const queued = createMockWs();
    attachThyreosSessionWebSocket(queued, { connectTcp, idleTimeoutMs: 200 });
    for (let i = 0; i < MAX_WS_QUEUED_MESSAGES + 1; i += 1) {
      queued.emit("message", { data: JSON.stringify({ type: "submit", nonce: i }) });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(queued.closed[0]?.code, 1008);
  });

  it("does not store or key a raw client IP in leases, faucet records, or rate limits", async () => {
    const salt = "test-salt-not-a-secret";
    const rawIp = "203.0.113.77";
    const otherIp = "198.51.100.88";
    const hashed = await expectedIpHash(rawIp, salt);
    const otherHashed = await expectedIpHash(otherIp, salt);
    assert.equal(hashed.startsWith("h:"), true);
    assert.equal(hashed.includes(rawIp), false);
    assert.notEqual(hashed, otherHashed);

    const writes = [];
    const stored = new Map();
    const storage = {
      async get(key) {
        return stored.has(key) ? stored.get(key) : undefined;
      },
      async put(key, value) {
        const copy = JSON.parse(JSON.stringify(value));
        writes.push([key, copy]);
        stored.set(key, copy);
      },
    };
    const gate = new ThyreosSessionGate({ storage }, { IP_HASH_SALT: salt });
    const acquired = await gate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "hash-lease-1",
          maxSessions: 64,
          maxPerIp: 4,
          clientKey: rawIp,
          ttlMs: 60_000,
        }),
      }),
    );
    assert.equal(acquired.status, 200);
    const storedText = JSON.stringify({ writes, leases: [...gate.leases.entries()], stored: [...stored.entries()] });
    assert.equal(storedText.includes(rawIp), false);
    const lease = gate.leases.get("hash-lease-1");
    assert.equal(lease.clientKey, hashed);

    const faucetKeys = [];
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const drip = await handle(
      edgeExampleRequest("/api/faucet/drip", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://relay.example",
          "CF-Connecting-IP": rawIp,
        },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
      {
        IP_HASH_SALT: salt,
        FAUCET_RATE_LIMITER: {
          async limit({ key }) {
            faucetKeys.push(key);
            return { success: true };
          },
        },
        SESSION_GATE: {
          idFromName() {
            return "global";
          },
          get() {
            return {
              fetch(url, init) {
                return gate.fetch(new Request(url, init));
              },
            };
          },
        },
      },
    );
    assert.equal(drip.status, 200);
    assert.equal(JSON.stringify(faucetKeys).includes(rawIp), false);
    assert.deepEqual(faucetKeys, [`${hashed}:faucet`]);
    assert.equal(JSON.stringify([...stored.entries()]).includes(rawIp), false);
    assert.equal(JSON.stringify([...gate.faucetCooldowns.entries()]).includes(rawIp), false);

    const fallbackKeys = [];
    const fallbackHandle = createThyreosRelayHandler({
      fallbackRateLimit: { limit: 5, periodMs: 60_000 },
    });
    const health = await fallbackHandle(
      edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": rawIp } }),
      { IP_HASH_SALT: salt },
    );
    assert.equal(health.status, 200);
    if (typeof fallbackHandle.fallbackKeys === "function") {
      fallbackKeys.push(...fallbackHandle.fallbackKeys());
      assert.equal(JSON.stringify(fallbackKeys).includes(rawIp), false);
      assert.deepEqual(fallbackKeys, [`${hashed}:health`]);
    }

    const slotEnv = { IP_HASH_SALT: salt, MAX_CONCURRENT_SESSIONS: "8", MAX_CONCURRENT_SESSIONS_PER_IP: "4" };
    const slot = await acquireGlobalSessionSlot(slotEnv, "fallback-hash-1", 8, rawIp, 4);
    assert.equal(slot.ok, true);
    const relay = await import("../shared/thyreos-client/relay.mjs");
    if (typeof relay.snapshotFallbackSessionLeases === "function") {
      const fallbackLeases = relay.snapshotFallbackSessionLeases();
      assert.equal(JSON.stringify(fallbackLeases).includes(rawIp), false);
      const fallbackEntry = fallbackLeases.find((entry) => entry[0] === "fallback-hash-1");
      assert.equal(fallbackEntry[1].clientKey, hashed);
    }
    await releaseGlobalSessionSlot(slotEnv, "fallback-hash-1");

    const workerEnv = {
      IP_HASH_SALT: salt,
      SESSION_GATE: {
        idFromName() {
          return "global";
        },
        get() {
          return {
            fetch(url, init) {
              return gate.fetch(new Request(url, init));
            },
          };
        },
      },
    };
    const workerSlot = await acquireGlobalSessionSlot(workerEnv, "hash-lease-2", 64, hashed, 4);
    assert.equal(workerSlot.ok, true);
    assert.equal(gate.leases.get("hash-lease-2").clientKey, hashed);
    assert.equal(JSON.stringify([...gate.leases.entries()]).includes(rawIp), false);
  });

  it("keeps separate hashed buckets and the per-IP session cap of 4", async () => {
    const salt = "test-salt-not-a-secret";
    const ipA = "203.0.113.10";
    const ipB = "203.0.113.20";
    const gate = new ThyreosSessionGate({}, { IP_HASH_SALT: salt });
    const env = {
      IP_HASH_SALT: salt,
      MAX_CONCURRENT_SESSIONS: "64",
      MAX_CONCURRENT_SESSIONS_PER_IP: "4",
      SESSION_GATE: {
        idFromName() {
          return "global";
        },
        get() {
          return {
            fetch(url, init) {
              return gate.fetch(new Request(url, init));
            },
          };
        },
      },
    };

    for (let i = 1; i <= 4; i += 1) {
      const acquired = await acquireGlobalSessionSlot(env, `cap-a-${i}`, 64, ipA, 4);
      assert.equal(acquired.ok, true, `cap-a-${i}`);
    }
    const fifth = await acquireGlobalSessionSlot(env, "cap-a-5", 64, ipA, 4);
    assert.equal(fifth.ok, false);
    assert.equal(fifth.status, 429);
    assert.equal(fifth.code, "too_many_sessions_for_ip");

    const other = await acquireGlobalSessionSlot(env, "cap-b-1", 64, ipB, 4);
    assert.equal(other.ok, true);

    const limiterKeys = [];
    const handle = createThyreosRelayHandler({
      fallbackRateLimit: { limit: 1, periodMs: 60_000 },
    });
    const first = await handle(
      edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": ipA } }),
      { IP_HASH_SALT: salt },
    );
    const secondSame = await handle(
      edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": ipA } }),
      { IP_HASH_SALT: salt },
    );
    const otherIp = await handle(
      edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": ipB } }),
      { IP_HASH_SALT: salt },
    );
    assert.equal(first.status, 200);
    assert.equal(secondSame.status, 429);
    assert.equal(otherIp.status, 200);

    const bound = createThyreosRelayHandler({});
    const denied = await bound(
      edgeExampleRequest("/api/health", { headers: { "CF-Connecting-IP": ipA } }),
      {
        IP_HASH_SALT: salt,
        RELAY_RATE_LIMITER: {
          async limit({ key }) {
            limiterKeys.push(key);
            return { success: false };
          },
        },
      },
    );
    assert.equal(denied.status, 429);
    assert.deepEqual(limiterKeys, [`${await expectedIpHash(ipA, salt)}:health`]);
  });

  it("returns 503 for session and faucet routes when IP_HASH_SALT is missing off local hosts", async () => {
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const faucetEnv = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      SESSION_GATE: {
        idFromName() {
          return "global";
        },
        get() {
          return {
            fetch() {
              throw new Error("faucet must not reserve when the IP hash salt is missing");
            },
          };
        },
      },
    };
    const faucet = await handle(
      edgeExampleRequest("/api/faucet/drip", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://relay.example",
          "CF-Connecting-IP": "203.0.113.40",
        },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
      faucetEnv,
    );
    assert.equal(faucet.status, 503);
    const faucetBody = await faucet.json();
    assert.equal(faucetBody.ok, false);
    assert.match(String(faucetBody.error || ""), /IP_HASH_SALT|salt/i);

    const faucetLocalKey = await handle(
      edgeExampleRequest("/api/faucet/drip", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://relay.example",
        },
        body: JSON.stringify({ address: "cd".repeat(32) }),
      }),
      faucetEnv,
    );
    assert.equal(faucetLocalKey.status, 503);

    const session = await handle.enforceRateLimit(
      edgeExampleRequest("/api/thyreos/session", { headers: { "CF-Connecting-IP": "203.0.113.41" } }),
      {
        SESSION_RATE_LIMITER: {
          async limit() {
            return { success: true };
          },
        },
      },
      "session",
    );
    assert.equal(session.status, 503);
    const sessionBody = await session.json();
    assert.equal(sessionBody.ok, false);
    assert.match(String(sessionBody.error || ""), /IP_HASH_SALT|salt/i);

    const sessionLocalKey = await handle.enforceRateLimit(
      edgeExampleRequest("/api/thyreos/session"),
      {
        SESSION_RATE_LIMITER: {
          async limit() {
            return { success: true };
          },
        },
      },
      "session",
    );
    assert.equal(sessionLocalKey.status, 503);
  });

  it("keeps the local client key literal and allows local hosts without IP_HASH_SALT", async () => {
    assert.equal(clientIp(new Request("http://localhost/api/health")), "local");
    assert.equal(clientIp(new Request("http://127.0.0.1/api/health")), "local");
    assert.equal(clientIp(new Request("https://relay.test/api/health")), "local");

    const keys = [];
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const health = await handle(new Request("http://localhost/api/health"), {
      RELAY_RATE_LIMITER: {
        async limit({ key }) {
          keys.push(key);
          return { success: true };
        },
      },
    });
    assert.equal(health.status, 200);
    assert.deepEqual(keys, ["local:health"]);

    const drip = await handle(
      new Request("http://localhost/api/faucet/drip", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
      {},
    );
    assert.equal(drip.status, 200);

    const session = await handle.enforceRateLimit(
      new Request("http://127.0.0.1/api/thyreos/session"),
      {},
      "session",
    );
    assert.equal(session, null);

    const gate = new ThyreosSessionGate({}, {});
    const acquired = await gate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "local-1",
          maxSessions: 64,
          maxPerIp: 4,
          clientKey: "local",
          ttlMs: 60_000,
        }),
      }),
    );
    assert.equal(acquired.status, 200);
    assert.equal(gate.leases.get("local-1").clientKey, "local");
  });

  it("scrubs legacy raw IP lease values on Durable Object load without dropping leases", async () => {
    const salt = "test-salt-not-a-secret";
    const rawIp = "203.0.113.55";
    const hashed = await expectedIpHash(rawIp, salt);
    const writes = [];
    const stored = new Map([
      [
        "leases",
        [
          ["legacy-1", { expiresAt: Date.now() + 60_000, clientKey: rawIp }],
          ["legacy-local", { expiresAt: Date.now() + 60_000, clientKey: "local" }],
        ],
      ],
    ]);
    const storage = {
      async get(key) {
        return stored.has(key) ? stored.get(key) : undefined;
      },
      async put(key, value) {
        const copy = JSON.parse(JSON.stringify(value));
        writes.push([key, copy]);
        stored.set(key, copy);
      },
    };
    const gate = new ThyreosSessionGate({ storage }, { IP_HASH_SALT: salt });
    const ping = await gate.fetch(
      new Request("https://thyreos-session-gate/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "missing" }),
      }),
    );
    assert.equal(ping.status, 200);
    assert.equal(gate.leases.has("legacy-1"), true);
    assert.equal(gate.leases.has("legacy-local"), true);
    assert.equal(gate.leases.get("legacy-1").clientKey, hashed);
    assert.equal(gate.leases.get("legacy-local").clientKey, "local");
    assert.equal(JSON.stringify({ writes, leases: [...gate.leases.entries()], stored: [...stored.entries()] }).includes(rawIp), false);
  });

  it("leaves legacy raw IP leases untouched without a salt and counts them after the salt is added", async () => {
    const salt = "test-salt-not-a-secret";
    const rawIp = "203.0.113.66";
    const hashed = await expectedIpHash(rawIp, salt);
    const seeded = [
      ["legacy-a-1", { expiresAt: Date.now() + 60_000, clientKey: rawIp }],
      ["legacy-a-2", { expiresAt: Date.now() + 60_000, clientKey: rawIp }],
      ["legacy-a-3", { expiresAt: Date.now() + 60_000, clientKey: rawIp }],
      ["legacy-a-4", { expiresAt: Date.now() + 60_000, clientKey: rawIp }],
    ];
    const writes = [];
    const stored = new Map([["leases", JSON.parse(JSON.stringify(seeded))]]);
    const storage = {
      async get(key) {
        return stored.has(key) ? JSON.parse(JSON.stringify(stored.get(key))) : undefined;
      },
      async put(key, value) {
        const copy = JSON.parse(JSON.stringify(value));
        writes.push([key, copy]);
        stored.set(key, copy);
      },
    };
    const env = {};
    const gate = new ThyreosSessionGate({ storage }, env);

    const noSaltAcquire = await gate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "legacy-a-5",
          maxSessions: 64,
          maxPerIp: 4,
          clientKey: rawIp,
          ttlMs: 60_000,
        }),
      }),
    );
    assert.equal(noSaltAcquire.status, 503);
    assert.equal(writes.length, 0);
    assert.deepEqual(stored.get("leases"), seeded);
    assert.equal(JSON.stringify(stored.get("leases")).includes('"clientKey":""'), false);

    const noSaltRelease = await gate.fetch(
      new Request("https://thyreos-session-gate/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "legacy-a-1" }),
      }),
    );
    assert.equal(noSaltRelease.status, 503);
    assert.equal(writes.length, 0);
    assert.deepEqual(stored.get("leases"), seeded);

    const noSaltFaucet = await gate.fetch(
      new Request("https://thyreos-session-gate/faucet/reserve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: "ab".repeat(32) }),
      }),
    );
    assert.equal(noSaltFaucet.status, 503);
    assert.equal(writes.length, 0);
    assert.deepEqual(stored.get("leases"), seeded);

    env.IP_HASH_SALT = salt;
    const fifth = await gate.fetch(
      new Request("https://thyreos-session-gate/acquire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "legacy-a-5",
          maxSessions: 64,
          maxPerIp: 4,
          clientKey: rawIp,
          ttlMs: 60_000,
        }),
      }),
    );
    assert.equal(fifth.status, 429);
    const fifthBody = await fifth.json();
    assert.equal(fifthBody.ok, false);
    assert.equal(fifthBody.code, "too_many_sessions_for_ip");
    assert.equal(gate.leases.size, 4);
    let counted = 0;
    for (const entry of gate.leases.values()) {
      assert.equal(entry.clientKey, hashed);
      counted += 1;
    }
    assert.equal(counted, 4);
    assert.equal(JSON.stringify([...stored.entries()]).includes(rawIp), false);
    assert.equal(JSON.stringify([...stored.entries()]).includes('"clientKey":""'), false);
  });
});

async function expectedIpHash(ip, salt) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(ip)));
  const hex = [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `h:${hex}`;
}
