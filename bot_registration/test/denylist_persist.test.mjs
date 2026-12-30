import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { bytesToHex } from "../shared/thyreos-client/wallet.mjs";
import {
  KV_DENYLIST_KEY,
  KV_LAYOUT_ID_V1,
  KV_LAYOUT_KEY,
  KV_LAYOUT_VERSION_V1,
  createKvStampStore,
  createSnapshotStampStore,
} from "../src/stampStore.mjs";
import { createFileStampStore } from "../src/stampFileStore.mjs";
import { exportStampStoreToKvBulkFile, populateKvFromBulk } from "../src/stampKvSync.mjs";
import {
  issueBotStamps,
  reinstateBotStamp,
  reinstateConfirmToken,
  removeDenylistConfirmToken,
  removeStoredDenylistEntry,
  signedStampMessage,
  STAMP_CONTEXT,
} from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/stampCodec.mjs";
import { createBotAuthProof, verifyRegisteredBot } from "../src/botGate.mjs";
import { createMemoryReplayStore } from "../src/replayStore.mjs";
import { AgentBvReplayGuard, createBotRegistrationWorker } from "../worker.mjs";
import {
  createMemoryAnchor,
  makeWallet,
  publicKeyMap,
  signWithWallet,
  synthRegistration,
  wipeAll,
} from "./bot_test_helpers.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

function makeKv(initial = new Map()) {
  const data = initial;
  return {
    data,
    lists: 0,
    gets: [],
    async get(key) {
      this.gets.push(key);
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async list() {
      this.lists += 1;
      return { keys: [...data.keys()].map((name) => ({ name })), list_complete: true };
    },
  };
}

function issueArgs({ profileId, bot, attestor, store, anchor, now = NOW, extra = {} }) {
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

async function historyOnlyStore({ profileId, bot, attestor, denied = 0 }) {
  const source = createSnapshotStampStore({ version: 1, records: {} });
  const anchor = createMemoryAnchor({ included: true });
  await issueBotStamps(issueArgs({ profileId, bot, attestor, store: source, anchor }));
  const first = await source.loadStampByBotId(profileId);
  const oldFingerprint = first.record.fingerprintHash;
  await issueBotStamps(
    issueArgs({
      profileId,
      bot,
      attestor,
      store: source,
      anchor,
      extra: { agentId: 99, issue: { renew: true } },
    }),
  );
  const records = await source.listRecords();
  const current = records.find((item) => String(item.identityPreimage?.erc8004AgentId) === "99") || records.at(-1);
  const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
  const record = {
    ...current,
    history: [
      {
        sequence: first.record.stamp.sequence,
        commitmentHex: first.record.commitmentHex,
        txHash: first.record.txHash,
        expiresAt: first.record.stamp.expiresAt,
        denied: 0,
        botAddress: first.record.botAddress,
        fingerprintHash: oldFingerprint,
      },
    ],
  };
  if (denied === 1) {
    const deniedStamp = { ...record.stamp, denied: 1 };
    const deniedBody = encodeStampBody(deniedStamp);
    const deniedSig = await signWithWallet(attestor)(signedStampMessage(deniedBody), STAMP_CONTEXT);
    record.stamp = deniedStamp;
    record.bodyHex = bytesToHex(deniedBody);
    record.commitmentHex = stampCommitmentHex(deniedBody);
    record.signatureHex = bytesToHex(deniedSig);
    record.denied = 1;
  }
  await store.putRecord(record);
  return { store, oldFingerprint, current: record, anchor };
}

describe("persisted issuer denylist", () => {
  it("keeps a denylisted bot skipped on rerun and renew without --denylist", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-deny-persist-"));
    const store = createFileStampStore(path.join(dir, "store.json"));
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-deny-persist";
    try {
      const first = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor }));
      assert.equal(first.results[0].status, "issued");
      const stored = await store.loadStampByBotId(profileId);
      const unmatched = "ab".repeat(32);
      const denied = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store,
          anchor,
          extra: { issue: { denylist: [stored.record.fingerprintHash, unmatched] } },
        }),
      );
      assert.equal(denied.results[0].status, "skipped_denied");
      const persisted = await store.loadDenylist();
      assert.equal(persisted.includes(stored.record.fingerprintHash), true);
      assert.equal(persisted.includes(unmatched), true);

      const rerun = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor }));
      assert.equal(rerun.results[0].status, "skipped_denied");
      const renewed = await issueBotStamps(
        issueArgs({ profileId, bot, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      assert.equal(renewed.results[0].status, "skipped_denied");
      assert.equal(anchor.submits(), 1);
      const after = await store.loadStampByBotId(profileId);
      assert.equal(after.record.bodyHex, stored.record.bodyHex);
      assert.equal(after.record.txHash, stored.record.txHash);
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves the stored denylist across putRecord, renewal, and reinstatement writes", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {} });
    const bot = makeWallet();
    const attestor = makeWallet();
    const other = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-deny-keep";
    const otherId = "qa-bot-deny-other";
    try {
      await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor }));
      const stored = await store.loadStampByBotId(profileId);
      await store.addDenylistEntries([stored.record.fingerprintHash]);
      await store.putRecord({
        ...stored.record,
        history: stored.record.history || [],
      });
      assert.deepEqual(await store.loadDenylist(), [stored.record.fingerprintHash]);

      await issueBotStamps(
        issueArgs({
          profileId: otherId,
          bot: other,
          attestor,
          store,
          anchor,
        }),
      );
      assert.deepEqual(await store.loadDenylist(), [stored.record.fingerprintHash]);

      await denyStoredBot(store, attestor, otherId);
      assert.deepEqual(await store.loadDenylist(), [stored.record.fingerprintHash]);
      const reinstated = await reinstateBotStamp({
        profileId: otherId,
        operatorConfirm: reinstateConfirmToken(otherId),
        registrations: [synthRegistration(otherId)],
        baseAgentIds: { [otherId]: 11 },
        botVerifyingKeys: publicKeyMap(otherId, other),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now: NOW,
      });
      assert.equal(reinstated.status, "reinstated");
      assert.deepEqual(await store.loadDenylist(), [stored.record.fingerprintHash]);
    } finally {
      wipeAll(bot, attestor, other);
    }
  });

  it("does not write the store on a dry run denylist pass", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-deny-dry-"));
    const filePath = path.join(dir, "store.json");
    const store = createFileStampStore(filePath);
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-deny-dry";
    try {
      await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor }));
      const before = await readFile(filePath, "utf8");
      const stored = await store.loadStampByBotId(profileId);
      const dry = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store,
          anchor,
          extra: { issue: { dryRun: true, denylist: [stored.record.fingerprintHash] } },
        }),
      );
      assert.equal(dry.results[0].status, "skipped_denied");
      assert.equal(await readFile(filePath, "utf8"), before);
      assert.deepEqual(await store.loadDenylist(), []);
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses denylist removal without confirmation and removes only that entry with it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-deny-remove-"));
    const filePath = path.join(dir, "store.json");
    const store = createFileStampStore(filePath);
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-deny-remove";
    try {
      await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor }));
      const denied = await denyStoredBot(store, attestor, profileId);
      await store.addDenylistEntries([denied.fingerprintHash, "cd".repeat(32)]);
      await assert.rejects(
        () =>
          removeStoredDenylistEntry({
            store,
            fingerprintHash: denied.fingerprintHash,
            operatorConfirm: "nope",
          }),
        (err) => err.code === "operator_confirm_required",
      );
      assert.equal((await store.loadDenylist()).includes(denied.fingerprintHash), true);

      const cliRefuse = spawnSync(
        process.execPath,
        [
          path.join(appRoot, "scripts/issue-bot-stamps.mjs"),
          "--store",
          filePath,
          "--remove-denylist",
          denied.fingerprintHash,
        ],
        { encoding: "utf8" },
      );
      assert.equal(cliRefuse.status, 1);
      assert.equal(cliRefuse.stderr.includes("operator_confirm_required"), true);

      const removed = await removeStoredDenylistEntry({
        store,
        fingerprintHash: denied.fingerprintHash,
        operatorConfirm: removeDenylistConfirmToken(denied.fingerprintHash),
      });
      assert.equal(removed.status, "denylist_removed");
      assert.equal((await store.loadDenylist()).includes(denied.fingerprintHash), false);
      assert.equal((await store.loadDenylist()).includes("cd".repeat(32)), true);
      const stillDenied = await store.loadStampByBotId(profileId);
      assert.equal(stillDenied.record.stamp.denied, 1);
      assert.equal(stillDenied.record.bodyHex, denied.bodyHex);

      const cliOk = spawnSync(
        process.execPath,
        [
          path.join(appRoot, "scripts/issue-bot-stamps.mjs"),
          "--store",
          filePath,
          "--remove-denylist",
          "cd".repeat(32),
          "--operator-confirm",
          removeDenylistConfirmToken("cd".repeat(32)),
        ],
        { encoding: "utf8" },
      );
      assert.equal(cliOk.status, 0, cliOk.stderr);
      assert.deepEqual(await store.loadDenylist(), []);
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads a legacy v1 file store and fails closed on a corrupt denylist", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-deny-legacy-"));
    const filePath = path.join(dir, "store.json");
    try {
      const writer = createFileStampStore(filePath);
      const bot = makeWallet();
      const attestor = makeWallet();
      const anchor = createMemoryAnchor({ included: true });
      try {
        await issueBotStamps(
          issueArgs({ profileId: "qa-bot-legacy", bot, attestor, store: writer, anchor }),
        );
      } finally {
        wipeAll(bot, attestor);
      }
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      delete parsed.denylist;
      await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      const legacy = createFileStampStore(filePath);
      const legacyRecords = await legacy.listRecords();
      assert.equal(legacyRecords.length, 1);
      assert.deepEqual(await legacy.loadDenylist(), []);

      parsed.denylist = "corrupt";
      await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      const corrupt = createFileStampStore(filePath);
      await assert.rejects(() => corrupt.loadDenylist(), (err) => err.code === "bad_denylist");
      await assert.rejects(() => corrupt.putRecord(legacyRecords[0]), (err) => err.code === "bad_denylist");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("denylist KV sync and gate", () => {
  it("carries the stored denylist through KV sync without listing keys on read", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-deny-kv-"));
    const storePath = path.join(dir, "store.json");
    const store = createFileStampStore(storePath);
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    try {
      await issueBotStamps(
        issueArgs({ profileId: "qa-bot-deny-kv", bot, attestor, store, anchor }),
      );
      const stored = await store.loadStampByBotId("qa-bot-deny-kv");
      await store.addDenylistEntries([stored.record.fingerprintHash]);
      const outPath = path.join(dir, "bulk.json");
      const exported = await exportStampStoreToKvBulkFile(storePath, outPath);
      assert.equal(exported.entries.some((entry) => entry.key === KV_DENYLIST_KEY), true);
      assert.equal(exported.layout.denylist.includes(stored.record.fingerprintHash), true);
      const kv = makeKv();
      await populateKvFromBulk(kv, exported.entries);
      const kvStore = createKvStampStore(kv);
      kv.lists = 0;
      kv.gets = [];
      assert.deepEqual(await kvStore.loadDenylist(), [stored.record.fingerprintHash]);
      assert.equal(kv.lists, 0);
      assert.equal(kv.gets.includes(KV_LAYOUT_KEY), true);
      assert.equal(kv.gets.includes(KV_DENYLIST_KEY), true);

      const marker = JSON.parse(kv.data.get(KV_LAYOUT_KEY));
      marker.version = KV_LAYOUT_VERSION_V1;
      marker.layout = KV_LAYOUT_ID_V1;
      delete marker.denylist;
      delete marker.denylistCount;
      kv.data.set(KV_LAYOUT_KEY, JSON.stringify(marker));
      kv.data.delete(KV_DENYLIST_KEY);
      for (const [key, value] of [...kv.data.entries()]) {
        if (key === KV_LAYOUT_KEY) continue;
        const envelope = JSON.parse(value);
        envelope.version = KV_LAYOUT_VERSION_V1;
        envelope.layout = KV_LAYOUT_ID_V1;
        kv.data.set(key, JSON.stringify(envelope));
      }
      const legacyKv = createKvStampStore(kv);
      assert.equal((await legacyKv.loadStamp(stored.record.fingerprintHash)).record.botId, "qa-bot-deny-kv");
      assert.deepEqual(await legacyKv.loadDenylist(), []);
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses stored denylist entries on Worker gate verify and unions AGENTBV_DENYLIST_JSON", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {} });
    const bot = makeWallet();
    const other = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const worker = createBotRegistrationWorker({
      connectTcp: async () => {
        throw new Error("tcp should not run");
      },
    });
    const now = Math.floor(Date.now() / 1000);
    try {
      await issueBotStamps(
        issueArgs({ profileId: "qa-bot-deny-gate", bot, attestor, store, anchor, now }),
      );
      await issueBotStamps(
        issueArgs({ profileId: "qa-bot-deny-env", bot: other, attestor, store, anchor, now }),
      );
      const stored = await store.loadStampByBotId("qa-bot-deny-gate");
      const envBot = await store.loadStampByBotId("qa-bot-deny-env");
      await store.addDenylistEntries([stored.record.fingerprintHash]);
      const snapshot = await store.snapshot();
      const proof = createBotAuthProof({
        botWallet: bot,
        action: "gate",
        nonce: "33".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      const denied = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: bot.publicKeyHex, botProof: proof }),
        }),
        {
          TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
          AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
          AGENTBV_REPLAY_GUARD: replayGuard({}),
        },
      );
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).code, "denied");

      const otherProof = createBotAuthProof({
        botWallet: other,
        action: "gate",
        nonce: "44".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      const unionDenied = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: other.publicKeyHex, botProof: otherProof }),
        }),
        {
          TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
          AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
          AGENTBV_DENYLIST_JSON: JSON.stringify([envBot.record.fingerprintHash]),
          AGENTBV_REPLAY_GUARD: replayGuard({}),
        },
      );
      assert.equal(unionDenied.status, 403);
      assert.equal((await unionDenied.json()).code, "denied");

      const stillStored = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: bot.publicKeyHex, botProof: proof }),
        }),
        {
          TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
          AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
          AGENTBV_DENYLIST_JSON: JSON.stringify([]),
          AGENTBV_REPLAY_GUARD: replayGuard({}),
        },
      );
      assert.equal(stillStored.status, 403);
      assert.equal((await stillStored.json()).code, "denied");

      const corrupt = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: bot.publicKeyHex, botProof: proof }),
        }),
        {
          TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
          AGENTBV_STAMP_STORE_JSON: JSON.stringify({ ...snapshot, denylist: "corrupt" }),
          AGENTBV_REPLAY_GUARD: replayGuard({}),
        },
      );
      assert.equal(corrupt.status, 503);
      assert.equal((await corrupt.json()).code, "gate_unconfigured");
    } finally {
      wipeAll(bot, other, attestor);
    }
  });

  it("fails closed when a KV denylist is present but corrupt", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-deny-kv-corrupt-"));
    const storePath = path.join(dir, "store.json");
    const fileStore = createFileStampStore(storePath);
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    try {
      await issueBotStamps(
        issueArgs({ profileId: "qa-bot-deny-kv-corrupt", bot, attestor, store: fileStore, anchor }),
      );
      const exported = await exportStampStoreToKvBulkFile(storePath, path.join(dir, "bulk.json"));
      const kv = makeKv();
      await populateKvFromBulk(kv, exported.entries);
      kv.data.set(KV_DENYLIST_KEY, "{");
      const store = createKvStampStore(kv);
      await assert.rejects(() => store.loadDenylist(), (err) => err.code === "bot_key_lookup_failed");
      const proof = createBotAuthProof({
        botWallet: bot,
        action: "gate",
        nonce: "55".repeat(16),
        timestamp: NOW,
      });
      const result = await verifyRegisteredBot({
        botPublicKeyHex: bot.publicKeyHex,
        botProof: proof,
        now: NOW,
        store,
        replayStore: createMemoryReplayStore(),
        trustedAttestorVkHex: attestor.publicKeyHex,
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "gate_unconfigured");
    } finally {
      wipeAll(bot, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("historical fingerprint denylist", () => {
  it("blocks rerun, renewal, reinstatement, and the gate when history carries the denylisted fingerprint", async () => {
    const bot = makeWallet();
    const attestor = makeWallet();
    const profileId = "qa-bot-deny-history";
    try {
      const live = await historyOnlyStore({ profileId, bot, attestor });
      await live.store.addDenylistEntries([live.oldFingerprint]);
      const rerun = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store: live.store,
          anchor: live.anchor,
          extra: { agentId: 99 },
        }),
      );
      assert.equal(rerun.results[0].status, "skipped_denied");
      const renewed = await issueBotStamps(
        issueArgs({
          profileId,
          bot,
          attestor,
          store: live.store,
          anchor: live.anchor,
          extra: { agentId: 99, issue: { renew: true } },
        }),
      );
      assert.equal(renewed.results[0].status, "skipped_denied");

      const deniedLive = await historyOnlyStore({ profileId, bot, attestor, denied: 1 });
      await deniedLive.store.addDenylistEntries([deniedLive.oldFingerprint]);
      await assert.rejects(
        () =>
          reinstateBotStamp({
            profileId,
            operatorConfirm: reinstateConfirmToken(profileId),
            registrations: [synthRegistration(profileId)],
            baseAgentIds: { [profileId]: 99 },
            botVerifyingKeys: publicKeyMap(profileId, bot),
            attestorVerifyingKeyHex: attestor.publicKeyHex,
            signStamp: signWithWallet(attestor),
            anchorSubmitter: deniedLive.anchor,
            store: deniedLive.store,
            now: NOW,
          }),
        (err) => err.code === "denylist_refused",
      );

      const proof = createBotAuthProof({
        botWallet: bot,
        action: "gate",
        nonce: "66".repeat(16),
        timestamp: NOW,
      });
      const gated = await verifyRegisteredBot({
        botPublicKeyHex: bot.publicKeyHex,
        botProof: proof,
        now: NOW,
        store: live.store,
        replayStore: createMemoryReplayStore(),
        trustedAttestorVkHex: attestor.publicKeyHex,
      });
      assert.equal(gated.code, "denied");
    } finally {
      wipeAll(bot, attestor);
    }
  });
});
