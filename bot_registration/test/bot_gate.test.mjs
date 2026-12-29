import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bytesToHex } from "../shared/thyreos-client/wallet.mjs";
import { createSnapshotStampStore } from "../src/stampStore.mjs";
import { issueBotStamps, signedStampMessage, STAMP_CONTEXT } from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/stampCodec.mjs";
import { createBotAuthProof, verifyRegisteredBot } from "../src/botGate.mjs";
import { createMemoryReplayStore } from "../src/replayStore.mjs";
import {
  createMemoryAnchor,
  makeWallet,
  publicKeyMap,
  signWithWallet,
  synthRegistration,
  wipeAll,
} from "./bot_test_helpers.mjs";
import {
  AgentBvReplayGuard,
  createBotRegistrationWorker,
} from "../worker.mjs";

const NOW = 1_800_000_000;

function memoryStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : undefined;
    },
    async put(key, value) {
      map.set(key, value);
    },
  };
}

function replayGuard(env) {
  const storage = memoryStorage();
  let shared = null;
  return {
    newUniqueId() {
      return crypto.randomUUID();
    },
    idFromName(name) {
      return name;
    },
    get() {
      const instance = shared || (shared = new AgentBvReplayGuard({ storage }, env));
      return {
        fetch: (request, init) =>
          instance.fetch(request instanceof Request ? request : new Request(request, init)),
      };
    },
  };
}

function withReplay(args) {
  return { replayStore: createMemoryReplayStore(), ...args };
}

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

describe("registered bot gate", () => {
  it("accepts a valid bot and rejects expiry, denial, theft, bad proofs, and algorithms", async () => {
    const ctx = await issueOne();
    try {
      const ok = await verifyRegisteredBot(withReplay({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      }));
      assert.equal(ok.ok, true);
      assert.equal(ok.actorType, "registered_bot");
      assert.equal(ok.erc8004.trustedAlone, false);
      assert.equal(ok.erc8004.agentId, 31);

      const expired = await verifyRegisteredBot(withReplay({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW + 30 * 24 * 3600,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      }));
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
      const denied = await verifyRegisteredBot(withReplay({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: deniedStore,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      }));
      assert.equal(denied.code, "denied");

      const denylisted = await verifyRegisteredBot(withReplay({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        denylist: [loaded.record.fingerprintHash],
      }));
      assert.equal(denylisted.code, "denied");

      const otherAttestor = makeWallet();
      const untrusted = await verifyRegisteredBot(withReplay({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: otherAttestor.publicKeyHex,
      }));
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
      const tamperedResult = await verifyRegisteredBot(withReplay({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: tamperedStore,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      }));
      assert.equal(tamperedResult.ok, false);

      const thief = makeWallet();
      const stolen = await verifyRegisteredBot(withReplay({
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
      }));
      wipeAll(thief);
      assert.equal(stolen.code, "bad_bot_signature");

      const replayStore = createMemoryReplayStore();
      const first = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        replayStore,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(first.ok, true);
      const replayed = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        replayStore,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(replayed.code, "proof_replayed");
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});

describe("worker gate route", () => {
  it("fails closed when unconfigured and keeps health open", async () => {
    const worker = createBotRegistrationWorker({
      connectTcp: async () => {
        throw new Error("tcp should not run");
      },
    });
    const health = await worker.fetch(new Request("https://agentbv.test/api/health"), {});
    assert.equal(health.status, 200);

    const unconfigured = await worker.fetch(
      new Request("https://agentbv.test/api/agentbv/gate/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botPublicKeyHex: "00", botProof: {} }),
      }),
      {},
    );
    assert.equal(unconfigured.status, 503);
    const body = await unconfigured.json();
    assert.equal(body.code, "gate_unconfigured");
  });

  it("verifies a registered bot through POST /api/agentbv/gate/verify", async () => {
    const ctx = await issueOne();
    try {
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
      const liveProof = createBotAuthProof({
        botWallet: ctx.bot,
        action: "gate",
        nonce: "22".repeat(16),
        timestamp: now,
      });
      const liveSnapshot = await liveStore.snapshot();
      const worker = createBotRegistrationWorker({
        connectTcp: async () => {
          throw new Error("tcp should not run");
        },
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
        {
          TRUSTED_ATTESTOR_VK_HEX: ctx.attestor.publicKeyHex,
          AGENTBV_STAMP_STORE_JSON: JSON.stringify(liveSnapshot),
          AGENTBV_REPLAY_GUARD: replayGuard({}),
        },
      );
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.ok, true);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});
