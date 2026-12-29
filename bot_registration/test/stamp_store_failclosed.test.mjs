import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BASE_SEPOLIA_ERC8004_REGISTRY } from "../src/botIdentity.mjs";
import {
  KV_LAYOUT_KEY,
  KV_STORE_KEY,
  createKvStampStore,
  createSnapshotStampStore,
} from "../src/stampStore.mjs";
import { createFileStampStore } from "../src/stampFileStore.mjs";
import { exportStampStoreToKvBulkFile } from "../src/stampKvSync.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sampleRecord({ botId, fingerprintHash, botAddress, denied = 0 }) {
  return {
    botId,
    botAddress,
    fingerprintHash,
    identityPreimage: {
      profileId: botId,
      botAddress,
      erc8004AgentId: "7",
      erc8004Registry: BASE_SEPOLIA_ERC8004_REGISTRY,
      sourceChainId: 84532,
    },
    stamp: {
      thyreosChainId: "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6",
      sourceChainId: 84532,
      fingerprintHash,
      botId,
      scoringMode: 1,
      attestationGrade: 1,
      denied,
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
    denied,
  };
}

function makeKv(initial = new Map()) {
  const data = initial;
  return {
    data,
    lists: 0,
    async get(key) {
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

function snapshotKv(kv) {
  return JSON.stringify([...kv.data.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

describe("fail-closed stamp stores", () => {
  it("writes and reads a genuinely new empty file store", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-new-file-"));
    const filePath = path.join(dir, "store.json");
    try {
      const store = createFileStampStore(filePath);
      const record = sampleRecord({
        botId: "synth-bot-new",
        fingerprintHash: "21".repeat(32),
        botAddress: "31".repeat(32),
      });
      await store.putRecord(record);
      const loaded = await store.loadStamp(record.fingerprintHash);
      assert.equal(loaded.record.botId, "synth-bot-new");
      assert.equal((await store.listRecords()).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses writes to an existing empty, truncated, or corrupt file and leaves denied records unchanged", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-bad-file-"));
    const filePath = path.join(dir, "store.json");
    try {
      const store = createFileStampStore(filePath);
      const denied = sampleRecord({
        botId: "synth-bot-denied",
        fingerprintHash: "22".repeat(32),
        botAddress: "32".repeat(32),
        denied: 1,
      });
      await store.putRecord(denied);
      const original = await readFile(filePath, "utf8");
      assert.equal(JSON.parse(original).records[denied.fingerprintHash].stamp.denied, 1);

      const replacement = sampleRecord({
        botId: "synth-bot-other",
        fingerprintHash: "23".repeat(32),
        botAddress: "33".repeat(32),
      });

      await writeFile(filePath, "", "utf8");
      await assert.rejects(() => store.putRecord(replacement), (err) => err.code === "bad_store");
      assert.equal(await readFile(filePath, "utf8"), "");

      await writeFile(filePath, "{", "utf8");
      await assert.rejects(() => store.putRecord(replacement), (err) => err.code === "bad_store");
      assert.equal(await readFile(filePath, "utf8"), "{");

      await writeFile(filePath, JSON.stringify({ version: 1 }), "utf8");
      await assert.rejects(() => store.putRecord(replacement), (err) => err.code === "bad_store");
      assert.equal(await readFile(filePath, "utf8"), JSON.stringify({ version: 1 }));

      await writeFile(filePath, original, "utf8");
      const restored = createFileStampStore(filePath);
      const loaded = await restored.loadStamp(denied.fingerprintHash);
      assert.equal(loaded.record.stamp.denied, 1);
      assert.equal(loaded.record.botId, "synth-bot-denied");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes a valid empty JSON file store and refuses snapshot null or empty input", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-empty-json-"));
    const filePath = path.join(dir, "store.json");
    try {
      await writeFile(filePath, `${JSON.stringify({ version: 1, records: {} }, null, 2)}\n`, "utf8");
      const store = createFileStampStore(filePath);
      const record = sampleRecord({
        botId: "synth-bot-empty-json",
        fingerprintHash: "24".repeat(32),
        botAddress: "34".repeat(32),
      });
      await store.putRecord(record);
      assert.equal((await store.loadStamp(record.fingerprintHash)).record.botId, "synth-bot-empty-json");

      const snapshot = createSnapshotStampStore();
      await snapshot.putRecord(record);
      assert.equal((await snapshot.listRecords()).length, 1);
      assert.throws(() => createSnapshotStampStore(null), (err) => err.code === "bad_store");
      assert.throws(() => createSnapshotStampStore(""), (err) => err.code === "bad_store");
      assert.throws(() => createSnapshotStampStore("null"), (err) => err.code === "bad_store");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializes a new empty KV namespace and refuses inconsistent writes without dropping denied records", async () => {
    const kv = makeKv();
    const store = createKvStampStore(kv);
    const denied = sampleRecord({
      botId: "synth-bot-kv-denied",
      fingerprintHash: "25".repeat(32),
      botAddress: "35".repeat(32),
      denied: 1,
    });
    await store.putRecord(denied);
    const loaded = await store.loadStamp(denied.fingerprintHash);
    assert.equal(loaded.record.stamp.denied, 1);
    assert.equal(kv.lists > 0, true);

    const other = sampleRecord({
      botId: "synth-bot-kv-other",
      fingerprintHash: "26".repeat(32),
      botAddress: "36".repeat(32),
    });

    const beforeCorrupt = snapshotKv(kv);
    kv.data.set(KV_LAYOUT_KEY, "{");
    const afterMarkerCorrupt = snapshotKv(kv);
    await assert.rejects(() => store.putRecord(other), (err) => err.code === "bot_key_lookup_failed");
    assert.equal(snapshotKv(kv), afterMarkerCorrupt);
    assert.equal(kv.data.get(`fp:${denied.fingerprintHash}`).includes("synth-bot-kv-denied"), true);

    kv.data.delete(KV_LAYOUT_KEY);
    const afterMissingMarker = snapshotKv(kv);
    await assert.rejects(() => store.putRecord(other), (err) => err.code === "bot_key_lookup_failed");
    assert.equal(snapshotKv(kv), afterMissingMarker);
    assert.equal([...kv.data.keys()].some((key) => key.startsWith("fp:")), true);

    const listed = JSON.parse(beforeCorrupt);
    kv.data.clear();
    for (const [key, value] of listed) kv.data.set(key, value);
    kv.data.set(KV_STORE_KEY, "{}");
    kv.data.delete(KV_LAYOUT_KEY);
    const afterLegacy = snapshotKv(kv);
    await assert.rejects(() => store.putRecord(other), (err) => err.code === "bot_key_lookup_failed");
    assert.equal(snapshotKv(kv), afterLegacy);

    const noList = {
      data: new Map(),
      async get(key) {
        return this.data.has(key) ? this.data.get(key) : null;
      },
      async put(key, value) {
        this.data.set(key, value);
      },
    };
    const unlistable = createKvStampStore(noList);
    await assert.rejects(
      () => unlistable.putRecord(other),
      (err) => err.code === "bot_key_lookup_failed",
    );
    assert.equal(noList.data.size, 0);
    const initialized = createKvStampStore(noList, { allowInitialize: true });
    await initialized.putRecord(other);
    assert.equal((await initialized.loadStamp(other.fingerprintHash)).record.botId, "synth-bot-kv-other");
  });

  it("refuses to sync a missing source store and refuses issuer CLI create without --init-store", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-sync-missing-"));
    try {
      const missing = path.join(dir, "missing.json");
      await assert.rejects(
        () => exportStampStoreToKvBulkFile(missing, path.join(dir, "out.json")),
        (err) => err.code === "stamp_store_missing",
      );
      const sync = spawnSync(
        process.execPath,
        [path.join(appRoot, "scripts/sync-stamp-store-kv.mjs"), "--store", missing, "--out", path.join(dir, "cli.json")],
        { encoding: "utf8" },
      );
      assert.equal(sync.status, 1);
      assert.equal(sync.stderr.includes("stamp_store_missing"), true);

      const registrations = path.join(dir, "registrations.json");
      const agentIds = path.join(dir, "agent-ids.json");
      const verifyingKeys = path.join(dir, "bot-vks.json");
      await writeFile(registrations, "[]\n", "utf8");
      await writeFile(agentIds, "{}\n", "utf8");
      await writeFile(verifyingKeys, "{}\n", "utf8");
      const issuer = spawnSync(
        process.execPath,
        [
          path.join(appRoot, "scripts/issue-bot-stamps.mjs"),
          "--registrations",
          registrations,
          "--base-agent-ids",
          agentIds,
          "--bot-verifying-keys",
          verifyingKeys,
          "--attestor-vk-hex",
          "00".repeat(2592),
          "--store",
          missing,
          "--dry-run",
        ],
        { encoding: "utf8" },
      );
      assert.equal(issuer.status, 1);
      assert.equal(issuer.stderr.includes("stamp_store_missing"), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
