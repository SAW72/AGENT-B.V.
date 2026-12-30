import test from "node:test";
import assert from "node:assert/strict";

import { PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "../src/constants.mjs";
import { createHttpsSubmitBroadcaster, PINNED_SUBMIT_URL } from "../src/broadcaster.mjs";
import { generateTestnetKeypair } from "../src/crypto.mjs";
import { createTestnetSigner } from "../src/signer.mjs";

function signedTransfer() {
  const keys = generateTestnetKeypair();
  const signer = createTestnetSigner({ publicKey: keys.publicKey, secretKey: keys.secretKey });
  const to = generateTestnetKeypair();
  const recipient = createTestnetSigner({ publicKey: to.publicKey, secretKey: to.secretKey });
  return signer.signTransfer({
    to: recipient.address,
    amount: 7n,
    nonce: 4,
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
  });
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function gateway({ height, submit }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", redirect: init.redirect, body: init.body });
    if (String(url).endsWith("/v1/height")) {
      return height || jsonResponse(200, { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 10 });
    }
    if (String(url) === PINNED_SUBMIT_URL) return submit(init);
    throw new Error("unexpected url " + url);
  };
  return { calls, fetchImpl };
}

test("HTTPS broadcaster is disabled by default and sends nothing", async () => {
  const signed = signedTransfer();
  let calls = 0;
  const b = createHttpsSubmitBroadcaster({
    liveEnabled: false,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("must not fetch");
    },
  });
  await assert.rejects(() => b.submitTransfer(signed), (err) => err.code === "live_payout_disabled");
  assert.equal(calls, 0);
});

test("HTTPS broadcaster posts the stored transfer fields and accepts admitted true with the matching tx", async () => {
  const signed = signedTransfer();
  const g = gateway({
    submit: () => jsonResponse(200, { admitted: true, label: "probabilistic pending", tx: signed.tx }),
  });
  const b = createHttpsSubmitBroadcaster({ fetchImpl: g.fetchImpl, liveEnabled: true });
  const result = await b.submitTransfer(signed);
  assert.equal(result.tx, signed.tx);
  const post = g.calls.find((c) => c.method === "POST");
  assert.equal(post.url, PINNED_SUBMIT_URL);
  assert.equal(post.redirect, "manual");
  const body = JSON.parse(post.body);
  assert.deepEqual(Object.keys(body).sort(), ["amount", "nonce", "signature", "to", "verifyingKey"]);
  assert.equal(body.to, signed.to);
  assert.equal(body.amount, String(signed.amount));
  assert.equal(typeof body.amount, "string");
  assert.equal(body.nonce, signed.nonce);
  assert.equal(typeof body.nonce, "number");
  assert.equal(body.signature, signed.signatureHex);
  assert.equal(body.signature.length, 9254);
  assert.equal(body.verifyingKey, signed.verifyingKeyHex);
  assert.equal(body.verifyingKey.length, 5184);
  assert.equal(signed.payloadHex.length, 240);
});

test("HTTPS broadcaster keeps unclear, redirected, mismatched, and throttled results unadmitted", async () => {
  const signed = signedTransfer();
  const cases = [
    ["redirect", () => new Response("", { status: 302, headers: { location: "https://example.invalid/" } }), "redirect_refused"],
    ["429", () => jsonResponse(429, { error: "slow down" }, { "retry-after": "30" }), "rate_limited"],
    ["cap", () => jsonResponse(200, { admitted: false, reason: "cap" }), "submit_capped"],
    ["admitted false", () => jsonResponse(200, { admitted: false, reason: "rejected" }), "submit_uncertain"],
    ["missing admitted", () => jsonResponse(200, { tx: signed.tx }), "submit_uncertain"],
    ["non 2xx", () => jsonResponse(500, { message: "nope" }), "submit_uncertain"],
    ["wrong tx", () => jsonResponse(200, { admitted: true, tx: "ab".repeat(32) }), "tx_mismatch"],
  ];
  for (const [name, submit, code] of cases) {
    const g = gateway({ submit });
    const b = createHttpsSubmitBroadcaster({ fetchImpl: g.fetchImpl, liveEnabled: true });
    await assert.rejects(() => b.submitTransfer(signed), (err) => err.code === code, name);
  }

  const wrongHeight = gateway({
    height: jsonResponse(200, { networkId: 1, chainId: PINNED_CHAIN_ID, height: 1 }),
    submit: () => {
      throw new Error("must not submit");
    },
  });
  const b = createHttpsSubmitBroadcaster({ fetchImpl: wrongHeight.fetchImpl, liveEnabled: true });
  await assert.rejects(() => b.submitTransfer(signed), (err) => err.code === "wrong_network");
  assert.equal(wrongHeight.calls.some((c) => c.method === "POST"), false);

  assert.throws(
    () => createHttpsSubmitBroadcaster({ submitUrl: "https://example.invalid/v1/submit", liveEnabled: true }),
    (err) => err.code === "wrong_network",
  );
});

test("HTTPS broadcaster treats a timeout as unadmitted", async () => {
  const signed = signedTransfer();
  const b = createHttpsSubmitBroadcaster({
    liveEnabled: true,
    timeoutMs: 20,
    fetchImpl: async (_url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  await assert.rejects(() => b.submitTransfer(signed), (err) => err.code === "submit_timeout");
});

test("HTTPS broadcaster times out a stalled body and refuses an oversized body", async () => {
  const signed = signedTransfer();
  const stalled = createHttpsSubmitBroadcaster({
    liveEnabled: true,
    timeoutMs: 30,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/v1/height")) {
        return jsonResponse(200, { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 1 });
      }
      const stream = new ReadableStream({
        start(controller) {
          init.signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            controller.error(err);
          });
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  const started = Date.now();
  await assert.rejects(() => stalled.submitTransfer(signed), (err) => err.code === "submit_timeout");
  assert.ok(Date.now() - started < 2000);

  const huge = createHttpsSubmitBroadcaster({
    liveEnabled: true,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/height")) {
        return jsonResponse(200, { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 1 });
      }
      return new Response("x".repeat(70 * 1024), { status: 200 });
    },
  });
  await assert.rejects(() => huge.submitTransfer(signed), (err) => err.code === "submit_uncertain");
});

test("HTTPS height check and chain reads disable redirects", async () => {
  const signed = signedTransfer();
  let heightRedirect;
  const b = createHttpsSubmitBroadcaster({
    liveEnabled: true,
    fetchImpl: async (url, init = {}) => {
      if (String(url).endsWith("/v1/height")) {
        heightRedirect = init.redirect;
        return new Response("", { status: 302, headers: { location: "https://example.invalid/" } });
      }
      throw new Error("must not submit");
    },
  });
  await assert.rejects(() => b.submitTransfer(signed), (err) => err.code === "wrong_network");
  assert.equal(heightRedirect, "manual");

  const { createThyreosChainClient } = await import("../src/chainClient.mjs");
  let seen;
  const client = createThyreosChainClient({
    fetchImpl: async (_url, init = {}) => {
      seen = init.redirect;
      return new Response("", { status: 302, headers: { location: "https://example.invalid/" } });
    },
  });
  await assert.rejects(() => client.getHeight());
  assert.equal(seen, "manual");
});
