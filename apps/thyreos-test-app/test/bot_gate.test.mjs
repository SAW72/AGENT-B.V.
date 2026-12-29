import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bytesToHex } from "../shared/thyreos-client/wallet.mjs";
import { createSnapshotStampStore } from "../src/stampStore.mjs";
import { issueBotStamps, signedStampMessage, STAMP_CONTEXT } from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/agentBvStamp.mjs";
import {
  createBotAuthProof,
  verifyRegisteredBot,
} from "../src/botGate.mjs";
import {
  createMemoryAnchor,
  makeWallet,
  publicKeyMap,
  signWithWallet,
  synthRegistration,
  wipeAll,
} from "./bot_test_helpers.mjs";
import worker from "../worker.mjs";

const NOW = 1_800_000_000;

async function issueOne() {
  const bot = makeWallet();
  const attestor = makeWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  const anchor = createMemoryAnchor({ included: true });
  const issued = await issueBotStamps({
    registrations: [synthRegistration("synth-bot-gate")],
    baseAgentIds: { "synth-bot-gate": 31 },
    botVerifyingKeys: publicKeyMap("synth-bot-gate", bot),
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: signWithWallet(attestor),
    anchorSubmitter: anchor,
    store,
    now: NOW,
  });
  assert.equal(issued.counts.issued, 1);
  const proof = createBotAuthProof({
    botWallet: bot,
    action: "gate",
    nonce: "11".repeat(16),
    timestamp: NOW,
  });
  return { bot, attestor, store, anchor, issued, proof };
}

function workerEnv({ storeJson, attestorVk, denylist } = {}) {
  return {
    TRUSTED_ATTESTOR_VK_HEX: attestorVk,
    AGENTBV_STAMP_STORE_JSON: storeJson,
    AGENTBV_DENYLIST_JSON: denylist,
    ASSETS: {
      async fetch() {
        return new Response("<html>tester</html>", { headers: { "content-type": "text/html" } });
      },
    },
  };
}

describe("registered bot gate", () => {
  it("accepts a valid bot and rejects expiry, denial, theft, bad proofs, and algorithms", async () => {
    const ctx = await issueOne();
    try {
      const ok = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(ok.ok, true);
      assert.equal(ok.actorType, "registered_bot");
      assert.equal(ok.erc8004.trustedAlone, false);
      assert.equal(ok.erc8004.agentId, 31);

      const expired = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW + 30 * 24 * 3600,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(expired.code, "expired");

      const loaded = await ctx.store.loadStampByBotId("synth-bot-gate");
      const deniedStamp = { ...loaded.record.stamp, denied: 1 };
      const deniedBody = encodeStampBody(deniedStamp);
      const deniedSig = await signWithWallet(ctx.attestor)(signedStampMessage(deniedBody), STAMP_CONTEXT);
      const deniedRecord = {
        ...loaded.record,
        stamp: deniedStamp,
        bodyHex: bytesToHex(deniedBody),
        commitmentHex: stampCommitmentHex(deniedBody),
        signatureHex: bytesToHex(deniedSig),
      };
      const deniedStore = createSnapshotStampStore({ version: 1, records: { [deniedRecord.fingerprintHash]: deniedRecord } });
      const denied = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: deniedStore,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(denied.code, "denied");

      const denylisted = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        denylist: [loaded.record.fingerprintHash],
      });
      assert.equal(denylisted.code, "denied");

      const otherAttestor = makeWallet();
      const untrusted = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: otherAttestor.publicKeyHex,
      });
      wipeAll(otherAttestor);
      assert.equal(untrusted.code, "attestor_mismatch");

      const tampered = {
        ...loaded.record,
        bodyHex: `${loaded.record.bodyHex.slice(0, -2)}00`,
      };
      const tamperedStore = createSnapshotStampStore({
        version: 1,
        records: { [tampered.fingerprintHash]: tampered },
      });
      const tamperedResult = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: tamperedStore,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(tamperedResult.ok, false);

      const thief = makeWallet();
      const stolen = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: createBotAuthProof({
          botWallet: thief,
          action: "gate",
          nonce: "11".repeat(16),
          timestamp: NOW,
        }),
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      wipeAll(thief);
      assert.equal(stolen.code, "bad_bot_signature");

      const badSig = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: { ...ctx.proof, signatureHex: "00".repeat(4627) },
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(badSig.code, "bad_bot_signature");

      const stale = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: { ...ctx.proof, timestamp: NOW - 1000 },
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(stale.code, "proof_expired");

      const ecdsa = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: { ...ctx.proof, signatureHex: "11".repeat(65) },
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(ecdsa.code, "algorithm_refused");

      const sphincs = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: { ...ctx.proof, signatureHex: "11".repeat(49856) },
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(sphincs.code, "algorithm_refused");

      const empty = createSnapshotStampStore({ version: 1, records: {} });
      const baseOnly = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: empty,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(baseOnly.code, "stamp_not_found");

      const secret = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: { ...ctx.proof, secret_key: "nope" },
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(secret.code, "signing_key_refused");

      const record = (await ctx.store.loadStampByBotId("synth-bot-gate")).record;
      const payload = `${"00".repeat(64)}${record.commitmentHex}${"00".repeat(24)}`;
      const match = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        verifyOnChain: true,
        fetchImpl: async (url) => {
          assert.equal(url.startsWith("https://testnet.thyreos.dev/v1/tx/"), true);
          return {
            ok: true,
            async text() {
              return JSON.stringify({ included: true, payload });
            },
          };
        },
      });
      assert.equal(match.ok, true);

      const mismatch = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        verifyOnChain: true,
        fetchImpl: async () => ({
          ok: true,
          async text() {
            return JSON.stringify({ included: true, payload: `${"00".repeat(64)}${"ff".repeat(32)}${"00".repeat(24)}` });
          },
        }),
      });
      assert.equal(mismatch.code, "commitment_mismatch");
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});

describe("worker gate route", () => {
  it("fails closed when unconfigured and keeps human tester routes open", async () => {
    const health = await worker.fetch(new Request("https://agentbv.test/api/health"), {
      ASSETS: { fetch: async () => new Response("no") },
    });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("X-AgentBV-Actor-Policy"), "human-tester-unauthenticated");

    const home = await worker.fetch(new Request("https://agentbv.test/"), {
      ASSETS: {
        async fetch() {
          return new Response("<html>home</html>", { headers: { "content-type": "text/html" } });
        },
      },
    });
    assert.equal(home.status, 200);

    const unconfigured = await worker.fetch(
      new Request("https://agentbv.test/api/agentbv/gate/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botPublicKeyHex: "00", botProof: {} }),
      }),
      { ASSETS: { fetch: async () => new Response("no") } },
    );
    assert.equal(unconfigured.status, 503);
    const body = await unconfigured.json();
    assert.equal(body.code, "gate_unconfigured");
  });

  it("verifies a registered bot through POST /api/agentbv/gate/verify", async () => {
    const ctx = await issueOne();
    try {
      const snapshot = await ctx.store.snapshot();
      const env = workerEnv({
        storeJson: JSON.stringify(snapshot),
        attestorVk: ctx.attestor.publicKeyHex,
      });
      const liveProof = createBotAuthProof({
        botWallet: ctx.bot,
        action: "gate",
        nonce: "22".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      // Re-issue with current time so the Worker clock accepts the stamp window.
      const liveStore = createSnapshotStampStore({ version: 1, records: {} });
      const now = Math.floor(Date.now() / 1000);
      await issueBotStamps({
        registrations: [synthRegistration("synth-bot-gate")],
        baseAgentIds: { "synth-bot-gate": 31 },
        botVerifyingKeys: publicKeyMap("synth-bot-gate", ctx.bot),
        attestorVerifyingKeyHex: ctx.attestor.publicKeyHex,
        signStamp: signWithWallet(ctx.attestor),
        anchorSubmitter: createMemoryAnchor({ included: true }),
        store: liveStore,
        now,
      });
      const liveSnapshot = await liveStore.snapshot();
      const liveEnv = workerEnv({
        storeJson: JSON.stringify(liveSnapshot),
        attestorVk: ctx.attestor.publicKeyHex,
      });
      const ok = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            botPublicKeyHex: ctx.bot.publicKeyHex,
            botProof: liveProof,
          }),
        }),
        liveEnv,
      );
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.ok, true);
      assert.equal(ok.headers.get("Cache-Control"), "no-store");

      const secret = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            botPublicKeyHex: ctx.bot.publicKeyHex,
            botProof: liveProof,
            seed: "nope",
          }),
        }),
        liveEnv,
      );
      assert.equal(secret.status, 400);

      const faucet = await worker.fetch(
        new Request("https://agentbv.test/api/faucet/drip", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: "not-hex" }),
        }),
        liveEnv,
      );
      assert.equal(faucet.status, 400);
      void env;
      void bytesToHex;
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});
