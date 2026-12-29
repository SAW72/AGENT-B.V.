import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAppServer, assertLoopbackHost } from "../server.mjs";
import { FAUCET_DRIP_URL, PINNED_CHAIN_ID, TESTNET_HTTP_BASE } from "../shared/thyreos-client/version.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function withServer(opts, fn) {
  const server = createAppServer({ host: "127.0.0.1", port: 0, ...opts });
  const port = await listen(server);
  try {
    await fn(port);
  } finally {
    await close(server);
  }
}

describe("loopback helper server", () => {
  it("refuses to bind anywhere except loopback", () => {
    assert.throws(() => assertLoopbackHost("0.0.0.0"), /127\.0\.0\.1 or ::1/);
    assert.throws(() => createAppServer({ host: "0.0.0.0" }), /127\.0\.0\.1 or ::1/);
    assert.throws(() => createAppServer({ host: "localhost" }), /127\.0\.0\.1 or ::1/);
    assert.equal(assertLoopbackHost("127.0.0.1"), "127.0.0.1");
    assert.equal(assertLoopbackHost("::1"), "::1");
  });

  it("rejects bad faucet and anchor input", async () => {
    await withServer(
      {
        fetchImpl: async () => {
          throw new Error("fetch should not run for bad input");
        },
        connectTcp: async () => {
          throw new Error("tcp should not run for bad input");
        },
      },
      async (port) => {
        const drip = await fetch(`http://127.0.0.1:${port}/api/faucet/drip`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: "not-hex" }),
        });
        assert.equal(drip.status, 400);

        const anchor = await fetch(`http://127.0.0.1:${port}/api/thyreos/anchor`, {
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
        });
        assert.equal(anchor.status, 400);
        const body = await anchor.json();
        assert.equal(body.ok, false);
      },
    );
  });

  it("ignores client-supplied hosts and always uses fixed testnet targets", async () => {
    const seen = [];
    await withServer(
      {
        fetchImpl: async (url, init) => {
          seen.push({ url: String(url), body: init?.body });
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({ ok: true, tx: "11".repeat(32) });
            },
          };
        },
      },
      async (port) => {
        const address = "ab".repeat(32);
        const response = await fetch(`http://127.0.0.1:${port}/api/faucet/drip`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            address,
            url: "https://evil.example/drip",
            host: "evil.example",
          }),
        });
        assert.equal(response.status, 200);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].url, FAUCET_DRIP_URL);
        assert.equal(JSON.parse(seen[0].body).address, address);
        assert.equal(JSON.parse(seen[0].body).url, undefined);

        const heightSeen = [];
        // second server not needed: height uses TESTNET_HTTP_BASE
        void heightSeen;
        void TESTNET_HTTP_BASE;
      },
    );

    const heightUrls = [];
    await withServer(
      {
        fetchImpl: async (url) => {
          heightUrls.push(String(url));
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                chainId: PINNED_CHAIN_ID,
                networkId: 19741,
                height: 1,
              });
            },
          };
        },
      },
      async (port) => {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/thyreos/height?url=https://evil.example`,
        );
        assert.equal(response.status, 200);
        assert.deepEqual(heightUrls, [`${TESTNET_HTTP_BASE}/v1/height`]);
      },
    );
  });

  it("returns mocked faucet and anchor error responses", async () => {
    await withServer(
      {
        fetchImpl: async () => ({
          ok: false,
          status: 429,
          async text() {
            return JSON.stringify({ ok: false, error: "rate limited" });
          },
        }),
      },
      async (port) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/faucet/drip`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: "ab".repeat(32) }),
        });
        assert.equal(response.status, 429);
        const body = await response.json();
        assert.equal(body.error, "rate limited");
      },
    );

    const publicKey = "11".repeat(2592);
    const handshakeSignature = "22".repeat(4627);
    const anchorSignature = "33".repeat(4627);
    await withServer(
      {
        connectTcp: async () => {
          const listeners = { data: [], close: [], error: [] };
          const socket = {
            write(line) {
              const text = String(line);
              let reply = "ERR unknown\n";
              if (text.startsWith("CHAIN")) reply = `CHAIN ${PINNED_CHAIN_ID}\n`;
              else if (text.startsWith("AUTH")) reply = "REJECT auth\n";
              queueMicrotask(() => {
                for (const fn of listeners.data) fn(Buffer.from(reply));
              });
            },
            on(event, fn) {
              listeners[event]?.push(fn);
            },
            off(event, fn) {
              listeners[event] = (listeners[event] || []).filter((item) => item !== fn);
            },
            end() {},
            destroy() {},
          };
          return socket;
        },
      },
      async (port) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/thyreos/anchor`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            publicKey,
            handshakeSignature,
            challengeNonce: "44".repeat(32),
            commitment: "55".repeat(32),
            anchorSignature,
            nonce: 0,
          }),
        });
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.ok, false);
        assert.match(body.error, /REJECT auth/);
      },
    );
  });

  it("serves health on loopback", async () => {
    await withServer({}, async (port) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.chainId, PINNED_CHAIN_ID);
    });
  });
});
