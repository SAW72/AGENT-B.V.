import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { describe, it } from "node:test";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "../shared/thyreos-client/version.mjs";
import { createThrowawayWallet, wipeWallet } from "../shared/thyreos-client/wallet.mjs";
import { handleRewardsRequest, signRewardsRequest } from "../src/rewardsRelay.mjs";
import {
  REWARDS_DISCLAIMER,
  REWARDS_SIGN_CONTEXT,
  capReachedPartialChoice,
  createRewardsClient,
  expectedChallengeDomain,
  formatRewardAmount,
  formatRewardState,
  signAgentEvidence,
  signRewardsChallenge,
} from "../src/rewardsClient.mjs";

const SECRET = "agent-bv-test-rewards-secret-32b";
const DISCLAIMER =
  "Testnet only. These tokens have no monetary value. No conversion to a future mainnet token is promised.";

function sha256Hex(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex");
}

function request(path, init = {}) {
  return new Request(`https://agentbv.test${path}`, init);
}

function startMockRewards({ expireChallenge = false } = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const method = String(req.method || "GET").toUpperCase();
    const pathAndQuery = req.url || "/";
    const app = String(req.headers["x-rewards-app"] || "");
    const timestamp = String(req.headers["x-rewards-timestamp"] || "");
    const nonce = String(req.headers["x-rewards-nonce"] || "");
    const signature = String(req.headers["x-rewards-signature"] || "");
    const idempotencyKey = String(req.headers["idempotency-key"] || "");
    const builderSession = String(req.headers["x-builder-session"] || "");
    const canonical = [
      "thyreos-rewards/api/v1",
      app,
      method,
      pathAndQuery,
      timestamp,
      nonce,
      idempotencyKey,
      sha256Hex(builderSession),
      sha256Hex(method === "GET" ? "" : rawBody),
    ].join("\n");
    const expected = createHmac("sha256", SECRET).update(canonical).digest("hex");
    calls.push({ method, pathAndQuery, rawBody, builderSession, signatureOk: expected === signature });
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    if (expected !== signature || app !== "agent-bv") {
      send(401, { error: { code: "unauthorized", message: "bad signature", retryable: false } });
      return;
    }
    if (method === "GET" && pathAndQuery === "/v1/rules") {
      send(200, {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        disclaimer: DISCLAIMER,
        rewards: [{ rule: "A1", manual: "2000", agent: "4000" }],
      });
      return;
    }
    if (method === "POST" && pathAndQuery === "/v1/challenges") {
      const body = JSON.parse(rawBody || "{}");
      const message = JSON.stringify({
        app: "agent-bv",
        builderId: "bld_000001",
        chainId: PINNED_CHAIN_ID,
        challengeId: "ch_000001",
        domain: expectedChallengeDomain(body.purpose || "session"),
        expiresAt: "2026-12-29T21:05:00.000Z",
        networkId: PINNED_NETWORK_ID,
        nonce: "b3".repeat(32),
        payoutWallet: "bb".repeat(32),
        purpose: body.purpose || "session",
        targetAddress: "bb".repeat(32),
      });
      send(201, {
        challengeId: "ch_000001",
        message,
        context: REWARDS_SIGN_CONTEXT,
        expiresAt: "2026-12-29T21:05:00.000Z",
      });
      return;
    }
    if (method === "POST" && pathAndQuery === "/v1/challenges/ch_000001/complete") {
      if (expireChallenge) {
        send(404, { error: { code: "not_found", message: "missing", retryable: false } });
        return;
      }
      const body = JSON.parse(rawBody || "{}");
      if (Array.isArray(body.proofs) && body.proofs.length === 2) {
        send(200, {
          purpose: builderSession ? "register_agent" : "link_wallet",
          builderId: "bld_000001",
          agentId: "agt_000001",
          agentAddress: "cc".repeat(32),
          wallet: "aa".repeat(32),
          linkedWalletCount: 2,
        });
        return;
      }
      send(200, {
        purpose: "session",
        builderId: "bld_000001",
        sessionToken: "sess_" + "ab".repeat(24),
        expiresAt: "2026-12-29T22:00:00.000Z",
      });
      return;
    }
    if (method === "GET" && pathAndQuery === "/v1/builder") {
      send(200, {
        builderId: "bld_000001",
        allowance: {
          routineRemaining24h: "13000",
          seasonRemaining: "298000",
        },
        capReached: false,
        recentActions: [],
        disclaimer: DISCLAIMER,
      });
      return;
    }
    if (method === "POST" && pathAndQuery === "/v1/actions") {
      const body = JSON.parse(rawBody || "{}");
      if (body.networkId !== PINNED_NETWORK_ID || body.chainId !== PINNED_CHAIN_ID || body.actionType !== "stamp") {
        send(400, { error: { code: "wrong_network", message: "bad action", retryable: false } });
        return;
      }
      if (body.acceptPartial == null && body.details?.botId === "cap-bot") {
        send(409, {
          error: {
            code: "cap_reached",
            message: "Only part of this reward fits under the current limit.",
            retryable: false,
            details: {
              requestedAmount: "1000",
              availableAmount: "500",
              limit: "routinePer24h",
              nextAvailableAt: "2026-12-30T20:00:00.000Z",
              options: ["accept_partial", "skip"],
            },
          },
        });
        return;
      }
      send(201, {
        actionId: "act_000001",
        status: "reserved",
        commitment: "9e26f32ec9d1e758772b5da813b70258c68856c48bc76602da82ef7cfaa04a75",
        stamp: {
          botId: body.details?.botId || "builder-bot-1",
          fingerprint: "602de00ab71a7f6acda84bfe700b2877e85d6bb59f362b204f5ad2ee06c2604f",
        },
        agentTask: body.agentId ? { taskId: "task_000001", nonce: "99".repeat(32) } : null,
        rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: body.acceptPartial || "2000", status: "reserved" }],
        disclaimer: DISCLAIMER,
        bindingRecord: { builderId: "bld_000001" },
      });
      return;
    }
    if (method === "POST" && pathAndQuery === "/v1/actions/act_000001/submission") {
      send(202, {
        actionId: "act_000001",
        status: "pending",
        tx: "88".repeat(32),
        rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "pending" }],
        disclaimer: DISCLAIMER,
      });
      return;
    }
    if (method === "GET" && pathAndQuery === "/v1/actions/act_000001") {
      send(200, {
        actionId: "act_000001",
        status: "paid",
        rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "paid" }],
        disclaimer: DISCLAIMER,
      });
      return;
    }
    if (method === "POST" && pathAndQuery === "/v1/actions/act_000001/evidence") {
      send(202, {
        actionId: "act_000001",
        status: "pending",
        rewards: [{ rewardId: "rwd_000001", rule: "A2", amount: "2000", status: "pending" }],
        disclaimer: DISCLAIMER,
      });
      return;
    }
    send(404, { error: { code: "not_found", message: "missing", retryable: false } });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, calls });
    });
  });
}

describe("optional Agent BV rewards wiring", () => {
  it("keeps rewards off by default and serves only the status route", async () => {
    const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    assert.match(wrangler, /"REWARDS_ENABLED": "false"/);
    assert.match(wrangler, /"REWARDS_API_BASE": ""/);
    assert.match(wrangler, /"REWARDS_ALLOW_LOCALHOST_HTTP": "false"/);
    assert.match(wrangler, /"FAUCET_RATE_LIMITER"/);
    assert.match(wrangler, /"SESSION_RATE_LIMITER"/);
    assert.match(wrangler, /"SESSION_GATE"/);
    assert.equal(wrangler.includes("REWARDS_APP_SECRET"), false);

    const status = await handleRewardsRequest(request("/api/rewards/status"), {
      REWARDS_ENABLED: "false",
      REWARDS_API_BASE: "",
    });
    assert.equal(status.status, 200);
    const statusBody = await status.json();
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.enabled, false);
    assert.equal(statusBody.disclaimer, DISCLAIMER);
    assert.equal(REWARDS_DISCLAIMER, DISCLAIMER);

    for (const path of [
      "/api/rewards/rules",
      "/api/rewards/builder",
      "/api/rewards/challenges",
      "/api/rewards/actions",
    ]) {
      const method = path.endsWith("challenges") || path.endsWith("actions") ? "POST" : "GET";
      const response = await handleRewardsRequest(
        request(path, {
          method,
          headers: { "content-type": "application/json" },
          body: method === "POST" ? "{}" : undefined,
        }),
        { REWARDS_ENABLED: "false" },
      );
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.enabled, false);
      assert.equal(body.code, "rewards_disabled");
    }
  });

  it("signs challenge messages with context thyreos/rewards/v1 and displays whole test tokens", () => {
    const wallet = createThrowawayWallet();
    try {
      const message = JSON.stringify({
        app: "agent-bv",
        domain: "thyreos/rewards/session/v1",
        purpose: "session",
      });
      const proof = signRewardsChallenge(wallet, message, "session");
      const ok = ml_dsa87.verify(
        hexToBytes(proof.signature),
        new TextEncoder().encode(message),
        wallet.publicKey,
        { context: new TextEncoder().encode("thyreos/rewards/v1") },
      );
      assert.equal(ok, true);
      const wrongContext = ml_dsa87.verify(
        hexToBytes(proof.signature),
        new TextEncoder().encode(message),
        wallet.publicKey,
        { context: new TextEncoder().encode("l1f/tx/v1") },
      );
      assert.equal(wrongContext, false);
      assert.equal(formatRewardAmount("2000"), "2000 test tokens");
      assert.throws(() =>
        signRewardsChallenge(
          wallet,
          JSON.stringify({ domain: "thyreos/rewards/v1", purpose: "session" }),
          "session",
        ),
      );
    } finally {
      wipeWallet(wallet);
    }
  });

  it("proxies enabled rewards through a local mock that checks HMAC-SHA256", async () => {
    const mock = await startMockRewards();
    const env = {
      REWARDS_ENABLED: "true",
      REWARDS_API_BASE: `http://127.0.0.1:${mock.port}`,
      REWARDS_ALLOW_LOCALHOST_HTTP: "true",
      REWARDS_APP_SECRET: SECRET,
    };
    const fetchImpl = async (url, init) => fetch(url, init);
    try {
      const rules = await handleRewardsRequest(request("/api/rewards/rules"), env, fetchImpl);
      assert.equal(rules.status, 200);
      const rulesBody = await rules.json();
      assert.equal(rulesBody.disclaimer, DISCLAIMER);
      assert.equal(rulesBody.rewards[0].manual, "2000");

      const challenge = await handleRewardsRequest(
        request("/api/rewards/challenges", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": "abv-challenge-0001" },
          body: JSON.stringify({ purpose: "session", publicKey: "aa".repeat(2592) }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(challenge.status, 201);
      const challengeBody = await challenge.json();
      assert.equal(challengeBody.context, "thyreos/rewards/v1");
      const parsed = JSON.parse(challengeBody.message);
      assert.equal(parsed.domain, "thyreos/rewards/session/v1");

      const complete = await handleRewardsRequest(
        request("/api/rewards/challenges/ch_000001/complete", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": "abv-complete-00001" },
          body: JSON.stringify({ proofs: [{ publicKey: "aa", signature: "bb" }] }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(complete.status, 200);
      const session = await complete.json();

      const builder = await handleRewardsRequest(
        request("/api/rewards/builder", {
          headers: { "X-Builder-Session": session.sessionToken },
        }),
        env,
        fetchImpl,
      );
      assert.equal(builder.status, 200);
      const builderBody = await builder.json();
      assert.equal(builderBody.allowance.routineRemaining24h, "13000");
      assert.equal(formatRewardAmount(builderBody.allowance.seasonRemaining), "298000 test tokens");

      const reserved = await handleRewardsRequest(
        request("/api/rewards/actions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session.sessionToken,
            "Idempotency-Key": "abv-action-0000001",
          },
          body: JSON.stringify({
            sender: "aa".repeat(32),
            projectId: "project-001",
            details: { botId: "builder-bot-1" },
          }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(reserved.status, 201);
      const reservedBody = await reserved.json();
      assert.equal(reservedBody.rewards[0].amount, "2000");

      const submitted = await handleRewardsRequest(
        request("/api/rewards/actions/act_000001/submission", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session.sessionToken,
            "Idempotency-Key": "abv-submit-0000001",
          },
          body: JSON.stringify({ tx: "88".repeat(32) }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(submitted.status, 202);

      const action = await handleRewardsRequest(
        request("/api/rewards/actions/act_000001", {
          headers: { "X-Builder-Session": session.sessionToken },
        }),
        env,
        fetchImpl,
      );
      assert.equal(action.status, 200);
      assert.equal(mock.calls.every((call) => call.signatureOk), true);

      const signed = await signRewardsRequest({
        secret: SECRET,
        method: "GET",
        pathAndQuery: "/v1/rules",
      });
      assert.equal(signed.signature.length, 64);
    } finally {
      mock.server.close();
    }
  });

  it("handles expired challenges as 404 not_found and 410 expired", async () => {
    const mock = await startMockRewards({ expireChallenge: true });
    const env = {
      REWARDS_ENABLED: "true",
      REWARDS_API_BASE: `http://127.0.0.1:${mock.port}`,
      REWARDS_ALLOW_LOCALHOST_HTTP: "true",
      REWARDS_APP_SECRET: SECRET,
    };
    try {
      const missing = await handleRewardsRequest(
        request("/api/rewards/challenges/ch_000001/complete", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": "abv-expired-000001" },
          body: JSON.stringify({ proofs: [] }),
        }),
        env,
        async (url, init) => fetch(url, init),
      );
      assert.equal(missing.status, 404);

      const gone = await handleRewardsRequest(
        request("/api/rewards/challenges/ch_missing/complete", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": "abv-expired-000002" },
          body: JSON.stringify({ proofs: [] }),
        }),
        env,
        async () =>
          new Response(JSON.stringify({ error: { code: "expired", message: "gone", retryable: false } }), {
            status: 410,
            headers: { "content-type": "application/json" },
          }),
      );
      assert.equal(gone.status, 410);

      const client = createRewardsClient({
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { code: "not_found", message: "missing", retryable: false } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
      });
      await assert.rejects(
        () => client.completeChallenge("ch_000001", { proofs: [] }),
        (err) => err.code === "not_found" && /expired/.test(err.message),
      );
    } finally {
      mock.server.close();
    }
  });

  it("requires HTTPS unless localhost HTTP is explicitly allowed, and rejects 3xx redirects", async () => {
    const blocked = await handleRewardsRequest(request("/api/rewards/rules"), {
      REWARDS_ENABLED: "true",
      REWARDS_API_BASE: "http://127.0.0.1:9",
      REWARDS_APP_SECRET: SECRET,
    });
    assert.equal(blocked.status, 503);
    const blockedBody = await blocked.json();
    assert.match(blockedBody.error, /HTTPS/);

    const redirected = await handleRewardsRequest(
      request("/api/rewards/rules"),
      {
        REWARDS_ENABLED: "true",
        REWARDS_API_BASE: "https://rewards.test",
        REWARDS_APP_SECRET: SECRET,
      },
      async (_url, init) => {
        assert.equal(init.redirect, "manual");
        return new Response(null, { status: 302, headers: { location: "https://evil.test" } });
      },
    );
    assert.equal(redirected.status, 502);

    const opaque = await handleRewardsRequest(
      request("/api/rewards/rules"),
      {
        REWARDS_ENABLED: "true",
        REWARDS_API_BASE: "https://rewards.test",
        REWARDS_APP_SECRET: SECRET,
      },
      async () => ({ type: "opaqueredirect", status: 0, headers: { get() { return null; } }, async text() { return ""; } }),
    );
    assert.equal(opaque.status, 502);
  });

  it("proxies agent registration, partial cap acceptance, rewarded commitment fields, and evidence", async () => {
    const mock = await startMockRewards();
    const env = {
      REWARDS_ENABLED: "true",
      REWARDS_API_BASE: `http://127.0.0.1:${mock.port}`,
      REWARDS_ALLOW_LOCALHOST_HTTP: "true",
      REWARDS_APP_SECRET: SECRET,
    };
    const fetchImpl = async (url, init) => fetch(url, init);
    const session = "sess_" + "ab".repeat(24);
    try {
      const registered = await handleRewardsRequest(
        request("/api/rewards/challenges", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session,
            "Idempotency-Key": "abv-agent-challenge-01",
          },
          body: JSON.stringify({ purpose: "register_agent", publicKey: "aa".repeat(2592) }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(registered.status, 201);
      assert.equal(mock.calls.at(-1).builderSession, session);

      const completed = await handleRewardsRequest(
        request("/api/rewards/challenges/ch_000001/complete", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session,
            "Idempotency-Key": "abv-agent-complete-001",
          },
          body: JSON.stringify({
            proofs: [
              { publicKey: "aa", signature: "bb" },
              { publicKey: "cc", signature: "dd" },
            ],
          }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(completed.status, 200);
      const completedBody = await completed.json();
      assert.equal(completedBody.agentId, "agt_000001");

      const capped = await handleRewardsRequest(
        request("/api/rewards/actions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session,
            "Idempotency-Key": "abv-cap-action-0001",
          },
          body: JSON.stringify({
            sender: "aa".repeat(32),
            projectId: "project-001",
            details: { botId: "cap-bot" },
          }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(capped.status, 409);
      const cappedBody = await capped.json();
      const choice = capReachedPartialChoice({
        code: cappedBody.error.code,
        details: cappedBody.error.details,
        body: cappedBody,
      });
      assert.equal(choice.availableAmount, "500");
      assert.equal(choice.requestedAmount, "1000");

      const reserved = await handleRewardsRequest(
        request("/api/rewards/actions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session,
            "Idempotency-Key": "abv-partial-action-01",
          },
          body: JSON.stringify({
            sender: "aa".repeat(32),
            projectId: "project-001",
            agentId: "agt_000001",
            milestones: ["B3"],
            acceptPartial: "500",
            details: { botId: "builder-bot-1" },
            commitment: "should-not-be-forwarded",
          }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(reserved.status, 201);
      const reservedBody = await reserved.json();
      assert.equal(reservedBody.commitment, "9e26f32ec9d1e758772b5da813b70258c68856c48bc76602da82ef7cfaa04a75");
      assert.equal(reservedBody.stamp.fingerprint, "602de00ab71a7f6acda84bfe700b2877e85d6bb59f362b204f5ad2ee06c2604f");
      assert.equal(reservedBody.agentTask.taskId, "task_000001");
      const forwarded = JSON.parse(mock.calls.at(-1).rawBody);
      assert.equal(forwarded.agentId, "agt_000001");
      assert.deepEqual(forwarded.milestones, ["B3"]);
      assert.equal(forwarded.acceptPartial, "500");
      assert.equal(forwarded.commitment, undefined);

      const evidence = await handleRewardsRequest(
        request("/api/rewards/actions/act_000001/evidence", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Builder-Session": session,
            "Idempotency-Key": "abv-evidence-000001",
          },
          body: JSON.stringify({
            agentEvidence: { taskId: "task_000001" },
            milestoneEvidence: { artifactHash: "34".repeat(32) },
          }),
        }),
        env,
        fetchImpl,
      );
      assert.equal(evidence.status, 202);
    } finally {
      mock.server.close();
    }
  });

  it("anchors the service-returned commitment and keeps the original project fingerprint visible", () => {
    const source = readFileSync(new URL("../src/browserApp.mjs", import.meta.url), "utf8");
    assert.match(source, /submitZeroAmountAnchor\(\{\s*wallet: state\.wallet,\s*commitmentHex: submitted\.receipt\.commitmentHex,/);
    assert.match(source, /commitmentHex = String\(state\.rewardsAction\.commitment\)/);
    assert.match(source, /lookupStamp = state\.rewardsAction\.stamp/);
    assert.match(source, /Project fingerprint:/);
    assert.match(source, /acceptPartial: String\(partial\.availableAmount\)/);
    assert.match(source, /purpose: "register_agent"/);
    assert.match(source, /purpose: "link_wallet"/);
    assert.match(source, /submitEvidence/);
    assert.equal(formatRewardState("review"), "held (review)");
    assert.equal(formatRewardState("held"), "held (review)");
    assert.equal(formatRewardState("rejected"), "rejected");
    const wallet = createThrowawayWallet();
    try {
      const proof = signAgentEvidence(wallet, {
        domain: "thyreos/rewards/agent-evidence/v1",
        actionId: "act_000001",
      });
      assert.equal(proof.publicKey.length, 5184);
      assert.equal(proof.signature.length, 9254);
    } finally {
      wipeWallet(wallet);
    }
  });
});

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe("rewards relay requires the browser's Idempotency-Key", () => {
  const routes = [
    ["/api/rewards/challenges", "/v1/challenges", { purpose: "session" }],
    ["/api/rewards/challenges/ch_000001/complete", "/v1/challenges/ch_000001/complete", { proofs: [] }],
    ["/api/rewards/actions", "/v1/actions", { sender: "aa".repeat(32), projectId: "project", details: {} }],
    ["/api/rewards/actions/act_000001/submission", "/v1/actions/act_000001/submission", { tx: "ab".repeat(32) }],
    ["/api/rewards/actions/act_000001/evidence", "/v1/actions/act_000001/evidence", {}],
  ];
  const env = {
    REWARDS_ENABLED: "true",
    REWARDS_API_BASE: "https://rewards.agentbv.test",
    REWARDS_APP_SECRET: SECRET,
  };

  for (const [path, upstream, body] of routes) {
    it("POST " + path + " forwards the browser's Idempotency-Key", async () => {
      const calls = [];
      const key = "browser-idempotency-key-0001";
      const res = await handleRewardsRequest(request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Builder-Session": "sess_test",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(body),
      }), env, async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      });
      assert.equal(res.status, 200);
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0].url).pathname, upstream);
      assert.equal(calls[0].init.method, "POST");
      assert.equal(new Headers(calls[0].init.headers).get("Idempotency-Key"), key);
    });

    it("POST " + path + " without an Idempotency-Key returns 400 and forwards nothing", async () => {
      for (const missing of [undefined, "", "   "]) {
        let calls = 0;
        const headers = {
          "content-type": "application/json",
          "X-Builder-Session": "sess_test",
        };
        if (missing !== undefined) headers["Idempotency-Key"] = missing;
        const res = await handleRewardsRequest(request(path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }), env, async () => {
          calls += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
        });
        assert.equal(res.status, 400);
        assert.match(res.headers.get("content-type") || "", /application\/json/);
        assert.deepEqual(await res.json(), {
          ok: false,
          code: "idempotency_key_required",
          error: "Idempotency-Key is required.",
        });
        assert.equal(calls, 0);
      }
    });
  }
});
