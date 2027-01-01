import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  TESTNET_HTTP_BASE,
  TESTNET_TCP_HOST,
  TESTNET_TCP_PORT,
} from "../shared/thyreos-client/version.mjs";
import {
  SECURITY_HEADERS,
  createThyreosRelayHandler,
  withSecurityHeaders,
} from "../shared/thyreos-client/relay.mjs";

const PINNED_TCP = { hostname: TESTNET_TCP_HOST, port: TESTNET_TCP_PORT };
const ADDRESS = "ab".repeat(32);
const TX = "11".repeat(32);

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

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
    opened: Promise.resolve({ remoteAddress: `${TESTNET_TCP_HOST}:${TESTNET_TCP_PORT}` }),
    closed: false,
    async close() {
      this.closed = true;
      try {
        controller.close();
      } catch {
        // Stream may already be closed.
      }
    },
  };
}

function request(path, init = {}) {
  return new Request(`https://relay.test${path}`, init);
}

function edgeRequest(path, init = {}) {
  const req = new Request(`https://relay.example${path}`, init);
  Object.defineProperty(req, "cf", { value: { colo: "TEST" } });
  return req;
}

const TEST_IP_HASH_SALT = "test-salt-not-a-secret";

async function expectedIpHash(ip, salt = TEST_IP_HASH_SALT) {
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

function assertSecurityHeaders(response, { isApi }) {
  assert.equal(response.headers.get("Content-Security-Policy"), SECURITY_HEADERS["Content-Security-Policy"]);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Frame-Options"), "DENY");
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(
    response.headers.get("Permissions-Policy"),
    "camera=(), microphone=(), geolocation=()",
  );
  assert.equal(
    response.headers.get("strict-transport-security"),
    "max-age=31536000; includeSubDomains",
  );
  if (isApi) {
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
}

describe("shared Thyreos relay", () => {
  it("sets security headers and CSP on API and static responses", async () => {
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        throw new Error("fetch should not run for health");
      },
      connectTcp: async () => {
        throw new Error("tcp should not run for health");
      },
    });
    const api = await handle(request("/api/health"), {});
    assert.equal(api.status, 200);
    assertSecurityHeaders(api, { isApi: true });
    const body = await api.json();
    assert.equal(body.ok, true);
    assert.equal(body.chainId, PINNED_CHAIN_ID);

    const staticResp = withSecurityHeaders(
      new Response("<html></html>", { headers: { "content-type": "text/html" } }),
      { isApi: false },
    );
    assertSecurityHeaders(staticResp, { isApi: false });
    assert.equal(staticResp.headers.get("Cache-Control"), null);
  });

  it("rejects bad hex, bad lengths, and client-supplied host or url with 400", async () => {
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        throw new Error("fetch should not run for bad input");
      },
      connectTcp: async () => {
        throw new Error("tcp should not run for bad input");
      },
    });

    const drip = await handle(
      request("/api/faucet/drip", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://relay.test" },
        body: JSON.stringify({ address: "not-hex" }),
      }),
      {},
    );
    assert.equal(drip.status, 400);

    const shortKey = await handle(
      request("/api/thyreos/anchor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          publicKey: "aa",
          handshakeSignature: "bb",
          challengeNonce: "cc",
          commitment: "dd",
          anchorSignature: "ee",
          nonce: -1,
        }),
      }),
      {},
    );
    assert.equal(shortKey.status, 400);
    const shortBody = await shortKey.json();
    assert.equal(shortBody.ok, false);

    const hostBody = await handle(
      request("/api/faucet/drip", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://relay.test" },
        body: JSON.stringify({
          address: ADDRESS,
          host: "evil.example",
          url: "https://evil.example/drip",
        }),
      }),
      {},
    );
    assert.equal(hostBody.status, 400);

    const targetBody = await handle(
      request("/api/thyreos/anchor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          publicKey: "11".repeat(2592),
          handshakeSignature: "22".repeat(4627),
          challengeNonce: "44".repeat(32),
          commitment: "55".repeat(32),
          anchorSignature: "33".repeat(4627),
          nonce: 0,
          target: "evil.example",
          node: "evil.example:1",
        }),
      }),
      {},
    );
    assert.equal(targetBody.status, 400);

    const badBalance = await handle(request("/api/thyreos/balance/not-hex"), {});
    assert.equal(badBalance.status, 400);
  });

  it("uses only fixed upstream targets", async () => {
    const fetchCalls = [];
    const tcpCalls = [];
    const handle = createThyreosRelayHandler({
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url: String(url), body: init?.body });
        if (String(url) === FAUCET_DRIP_URL) {
          return jsonResponse({ ok: true, tx: TX });
        }
        return jsonResponse({
          chainId: PINNED_CHAIN_ID,
          networkId: 19741,
          height: 1,
        });
      },
      connectTcp: async (address, options) => {
        tcpCalls.push({ address, options });
        return createMockSocket((line) => {
          if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
          if (line.startsWith("BLOCKAT ")) {
            const blockLine = "BLOCK 1";
            let total = 0;
            let header = "";
            for (let i = 0; i < 4; i += 1) {
              header = `FRAME 2 ${total}`;
              total = header.length + 1 + blockLine.length + 1;
            }
            header = `FRAME 2 ${total}`;
            return `${header}\n${blockLine}`;
          }
          return "ERR unknown";
        });
      },
    });

    const drip = await handle(
      request("/api/faucet/drip", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://relay.test" },
        body: JSON.stringify({ address: ADDRESS }),
      }),
      {},
    );
    assert.equal(drip.status, 200);
    assert.equal(fetchCalls[0].url, FAUCET_DRIP_URL);
    assert.equal(JSON.parse(fetchCalls[0].body).address, ADDRESS);

    const height = await handle(request("/api/thyreos/height"), {});
    assert.equal(height.status, 200);
    assert.equal(fetchCalls[1].url, `${TESTNET_HTTP_BASE}/v1/height`);

    const block = await handle(request("/api/thyreos/block/1"), {});
    assert.equal(block.status, 200);
    const blockBody = await block.json();
    assert.equal(blockBody.ok, true);
    assert.equal(blockBody.block, "BLOCK 1");
    assert.equal(tcpCalls.length, 1);
    assert.deepEqual(tcpCalls[0].address, PINNED_TCP);
    assert.equal(tcpCalls[0].options.secureTransport, "off");
    assert.equal(TESTNET_TCP_HOST, "5.222.133.241");
    assert.equal(TESTNET_TCP_PORT, 19741);
  });

  it("refuses a TCP CHAIN reply whose chain id is not pinned", async () => {
    const handle = createThyreosRelayHandler({
      connectTcp: async () =>
        createMockSocket((line) => {
          if (line === "CHAIN") return `CHAIN ${"11".repeat(32)}`;
          return "ERR unexpected";
        }),
    });
    const response = await handle(request("/api/thyreos/block/1"), {});
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.match(body.error, /chain id does not match/);
  });

  it("rate limits through a mocked RELAY_RATE_LIMITER binding and the in-isolate fallback", async () => {
    const keys = [];
    const bound = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ height: 1 }),
    });
    const denied = await bound(edgeRequest("/api/health", { headers: { "CF-Connecting-IP": "203.0.113.9" } }), {
      IP_HASH_SALT: TEST_IP_HASH_SALT,
      RELAY_RATE_LIMITER: {
        async limit({ key }) {
          keys.push(key);
          return { success: false };
        },
      },
    });
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get("Retry-After"), "60");
    assert.deepEqual(keys, [`${await expectedIpHash("203.0.113.9")}:health`]);
    const deniedBody = await denied.json();
    assert.equal(deniedBody.ok, false);

    const fallback = createThyreosRelayHandler({
      fallbackRateLimit: { limit: 2, periodMs: 60_000 },
    });
    const headers = { "CF-Connecting-IP": "198.51.100.7" };
    const fallbackEnv = { IP_HASH_SALT: TEST_IP_HASH_SALT };
    const first = await fallback(edgeRequest("/api/health", { headers }), fallbackEnv);
    const second = await fallback(edgeRequest("/api/health", { headers }), fallbackEnv);
    const third = await fallback(edgeRequest("/api/health", { headers }), fallbackEnv);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.ok(third.headers.get("Retry-After"));
  });

  it("refuses the legacy POST /api/thyreos/anchor route without opening TCP", async () => {
    const publicKey = "11".repeat(2592);
    const handshakeSignature = "22".repeat(4627);
    const anchorSignature = "33".repeat(4627);
    const payload = {
      publicKey,
      handshakeSignature,
      challengeNonce: "44".repeat(32),
      commitment: "55".repeat(32),
      anchorSignature,
      nonce: 0,
    };

    let tcpCalls = 0;
    const handle = createThyreosRelayHandler({
      connectTcp: async () => {
        tcpCalls += 1;
        throw new Error("tcp should not run for the disabled anchor route");
      },
    });
    const refused = await handle(
      request("/api/thyreos/anchor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      {},
    );
    assert.equal(refused.status, 400);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.ok, false);
    assert.equal(refusedBody.code, "session_required");
    assert.match(refusedBody.error, /\/api\/thyreos\/session/);
    assert.equal(tcpCalls, 0);
  });

  it("uses the configured fallback limit from env and defaults to 1200 per 60 seconds", async () => {
    const configured = createThyreosRelayHandler({});
    const headers = { "CF-Connecting-IP": "203.0.113.44" };
    const env = { IP_HASH_SALT: TEST_IP_HASH_SALT, RELAY_RATE_LIMIT: "2", RELAY_RATE_PERIOD_MS: "60000" };
    const first = await configured(edgeRequest("/api/health", { headers }), env);
    const second = await configured(edgeRequest("/api/health", { headers }), env);
    const third = await configured(edgeRequest("/api/health", { headers }), env);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);

    const defaults = createThyreosRelayHandler({});
    const ok = await defaults(edgeRequest("/api/health", { headers: { "CF-Connecting-IP": "203.0.113.45" } }), {
      IP_HASH_SALT: TEST_IP_HASH_SALT,
    });
    assert.equal(ok.status, 200);
    const { resolveRateLimitConfig } = await import("../shared/thyreos-client/relay.mjs");
    assert.deepEqual(resolveRateLimitConfig({}, undefined), { limit: 1200, periodMs: 60000 });
    assert.deepEqual(resolveRateLimitConfig({ RELAY_RATE_LIMIT: "1200", RELAY_RATE_PERIOD_MS: "60000" }), {
      limit: 1200,
      periodMs: 60000,
    });
  });
});
