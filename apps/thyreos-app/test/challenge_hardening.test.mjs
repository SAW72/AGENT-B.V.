import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createThyreosRelayHandler } from "../shared/thyreos-client/relay.mjs";

function challengeRequest(url, { origin, ip } = {}) {
  const headers = {};
  if (origin) headers.Origin = origin;
  if (ip) headers["CF-Connecting-IP"] = ip;
  const req = new Request(url, { method: "GET", headers });
  if (ip) Object.defineProperty(req, "cf", { value: { colo: "TEST" } });
  return req;
}

function anchorRequest(url) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      publicKey: "11".repeat(2592),
      handshakeSignature: "22".repeat(4627),
      challengeNonce: "44".repeat(32),
      commitment: "55".repeat(32),
      anchorSignature: "33".repeat(4627),
      nonce: 0,
    }),
  });
}

describe("disabled challenge and anchor routes", () => {
  it("returns 400 session_required for GET challenge and never opens a node connection", async () => {
    let tcpCalls = 0;
    const handle = createThyreosRelayHandler({
      connectTcp: async () => {
        tcpCalls += 1;
        throw new Error("disabled challenge must not open TCP");
      },
    });
    const missing = await handle(challengeRequest("https://relay.test/api/thyreos/challenge"), {});
    const foreign = await handle(
      challengeRequest("https://relay.test/api/thyreos/challenge", { origin: "https://evil.test" }),
      {},
    );
    const allowed = await handle(
      challengeRequest("https://relay.test/api/thyreos/challenge", {
        origin: "https://relay.test",
        ip: "198.51.100.50",
      }),
      {},
    );
    for (const response of [missing, foreign, allowed]) {
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.code, "session_required");
      assert.equal(body.challenge, undefined);
      assert.match(body.error, /\/api\/thyreos\/session/);
    }
    assert.equal(tcpCalls, 0);
  });

  it("keeps POST /api/thyreos/anchor disabled with 400 session_required and no TCP", async () => {
    let tcpCalls = 0;
    const handle = createThyreosRelayHandler({
      connectTcp: async () => {
        tcpCalls += 1;
        throw new Error("disabled anchor must not open TCP");
      },
    });
    const response = await handle(anchorRequest("https://relay.test/api/thyreos/anchor"), {});
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.code, "session_required");
    assert.match(body.error, /\/api\/thyreos\/session/);
    assert.equal(tcpCalls, 0);
  });
});
