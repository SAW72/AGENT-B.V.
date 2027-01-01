import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createThyreosRelayHandler } from "../shared/thyreos-client/relay.mjs";

const ADDRESS = "ab".repeat(32);

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

function dripRequest(url, { origin, ip, address = ADDRESS } = {}) {
  const headers = { "content-type": "application/json" };
  if (origin) headers.Origin = origin;
  if (ip) headers["CF-Connecting-IP"] = ip;
  const req = new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ address }),
  });
  if (ip) Object.defineProperty(req, "cf", { value: { colo: "TEST" } });
  return req;
}

describe("faucet relay hardening", () => {
  it("rejects a missing or foreign Origin with 403", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        return jsonResponse({ ok: true });
      },
    });
    const missing = await handle(dripRequest("https://relay.test/api/faucet/drip"), {});
    const foreign = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://evil.test" }),
      {},
    );
    assert.equal(missing.status, 403);
    assert.equal(foreign.status, 403);
    assert.equal((await missing.json()).ok, false);
    assert.equal(fetches, 0);
  });

  it("rejects a second drip for the same address from a different IP within 24 hours", async () => {
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const first = await handle(
      dripRequest("https://relay.test/api/faucet/drip", {
        origin: "https://relay.test",
        ip: "198.51.100.10",
      }),
      {},
    );
    const second = await handle(
      dripRequest("https://relay.test/api/faucet/drip", {
        origin: "https://relay.test",
        ip: "203.0.113.20",
      }),
      {},
    );
    assert.equal(first.status, 200);
    assert.equal(second.status, 429);
    const body = await second.json();
    assert.match(body.error, /already received a drip/);
  });

  it("fails closed with 503 when FAUCET_RATE_LIMITER is missing in production", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        return jsonResponse({ ok: true });
      },
    });
    const response = await handle(
      dripRequest("https://agentbv.thyreos.dev/api/faucet/drip", {
        origin: "https://agentbv.thyreos.dev",
        ip: "198.51.100.40",
      }),
      {},
    );
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ok, false);
    assert.equal(fetches, 0);
  });
});
