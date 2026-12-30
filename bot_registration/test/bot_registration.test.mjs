import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { taggedSha3, bytesToHex } from "../shared/thyreos-client/wallet.mjs";
import {
  BASE_SEPOLIA_ERC8004_REGISTRY,
  STAMP_RENEWAL_WINDOW_SECONDS,
  STAMP_TTL_SECONDS,
  assertVerifyOnly,
  computeBotIdentityFingerprint,
} from "../src/botIdentity.mjs";
import {
  createKvStampStore,
  createSnapshotStampStore,
} from "../src/stampStore.mjs";
import { createFileStampStore } from "../src/stampFileStore.mjs";
import { issueBotStamps, reinstateBotStamp, reinstateConfirmToken, signedStampMessage, STAMP_CONTEXT } from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/stampCodec.mjs";
import { createMemoryReplayStore } from "../src/replayStore.mjs";
import {
  createMemoryAnchor,
  makeWallet,
  publicKeyMap,
  signWithWallet,
  synthRegistration,
  wipeAll,
} from "./bot_test_helpers.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appRoot, "..");

function expectedFingerprint(preimage) {
  const canonical = JSON.stringify({
    botAddress: preimage.botAddress,
    erc8004AgentId: preimage.erc8004AgentId,
    erc8004Registry: preimage.erc8004Registry,
    profileId: preimage.profileId,
    sourceChainId: preimage.sourceChainId,
  });
  return bytesToHex(taggedSha3("abv/bot-identity/v1", new TextEncoder().encode(canonical)));
}

describe("bot identity fingerprint", () => {
  it("hashes sorted canonical JSON with tagged SHA3 and exports TTL constants", () => {
    assert.equal(STAMP_TTL_SECONDS, 30 * 24 * 3600);
    assert.equal(STAMP_RENEWAL_WINDOW_SECONDS, 7 * 24 * 3600);
    assert.equal(BASE_SEPOLIA_ERC8004_REGISTRY, "8004a818bfb912233c491871b3d84c89a494bd9e");
    const result = computeBotIdentityFingerprint({
      profileId: "synth-bot-1",
      botAddressHex: "11".repeat(32),
      erc8004RegistryHex: `0x${BASE_SEPOLIA_ERC8004_REGISTRY}`,
      erc8004AgentId: 42,
      sourceChainId: 84532,
    });
    assert.equal(result.identityPreimage.erc8004AgentId, "42");
    assert.equal(result.identityPreimage.erc8004Registry, BASE_SEPOLIA_ERC8004_REGISTRY);
    assert.equal(result.fingerprintHex, expectedFingerprint(result.identityPreimage));
    assert.equal(result.fingerprint.length, 32);
  });

  it("refuses mainnet source chains and secret-key fields", () => {
    assert.throws(
      () =>
        computeBotIdentityFingerprint({
          profileId: "synth-bot-1",
          botAddressHex: "11".repeat(32),
          erc8004AgentId: 1,
          sourceChainId: 1,
        }),
      (err) => err.code === "mainnet_refused",
    );
    assert.throws(() => assertVerifyOnly({ seed: "nope" }), (err) => err.code === "signing_key_refused");
    assert.throws(() => assertVerifyOnly({ nested: { private_key: "nope" } }), (err) => err.code === "signing_key_refused");
  });
});

describe("durable stamp store", () => {
  it("writes the file store atomically and reloads records", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-stamp-store-"));
    const filePath = path.join(dir, "store.json");
    try {
      const store = createFileStampStore(filePath);
      await store.putRecord({
        botId: "synth-bot-1",
        fingerprintHash: "22".repeat(32),
        identityPreimage: {
          profileId: "synth-bot-1",
          botAddress: "33".repeat(32),
          erc8004AgentId: "7",
          erc8004Registry: BASE_SEPOLIA_ERC8004_REGISTRY,
          sourceChainId: 84532,
        },
        stamp: {
          thyreosChainId: "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6",
          sourceChainId: 84532,
          fingerprintHash: "22".repeat(32),
          botId: "synth-bot-1",
          scoringMode: 1,
          attestationGrade: 1,
          denied: 0,
          issuedAt: 1700000000,
          expiresAt: 1702592000,
          sequence: 1,
          allowlistEpoch: 1,
          attestor: "44".repeat(32),
          erc8004: { agentId: 7, registry: BASE_SEPOLIA_ERC8004_REGISTRY },
        },
        bodyHex: "aa".repeat(80),
        commitmentHex: "55".repeat(32),
        attestorVerifyingKeyHex: "66".repeat(2592),
        signatureHex: "77".repeat(4627),
        txHash: "88".repeat(32),
        blockHeight: 12,
        anchoredAt: 1700000000,
        priorSequence: null,
        history: [],
      });
      const loaded = await store.loadStamp("22".repeat(32));
      assert.equal(loaded.bodyHex, "aa".repeat(80));
      assert.equal((await store.loadStampByBotId("synth-bot-1")).record.botId, "synth-bot-1");
      assert.equal((await store.loadStampByBotAddress("33".repeat(32))).txHash, "88".repeat(32));
      assert.equal((await store.listRecords()).length, 1);
      const raw = await readFile(filePath, "utf8");
      assert.equal(raw.includes("secret_key"), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports snapshot and KV stores and refuses secret fields", async () => {
    const snapshot = createSnapshotStampStore({ version: 1, records: {} });
    await snapshot.putRecord({
      botId: "synth-bot-2",
      fingerprintHash: "21".repeat(32),
      identityPreimage: {
        profileId: "synth-bot-2",
        botAddress: "31".repeat(32),
        erc8004AgentId: "8",
        erc8004Registry: BASE_SEPOLIA_ERC8004_REGISTRY,
        sourceChainId: 84532,
      },
      stamp: {
        thyreosChainId: "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6",
        sourceChainId: 84532,
        fingerprintHash: "21".repeat(32),
        botId: "synth-bot-2",
        denied: 0,
        issuedAt: 1,
        expiresAt: 2,
        sequence: 1,
        allowlistEpoch: 1,
        attestor: "41".repeat(32),
      },
      bodyHex: "ab".repeat(40),
      commitmentHex: "51".repeat(32),
      priorSequence: null,
      history: [],
    });
    assert.equal((await snapshot.loadStampByBotId("synth-bot-2")).record.botId, "synth-bot-2");

    const kvData = new Map();
    const kv = {
      async get(key) {
        return kvData.get(key) ?? null;
      },
      async put(key, value) {
        kvData.set(key, value);
      },
      async list() {
        return { keys: [...kvData.keys()].map((name) => ({ name })), list_complete: true };
      },
    };
    const kvStore = createKvStampStore(kv);
    await kvStore.putRecord({
      botId: "synth-bot-3",
      fingerprintHash: "23".repeat(32),
      identityPreimage: {
        profileId: "synth-bot-3",
        botAddress: "32".repeat(32),
        erc8004AgentId: "9",
        erc8004Registry: BASE_SEPOLIA_ERC8004_REGISTRY,
        sourceChainId: 84532,
      },
      stamp: {
        thyreosChainId: "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6",
        sourceChainId: 84532,
        fingerprintHash: "23".repeat(32),
        botId: "synth-bot-3",
        denied: 0,
        issuedAt: 1,
        expiresAt: 2,
        sequence: 1,
        allowlistEpoch: 1,
        attestor: "41".repeat(32),
      },
      bodyHex: "cd".repeat(40),
      commitmentHex: "52".repeat(32),
      priorSequence: null,
      history: [],
    });
    assert.equal((await kvStore.loadStamp("23".repeat(32))).commitmentHex, "52".repeat(32));
    assert.equal(kvData.has("fp:" + "23".repeat(32)), true);
    assert.equal(kvData.has("bot:synth-bot-3"), true);
    assert.equal(kvData.has("addr:" + "32".repeat(32)), true);
    await assert.rejects(() => kvStore.putRecord({ botId: "x", fingerprintHash: "23".repeat(32), sk: "nope" }), (err) => err.code === "signing_key_refused");
  });
});

describe("replay store", () => {
  it("refuses a reused proof nonce", async () => {
    const store = createMemoryReplayStore();
    const first = await store.consume({
      botAddressHex: "11".repeat(32),
      proofNonce: "22".repeat(16),
    });
    assert.equal(first.ok, true);
    const second = await store.consume({
      botAddressHex: "11".repeat(32),
      proofNonce: "22".repeat(16),
    });
    assert.equal(second.ok, false);
    assert.equal(second.code, "proof_replayed");
  });
});

describe("batch issuer", () => {
  it("issues synthetic bots, skips anchored reruns, and refuses bad inputs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-issuer-"));
    const store = createFileStampStore(path.join(dir, "store.json"));
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const now = 1_800_000_000;
    try {
      const first = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-1")],
        baseAgentIds: { "synth-bot-1": 11 },
        botVerifyingKeys: publicKeyMap("synth-bot-1", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now,
      });
      assert.equal(first.counts.issued, 1);
      assert.equal(first.results[0].status, "issued");
      assert.equal(anchor.submits(), 1);
      const stored = await store.loadStampByBotId("synth-bot-1");
      assert.equal(stored.record.stamp.erc8004.agentId, 11);
      assert.equal(JSON.stringify(first).includes(bytesToHex(attestor.secretKey)), false);

      const second = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-1")],
        baseAgentIds: { "synth-bot-1": 11 },
        botVerifyingKeys: publicKeyMap("synth-bot-1", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now,
      });
      assert.equal(second.counts.skipped, 1);
      assert.equal(second.results[0].status, "skipped_already_anchored");
      assert.equal(anchor.submits(), 1);

      const pendingAnchor = createMemoryAnchor({ included: false });
      const pendingStore = createSnapshotStampStore({ version: 1, records: {} });
      const pendingFirst = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-pending")],
        baseAgentIds: [{ profileId: "synth-bot-pending", agentId: 12 }],
        botVerifyingKeys: publicKeyMap("synth-bot-pending", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: pendingAnchor,
        store: pendingStore,
        now,
      });
      assert.equal(pendingFirst.counts.issued, 1);
      const pendingSecond = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-pending")],
        baseAgentIds: [{ profileId: "synth-bot-pending", agentId: 12 }],
        botVerifyingKeys: publicKeyMap("synth-bot-pending", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: pendingAnchor,
        store: pendingStore,
        now,
      });
      assert.equal(pendingSecond.results[0].status, "pending_on_chain");
      assert.equal(pendingAnchor.submits(), 1);

      const renewed = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-1")],
        baseAgentIds: { "synth-bot-1": 11 },
        botVerifyingKeys: publicKeyMap("synth-bot-1", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now: now + STAMP_TTL_SECONDS - 60,
      });
      assert.equal(renewed.results[0].status, "issued");
      assert.equal(renewed.results[0].sequence, 2);
      assert.equal(renewed.results[0].priorSequence, 1);

      const provisional = await issueBotStamps({
        registrations: [
          synthRegistration("synth-bot-prov", {
            dryRun: { call: { provisionalAgentId: 99 } },
          }),
        ],
        baseAgentIds: {},
        botVerifyingKeys: publicKeyMap("synth-bot-prov", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store: createSnapshotStampStore({ version: 1, records: {} }),
        now,
      });
      assert.equal(provisional.results[0].code, "provisional_agent_id_refused");

      const allowedProv = await issueBotStamps({
        registrations: [
          synthRegistration("synth-bot-prov", {
            dryRun: { call: { provisionalAgentId: 99 } },
          }),
        ],
        baseAgentIds: {},
        botVerifyingKeys: publicKeyMap("synth-bot-prov", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        store: createSnapshotStampStore({ version: 1, records: {} }),
        now,
        dryRun: true,
        allowProvisionalForTest: true,
      });
      assert.equal(allowedProv.results[0].status, "signed_dry_run");

      const mainnet = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-main", { chainId: 1 })],
        baseAgentIds: { "synth-bot-main": 1 },
        botVerifyingKeys: publicKeyMap("synth-bot-main", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store: createSnapshotStampStore({ version: 1, records: {} }),
        now,
      });
      assert.equal(mainnet.results[0].code, "mainnet_refused");

      await assert.rejects(
        () =>
          issueBotStamps({
            registrations: [synthRegistration("synth-bot-1")],
            baseAgentIds: { "synth-bot-1": 11 },
            botVerifyingKeys: { "synth-bot-1": bot.publicKeyHex, seed: "nope" },
            attestorVerifyingKeyHex: attestor.publicKeyHex,
            signStamp: signWithWallet(attestor),
            store,
            now,
            dryRun: true,
          }),
        (err) => err.code === "signing_key_refused",
      );
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function denyStoredBot(store, attestor, profileId) {
  const loaded = await store.loadStampByBotId(profileId);
  const deniedStamp = { ...loaded.record.stamp, denied: 1 };
  const deniedBody = encodeStampBody(deniedStamp);
  const deniedSig = await signWithWallet(attestor)(signedStampMessage(deniedBody), STAMP_CONTEXT);
  const deniedRecord = {
    ...loaded.record,
    stamp: deniedStamp,
    bodyHex: bytesToHex(deniedBody),
    commitmentHex: stampCommitmentHex(deniedBody),
    signatureHex: bytesToHex(deniedSig),
  };
  await store.putRecord(deniedRecord);
  return deniedRecord;
}

function issueArgs({ profileId, bot, attestor, store, anchor, now, extra = {} }) {
  return {
    registrations: [synthRegistration(profileId)],
    baseAgentIds: { [profileId]: extra.agentId ?? 11 },
    botVerifyingKeys: publicKeyMap(profileId, bot),
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: extra.signStamp || signWithWallet(attestor),
    anchorSubmitter: anchor,
    store,
    now,
    ...extra.issue,
  };
}

describe("denied bot issuer", () => {
  it("keeps a denied stamp unchanged after rerun, renew, window, and expiry", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-denied-"));
    const store = createFileStampStore(path.join(dir, "store.json"));
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const now = 1_800_000_000;
    const profileId = "qa-bot-a";
    let signs = 0;
    const signStamp = async (message, contextLabel) => {
      signs += 1;
      return signWithWallet(attestor)(message, contextLabel);
    };
    try {
      const first = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor, now, extra: { signStamp } }));
      assert.equal(first.results[0].status, "issued");
      const denied = await denyStoredBot(store, attestor, profileId);
      const beforeSigns = signs;
      const beforeSubmits = anchor.submits();

      const rerun = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor, now, extra: { signStamp } }));
      assert.equal(rerun.results[0].status, "skipped_denied");
      assert.equal(rerun.counts.skippedDenied, 1);
      assert.equal(signs, beforeSigns);
      assert.equal(anchor.submits(), beforeSubmits);
      const afterRerun = await store.loadStampByBotId(profileId);
      assert.equal(afterRerun.record.bodyHex, denied.bodyHex);
      assert.equal(afterRerun.record.commitmentHex, denied.commitmentHex);
      assert.equal(afterRerun.record.txHash, denied.txHash);
      assert.equal(afterRerun.record.stamp.denied, 1);

      const renewed = await issueBotStamps(
        issueArgs({ profileId, bot, attestor, store, anchor, now, extra: { signStamp, issue: { renew: true } } }),
      );
      assert.equal(renewed.results[0].status, "skipped_denied");
      assert.equal(anchor.submits(), beforeSubmits);

      const windowed = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store,
          anchor,
          now: now + STAMP_TTL_SECONDS - 60,
          extra: { signStamp },
        }),
      );
      assert.equal(windowed.results[0].status, "skipped_denied");

      const expired = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store,
          anchor,
          now: now + STAMP_TTL_SECONDS + 1,
          extra: { signStamp },
        }),
      );
      assert.equal(expired.results[0].status, "skipped_denied");
      const afterAll = await store.loadStampByBotId(profileId);
      assert.equal(afterAll.record.bodyHex, denied.bodyHex);
      assert.equal(afterAll.record.commitmentHex, denied.commitmentHex);
      assert.equal(afterAll.record.txHash, denied.txHash);
      assert.equal(afterAll.record.stamp.denied, 1);
      assert.equal(signs, beforeSigns);
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a denylisted fingerprint denied on rerun and renew", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {} });
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const now = 1_800_000_000;
    const profileId = "qa-bot-deny-list";
    try {
      const first = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor, now }));
      assert.equal(first.results[0].status, "issued");
      const stored = await store.loadStampByBotId(profileId);
      const denylist = [stored.record.fingerprintHash];
      const rerun = await issueBotStamps(
        issueArgs({ profileId, bot, attestor, store, anchor, now, extra: { issue: { denylist } } }),
      );
      assert.equal(rerun.results[0].status, "skipped_denied");
      const renewed = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store,
          anchor,
          now,
          extra: { issue: { denylist, renew: true } },
        }),
      );
      assert.equal(renewed.results[0].status, "skipped_denied");
      assert.equal(anchor.submits(), 1);
      const after = await store.loadStampByBotId(profileId);
      assert.equal(after.record.bodyHex, stored.record.bodyHex);
      assert.equal(after.record.commitmentHex, stored.record.commitmentHex);
      assert.equal(after.record.txHash, stored.record.txHash);
    } finally {
      wipeAll(bot, attestor);
    }
  });

  it("refuses a denied bot after the Base agent id and fingerprint change", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {} });
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const now = 1_800_000_000;
    const profileId = "qa-bot-agent-id";
    try {
      await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor, now }));
      const denied = await denyStoredBot(store, attestor, profileId);
      const changed = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store,
          anchor,
          now,
          extra: { agentId: 99, issue: { renew: true } },
        }),
      );
      assert.equal(changed.results[0].status, "skipped_denied");
      assert.equal(anchor.submits(), 1);
      const after = await store.loadStamp(denied.fingerprintHash);
      assert.equal(after.record.bodyHex, denied.bodyHex);
      assert.equal(after.record.stamp.denied, 1);
      assert.equal((await store.listRecords()).length, 1);
    } finally {
      wipeAll(bot, attestor);
    }
  });

  it("reinstates only with explicit operator confirmation", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {} });
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const now = 1_800_000_000;
    const profileId = "qa-bot-reinstate";
    try {
      await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor, now }));
      const denied = await denyStoredBot(store, attestor, profileId);
      await assert.rejects(
        () =>
          reinstateBotStamp({
            profileId,
            operatorConfirm: "nope",
            registrations: [synthRegistration(profileId)],
            baseAgentIds: { [profileId]: 11 },
            botVerifyingKeys: publicKeyMap(profileId, bot),
            attestorVerifyingKeyHex: attestor.publicKeyHex,
            signStamp: signWithWallet(attestor),
            anchorSubmitter: anchor,
            store,
            now,
          }),
        (err) => err.code === "operator_confirm_required",
      );
      const stillDenied = await store.loadStampByBotId(profileId);
      assert.equal(stillDenied.record.bodyHex, denied.bodyHex);
      assert.equal(stillDenied.record.stamp.denied, 1);
      assert.equal(anchor.submits(), 1);

      const reinstated = await reinstateBotStamp({
        profileId,
        operatorConfirm: reinstateConfirmToken(profileId),
        registrations: [synthRegistration(profileId)],
        baseAgentIds: { [profileId]: 11 },
        botVerifyingKeys: publicKeyMap(profileId, bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now,
      });
      assert.equal(reinstated.status, "reinstated");
      assert.equal(reinstated.sequence, 2);
      assert.equal(reinstated.priorSequence, 1);
      const after = await store.loadStampByBotId(profileId);
      assert.equal(after.record.stamp.denied, 0);
      assert.equal(after.record.stamp.sequence, 2);
      assert.equal(after.record.priorSequence, 1);
      assert.equal(after.record.history.some((entry) => entry.action === "reinstated"), true);
      assert.equal(anchor.submits(), 2);

      const rerun = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor, now }));
      assert.equal(rerun.results[0].status, "skipped_already_anchored");
      assert.equal(anchor.submits(), 2);
    } finally {
      wipeAll(bot, attestor);
    }
  });
});

describe("cross-language durable store", () => {
  it("lets Python load_stamp verify a JS-written ML-DSA-87 stamp", async () => {
    const pyStore = path.join(repoRoot, "cross_chain", "stamp_store.py");
    if (!existsSync(pyStore)) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-xlang-"));
    const storePath = path.join(dir, "store.json");
    const store = createFileStampStore(storePath);
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const now = 1_800_000_000;
    try {
      const issued = await issueBotStamps({
        registrations: [synthRegistration("synth-bot-xlang")],
        baseAgentIds: { "synth-bot-xlang": 21 },
        botVerifyingKeys: publicKeyMap("synth-bot-xlang", bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now,
      });
      assert.equal(issued.counts.issued, 1);
      const py = spawnSync(
        "python3",
        [
          "-c",
          `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(repoRoot)})
from cross_chain.stamp_store import DurableStampStore
from cross_chain.stamp_v1 import decode_stamp_body, verify_stamp

class NodeBackend:
    algorithm = "ML-DSA-87"
    def verify(self, verifying_key, message, signature, context):
        import subprocess, json
        payload = {
            "vk": verifying_key.hex(),
            "message": message.hex(),
            "signature": signature.hex(),
            "context": context.decode(),
        }
        cli = ${JSON.stringify(path.join(appRoot, "test", "mldsa_verify_cli.mjs"))}
        app = ${JSON.stringify(appRoot)}
        result = subprocess.run(
            ["node", "--import", str(Path(app) / "test" / "register-noble.mjs"), cli],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            cwd=app,
        )
        if result.returncode != 0:
            raise RuntimeError(result.stderr)
        return result.stdout.strip() == "true"

store = DurableStampStore(${JSON.stringify(storePath)})
fp = ${JSON.stringify(issued.results[0].fingerprintHash)}
loaded = store.load_stamp(fp)
assert loaded is not None
stamp = decode_stamp_body(loaded["body"])
record = store.load_record(fp)
verify_stamp(
    stamp,
    bytes.fromhex(record["attestorVerifyingKeyHex"]),
    bytes.fromhex(record["signatureHex"]),
    source=store,
    denylist=[],
    now=stamp.issued_at,
    backend=NodeBackend(),
)
print("ok")
`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(py.status, 0, py.stderr || py.stdout);
      assert.match(py.stdout, /ok/);
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
