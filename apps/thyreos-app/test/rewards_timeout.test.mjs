import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  REWARDS_REQUEST_TIMEOUT_MS,
  REWARDS_OFFLINE_MESSAGE,
  createRewardsClient,
} from "../src/rewardsClient.mjs";
import {
  REWARDS_UPSTREAM_TIMEOUT_MS,
  handleRewardsRequest,
} from "../src/rewardsRelay.mjs";

const OFFLINE = "Can't reach the rewards service right now. Try again in a minute.";

async function stallServer(mode, match = () => true) {
  const sockets = new Set();
  const pending = [];
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    if (!match(req.url)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    hits += 1;
    pending.push(res);
    if (mode === "stall") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":true,');
    }
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + server.address().port,
    hits: () => hits,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function within(promise, ms = 5000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Request did not time out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function envFor(base) {
  return {
    REWARDS_ENABLED: "true",
    REWARDS_API_BASE: base,
    REWARDS_ALLOW_LOCALHOST_HTTP: "true",
    REWARDS_APP_SECRET: "local-test-secret",
  };
}

describe("rewards request timeouts", () => {
  it("gives the Worker a shorter timeout than the browser", () => {
    assert.equal(REWARDS_UPSTREAM_TIMEOUT_MS, 8000);
    assert.equal(REWARDS_REQUEST_TIMEOUT_MS, 12000);
    assert.ok(REWARDS_UPSTREAM_TIMEOUT_MS < REWARDS_REQUEST_TIMEOUT_MS);
    assert.equal(REWARDS_OFFLINE_MESSAGE, OFFLINE);
  });

  for (const mode of ["never", "stall"]) {
    const label = mode === "never" ? "never replies" : "stalls mid-body";

    it("browser times out when the server " + label, async () => {
      const server = await stallServer(mode);
      try {
        let signals = [];
        const client = createRewardsClient({
          timeoutMs: 700,
          fetchImpl: (path, init) => {
            signals.push(init?.signal);
            return fetch(server.base + path, init);
          },
        });
        client.setSessionToken("test-session");
        const calls = [
          () => client.getStatus(),
          () => client.getRules(),
          () => client.getBuilder(),
          () => client.createChallenge({ purpose: "session" }),
          () => client.completeChallenge("ch_1", {}),
          () => client.reserveAction({}),
          () => client.reportSubmission("act_1", "aa"),
          () => client.getAction("act_1"),
          () => client.submitEvidence("act_1", {}),
        ];
        await within(Promise.all(calls.map((call) =>
          assert.rejects(call, (err) => {
            assert.equal(err.code, "rewards_timeout");
            assert.equal(err.message, OFFLINE);
            return true;
          }),
        )));
        assert.equal(server.hits(), calls.length);
        assert.equal(signals.every((s) => s?.aborted), true);
      } finally {
        await server.close();
      }
    });

    it("Worker times out when the upstream server " + label, async () => {
      const server = await stallServer(mode);
      try {
        const response = await within(handleRewardsRequest(
          new Request("http://localhost/api/rewards/rules"),
          envFor(server.base),
          fetch,
          { timeoutMs: 700 },
        ));
        assert.equal(response.status, 504);
        const body = await response.json();
        assert.equal(body.code, "rewards_timeout");
        assert.match(body.error, /timed out/);
        assert.equal(server.hits(), 1);

        const client = createRewardsClient({
          timeoutMs: 3000,
          fetchImpl: (path, init) =>
            handleRewardsRequest(new Request("http://localhost" + path, init), envFor(server.base), fetch, {
              timeoutMs: 700,
            }),
        });
        await assert.rejects(within(client.getRules()), (err) => {
          assert.equal(err.code, "rewards_timeout");
          assert.equal(err.message, OFFLINE);
          return true;
        });
      } finally {
        await server.close();
      }
    });
  }

  it("ignores a late reservation response even if fetch ignores the abort signal", async () => {
    let release;
    const client = createRewardsClient({
      timeoutMs: 50,
      fetchImpl: () => new Promise((resolve) => { release = resolve; }),
    });
    client.setSessionToken("test-session");
    const pending = client.reserveAction({});
    await assert.rejects(within(pending), (err) => err.code === "rewards_timeout");
    release(new Response(JSON.stringify({ actionId: "late", status: "reserved" }), { status: 201 }));
    await assert.rejects(pending, (err) => err.code === "rewards_timeout");
  });

  it("maps a Worker connection failure to the offline message but preserves service errors", async () => {
    const unreachable = createRewardsClient({
      fetchImpl: (path, init) => handleRewardsRequest(
        new Request("http://localhost" + path, init),
        envFor("http://127.0.0.1:1"),
        async () => { throw new TypeError("fetch failed"); },
      ),
    });
    await assert.rejects(unreachable.getRules(), (err) => err.message === OFFLINE && err.rewardsTransport === true);

    for (const message of ["Rewards signer is busy.", "Failed to fetch"]) {
      const client = createRewardsClient({
        fetchImpl: (path, init) => handleRewardsRequest(
          new Request("http://localhost" + path, init),
          envFor("http://127.0.0.1:1"),
          async () => new Response(
            JSON.stringify({ error: { code: "rewards_timeout", message } }),
            { status: 504, headers: { "X-Thyreos-Rewards-Failure": "timeout" } },
          ),
        ),
      });
      await assert.rejects(client.getRules(), (err) => {
        assert.equal(err.message, message);
        assert.notEqual(err.rewardsTransport, true);
        return true;
      });
    }
  });
});
