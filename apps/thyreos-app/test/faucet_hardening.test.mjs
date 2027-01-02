import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createThyreosRelayHandler, ThyreosSessionGate } from "../shared/thyreos-client/relay.mjs";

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
      { IP_HASH_SALT: "test-salt-not-a-secret" },
    );
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ok, false);
    assert.equal(fetches, 0);
  });

  it("does not evict an unexpired faucet address after more than 4096 other addresses", async () => {
    const victim = "11".repeat(32);
    function hexAddress(n) {
      return n.toString(16).padStart(64, "0");
    }
    const gate = new ThyreosSessionGate({}, {});
    async function reserve(address) {
      return gate.fetch(
        new Request("https://thyreos-session-gate/faucet/reserve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address }),
        }),
      );
    }
    const first = await reserve(victim);
    assert.equal(first.status, 200);
    for (let i = 1; i <= 4097; i += 1) {
      const response = await reserve(hexAddress(i));
      assert.equal(response.status, 200, String(i));
    }
    const again = await reserve(victim);
    assert.equal(again.status, 429);

    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        return jsonResponse({ ok: true });
      },
    });
    const env = {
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
            fetch(url, init) {
              return gate.fetch(new Request(url, init));
            },
          };
        },
      },
    };
    const victimAgain = await handle(
      dripRequest("https://relay.test/api/faucet/drip", {
        origin: "https://relay.test",
        address: victim,
      }),
      env,
    );
    assert.equal(victimAgain.status, 429);
    assert.equal(fetches, 0);

    const local = createThyreosRelayHandler({
      fetchImpl: async () => jsonResponse({ ok: true }),
    });
    const localEnv = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    const localFirst = await local(
      dripRequest("https://relay.test/api/faucet/drip", {
        origin: "https://relay.test",
        address: victim,
      }),
      localEnv,
    );
    assert.equal(localFirst.status, 200);
    for (let i = 1; i <= 4097; i += 1) {
      const response = await local(
        dripRequest("https://relay.test/api/faucet/drip", {
          origin: "https://relay.test",
          address: hexAddress(i + 5000),
        }),
        localEnv,
      );
      assert.equal(response.status, 200, String(i));
    }
    const localAgain = await local(
      dripRequest("https://relay.test/api/faucet/drip", {
        origin: "https://relay.test",
        address: victim,
      }),
      localEnv,
    );
    assert.equal(localAgain.status, 429);
  });

  it("lets only one parallel drip for the same address reach upstream", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return jsonResponse({ ok: true });
      },
    });
    const env = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    const responses = await Promise.all([
      handle(dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }), env),
      handle(dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }), env),
      handle(dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }), env),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    assert.equal(fetches, 1);
    assert.deepEqual(statuses, [200, 429, 429]);
  });

  it("releases a faucet reservation after an upstream 500 so a retry can succeed", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        if (fetches === 1) return jsonResponse({ ok: false, error: "upstream" }, 500);
        return jsonResponse({ ok: true });
      },
    });
    const env = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    const first = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(first.status, 500);
    const retry = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(retry.status, 200);
    assert.equal(fetches, 2);
  });

  it("releases a faucet reservation after an upstream 429 so a retry can succeed", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        if (fetches === 1) return jsonResponse({ ok: false, error: "upstream" }, 429);
        return jsonResponse({ ok: true });
      },
    });
    const env = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    const first = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(first.status, 429);
    const retry = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(retry.status, 200);
    assert.equal(fetches, 2);
  });

  it("releases a faucet reservation after an upstream 200 with ok false so a retry can succeed", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        if (fetches === 1) return jsonResponse({ ok: false, error: "upstream" }, 200);
        return jsonResponse({ ok: true });
      },
    });
    const env = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    const first = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(first.status, 200);
    assert.equal((await first.json()).ok, false);
    const retry = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(retry.status, 200);
    assert.equal(fetches, 2);
  });

  it("keeps a faucet reservation after an upstream 201 with ok true so a second drip is refused", async () => {
    let fetches = 0;
    const handle = createThyreosRelayHandler({
      fetchImpl: async () => {
        fetches += 1;
        return jsonResponse({ ok: true }, 201);
      },
    });
    const env = {
      FAUCET_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    const first = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(first.status, 201);
    assert.equal((await first.json()).ok, true);
    const second = await handle(
      dripRequest("https://relay.test/api/faucet/drip", { origin: "https://relay.test" }),
      env,
    );
    assert.equal(second.status, 429);
    assert.equal(fetches, 1);
  });
});
