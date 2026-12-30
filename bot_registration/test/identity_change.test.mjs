import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import {
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  deriveThyreosAddress,
  hexToBytes,
  signAnchor,
  signHandshake,
} from "../shared/thyreos-client/wallet.mjs";
import {
  KV_LAYOUT_KEY,
  createKvStampStore,
  createSnapshotStampStore,
} from "../src/stampStore.mjs";
import { createFileStampStore } from "../src/stampFileStore.mjs";
import { exportStampStoreToKvBulkFile, populateKvFromBulk } from "../src/stampKvSync.mjs";
import {
  issueBotStamps,
  reinstateBotStamp,
  reinstateConfirmToken,
  signedStampMessage,
  STAMP_CONTEXT,
} from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/stampCodec.mjs";
import { createBotAuthProof, verifyRegisteredBot } from "../src/botGate.mjs";
import { createMemoryReplayStore } from "../src/replayStore.mjs";
import { submitGatedBotAnchor } from "../src/botAnchorClient.mjs";
import {
  AgentBvGatedSession,
  AgentBvReplayGuard,
  ThyreosNodeSession,
  createBotRegistrationWorker,
} from "../worker.mjs";
import {
  createMemoryAnchor,
  makeWallet,
  publicKeyMap,
  signWithWallet,
  synthRegistration,
  wipeAll,
} from "./bot_test_helpers.mjs";

const NOW = 1_800_000_000;
const OriginalResponse = globalThis.Response;

class TestResponse extends OriginalResponse {
  constructor(body, init = {}) {
    if (init && init.status === 101) {
      super(null, { status: 200, headers: init.headers });
      Object.defineProperty(this, "status", { value: 101 });
      this.webSocket = init.webSocket;
      return;
    }
    super(body, init);
  }
}

class MemorySocket {
  constructor() {
    this.listeners = { message: [], close: [], error: [], open: [] };
    this.peer = null;
    this.readyState = 1;
  }
  accept() {
    this.readyState = 1;
  }
  send(data) {
    const peer = this.peer;
    queueMicrotask(() => {
      for (const fn of peer.listeners.message) fn({ data });
    });
  }
  close() {
    this.readyState = 3;
    queueMicrotask(() => {
      for (const fn of this.listeners.close) fn({});
      if (this.peer) {
        for (const fn of this.peer.listeners.close) fn({});
      }
    });
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
}

function installTestGlobals() {
  globalThis.Response = TestResponse;
  globalThis.WebSocketPair = class {
    constructor() {
      const client = new MemorySocket();
      const server = new MemorySocket();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
    }
  };
}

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

function doNamespace(Class, env, { singleton = false } = {}) {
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
      const instance = singleton
        ? shared || (shared = new Class({ storage }, env))
        : new Class({ storage: memoryStorage() }, env);
      return {
        fetch: (request, init) =>
          instance.fetch(request instanceof Request ? request : new Request(request, init)),
      };
    },
  };
}

function connectTcpFactory(port, counter) {
  return () => {
    counter.count += 1;
    const socket = net.connect({ host: "127.0.0.1", port });
    const opened = new Promise((resolve, reject) => {
      socket.once("connect", () => resolve({ remoteAddress: `127.0.0.1:${port}` }));
      socket.once("error", reject);
    });
    const readable = new ReadableStream({
      start(controller) {
        socket.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk)));
        socket.on("end", () => {
          try {
            controller.close();
          } catch {
            // Stream may already be closed.
          }
        });
        socket.on("error", (err) => controller.error(err));
      },
      cancel() {
        socket.destroy();
      },
    });
    const writable = new WritableStream({
      write(chunk) {
        return new Promise((resolve, reject) => {
          socket.write(Buffer.from(chunk), (err) => (err ? reject(err) : resolve()));
        });
      },
      close() {
        socket.end();
      },
      abort() {
        socket.destroy();
      },
    });
    return {
      readable,
      writable,
      opened,
      close: async () => {
        socket.end();
      },
    };
  };
}

function startConnectionBoundNode() {
  const commands = { auth: 0, submit: 0 };
  const server = net.createServer((socket) => {
    let buffer = "";
    let challenge = null;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        if (line === "CHAIN") {
          socket.write(`CHAIN ${PINNED_CHAIN_ID}\n`);
          continue;
        }
        if (line === "CHALLENGE") {
          challenge = randomBytes(32).toString("hex");
          socket.write(`CHALLENGE ${challenge}\n`);
          continue;
        }
        if (line.startsWith("AUTH ")) {
          commands.auth += 1;
          const nonce = line.trim().split(/\s+/).at(-1);
          if (!challenge || nonce !== challenge) {
            socket.write("REJECT replay\n");
            continue;
          }
          challenge = null;
          socket.write("ADMIT sess1 tok1\n");
          continue;
        }
        if (line.startsWith("SUBMIT ")) {
          commands.submit += 1;
          const parts = line.trim().split(/\s+/);
          const commitment = parts[1];
          const nonce = Number(parts[3]);
          const publicKey = parts[5];
          const sender = deriveThyreosAddress(hexToBytes(publicKey));
          const message = buildAnchorMessage({
            chainIdHex: PINNED_CHAIN_ID,
            senderAddress: sender,
            commitment,
            nonce,
          });
          socket.write(`OK ${bytesToHex(computeAnchorTxId(message))}\n`);
          continue;
        }
        socket.write("ERR unknown\n");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, commands });
    });
  });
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
    denied: 1,
  };
  await store.putRecord(deniedRecord);
  return deniedRecord;
}

function addressOf(wallet) {
  return wallet.addressHex || bytesToHex(deriveThyreosAddress(wallet.publicKey));
}

async function assertCurrentOnly(store, { profileId, currentFingerprint, oldFingerprint, currentAddress, oldAddress }) {
  const current = await store.loadStamp(currentFingerprint);
  assert.equal(current.record.botId, profileId);
  assert.equal(current.record.fingerprintHash, currentFingerprint);
  assert.equal(await store.loadStamp(oldFingerprint), null);
  assert.equal((await store.loadStampByBotId(profileId)).record.fingerprintHash, currentFingerprint);
  assert.equal((await store.loadStampByBotAddress(currentAddress)).record.fingerprintHash, currentFingerprint);
  if (oldAddress && oldAddress !== currentAddress) {
    assert.equal(await store.loadStampByBotAddress(oldAddress), null);
  }
  const records = (await store.listRecords()).filter((record) => record.botId === profileId);
  assert.equal(records.length, 1);
  assert.equal(records[0].fingerprintHash, currentFingerprint);
  const historyFingerprints = (records[0].history || []).map((entry) => entry.fingerprintHash);
  assert.equal(historyFingerprints.includes(oldFingerprint), true);
}

async function gateResult({ bot, attestor, store, fingerprintHash, now = NOW }) {
  const proof = createBotAuthProof({
    botWallet: bot,
    action: "gate",
    nonce: randomBytes(16).toString("hex"),
    timestamp: now,
  });
  if (fingerprintHash) proof.fingerprintHash = fingerprintHash;
  return verifyRegisteredBot({
    botPublicKeyHex: bot.publicKeyHex,
    botProof: proof,
    now,
    store,
    replayStore: createMemoryReplayStore(),
    trustedAttestorVkHex: attestor.publicKeyHex,
  });
}

describe("identity change keeps one current record", () => {
  it("replaces the previous identity for a new key and the same key across file, snapshot, and KV stores", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-id-change-"));
    const attestor = makeWallet();
    try {
      for (const kind of ["file", "snapshot", "kv"]) {
        const botA = makeWallet();
        const botB = makeWallet();
        const anchor = createMemoryAnchor({ included: true });
        const profileId = `qa-bot-id-${kind}`;
        let store;
        let kv;
        if (kind === "file") store = createFileStampStore(path.join(dir, `${kind}.json`));
        if (kind === "snapshot") store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
        if (kind === "kv") {
          kv = makeKv();
          store = createKvStampStore(kv);
        }
        try {
          const first = await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor }));
          assert.equal(first.results[0].status, "issued");
          const original = await store.loadStampByBotId(profileId);
          const changedKey = await issueBotStamps(
            issueArgs({
              profileId,
              bot: botB,
              attestor,
              store,
              anchor,
              extra: { agentId: 11, issue: { renew: true } },
            }),
          );
          assert.equal(changedKey.results[0].status, "issued");
          const afterKey = await store.loadStampByBotId(profileId);
          await assertCurrentOnly(store, {
            profileId,
            currentFingerprint: afterKey.record.fingerprintHash,
            oldFingerprint: original.record.fingerprintHash,
            currentAddress: addressOf(botB),
            oldAddress: addressOf(botA),
          });
          assert.equal((await gateResult({ bot: botA, attestor, store })).ok, false);
          assert.equal((await gateResult({ bot: botB, attestor, store })).ok, true);

          const sameKey = await issueBotStamps(
            issueArgs({
              profileId,
              bot: botB,
              attestor,
              store,
              anchor,
              extra: { agentId: 99, issue: { renew: true } },
            }),
          );
          assert.equal(sameKey.results[0].status, "issued");
          const afterAgent = await store.loadStampByBotId(profileId);
          await assertCurrentOnly(store, {
            profileId,
            currentFingerprint: afterAgent.record.fingerprintHash,
            oldFingerprint: afterKey.record.fingerprintHash,
            currentAddress: addressOf(botB),
            oldAddress: addressOf(botB),
          });
          assert.equal(afterAgent.record.history.some((entry) => entry.fingerprintHash === original.record.fingerprintHash), true);
          assert.equal((await store.loadDenylist()).length, 0);
        } finally {
          wipeAll(botA, botB);
        }
      }
    } finally {
      wipeAll(attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not revive an older stamp on A to B to A and keeps merged history", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-aba";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor }));
      const first = await store.loadStampByBotId(profileId);
      await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      const second = await store.loadStampByBotId(profileId);
      const back = await issueBotStamps(
        issueArgs({ profileId, bot: botA, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      assert.equal(back.results[0].status, "issued");
      const current = await store.loadStampByBotId(profileId);
      assert.equal(current.record.fingerprintHash, first.record.fingerprintHash);
      assert.equal(current.record.stamp.sequence, 3);
      assert.notEqual(current.record.bodyHex, first.record.bodyHex);
      assert.equal(await store.loadStamp(second.record.fingerprintHash), null);
      assert.equal((await store.loadStamp(first.record.fingerprintHash)).record.stamp.sequence, 3);
      assert.equal(current.record.history.some((entry) => entry.fingerprintHash === second.record.fingerprintHash), true);
      assert.equal((await gateResult({ bot: botB, attestor, store })).ok, false);
      assert.equal((await gateResult({ bot: botA, attestor, store })).ok, true);
      assert.equal((await store.listRecords()).length, 1);
    } finally {
      wipeAll(botA, botB, attestor);
    }
  });

  it("writes nothing on a dry-run identity change", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-id-dry-"));
    const storePath = path.join(dir, "store.json");
    const store = createFileStampStore(storePath);
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-id-dry";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor }));
      const before = await readFile(storePath, "utf8");
      const dry = await issueBotStamps(
        issueArgs({
          profileId,
          bot: botB,
          attestor,
          store,
          anchor,
          extra: { issue: { dryRun: true, renew: true } },
        }),
      );
      assert.equal(dry.results[0].status, "signed_dry_run");
      assert.equal(await readFile(storePath, "utf8"), before);
      const still = await store.loadStampByBotId(profileId);
      assert.equal(still.record.botAddress, addressOf(botA));
    } finally {
      wipeAll(botA, botB, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("identity change denial, denylist, and reinstatement", () => {
  it("keeps a denied bot denied when the next registration changes identity", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-id-denied";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor }));
      const denied = await denyStoredBot(store, attestor, profileId);
      const rerun = await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store, anchor, extra: { agentId: 99, issue: { renew: true } } }),
      );
      assert.equal(rerun.results[0].status, "skipped_denied");
      const after = await store.loadStampByBotId(profileId);
      assert.equal(after.record.bodyHex, denied.bodyHex);
      assert.equal(after.record.stamp.denied, 1);
      assert.equal((await store.listRecords()).length, 1);
    } finally {
      wipeAll(botA, botB, attestor);
    }
  });

  it("blocks issuance, renewal, reinstatement, and the gate for current and historical fingerprints", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-id-denyfp";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor }));
      const first = await store.loadStampByBotId(profileId);
      await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      const current = await store.loadStampByBotId(profileId);
      await store.addDenylistEntries([current.record.fingerprintHash]);
      const deniedCurrent = await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      assert.equal(deniedCurrent.results[0].status, "skipped_denied");
      assert.equal((await gateResult({ bot: botB, attestor, store })).code, "denied");

      await store.removeDenylistEntry(current.record.fingerprintHash);
      await store.addDenylistEntries([first.record.fingerprintHash]);
      const deniedHistory = await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      assert.equal(deniedHistory.results[0].status, "skipped_denied");
      assert.equal((await gateResult({ bot: botB, attestor, store })).code, "denied");

      const deniedRecord = await denyStoredBot(store, attestor, profileId);
      await assert.rejects(
        () =>
          reinstateBotStamp({
            profileId,
            operatorConfirm: reinstateConfirmToken(profileId),
            registrations: [synthRegistration(profileId)],
            baseAgentIds: { [profileId]: 11 },
            botVerifyingKeys: publicKeyMap(profileId, botA),
            attestorVerifyingKeyHex: attestor.publicKeyHex,
            signStamp: signWithWallet(attestor),
            anchorSubmitter: anchor,
            store,
            now: NOW,
          }),
        (err) => err.code === "denylist_refused",
      );
      await store.removeDenylistEntry(first.record.fingerprintHash);
      const reinstated = await reinstateBotStamp({
        profileId,
        operatorConfirm: reinstateConfirmToken(profileId),
        registrations: [synthRegistration(profileId)],
        baseAgentIds: { [profileId]: 77 },
        botVerifyingKeys: publicKeyMap(profileId, botA),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store,
        now: NOW,
      });
      assert.equal(reinstated.status, "reinstated");
      const after = await store.loadStampByBotId(profileId);
      assert.equal(after.record.stamp.denied, 0);
      assert.equal(after.record.history.some((entry) => entry.fingerprintHash === first.record.fingerprintHash), true);
      assert.equal(after.record.history.some((entry) => entry.fingerprintHash === current.record.fingerprintHash), true);
      assert.equal(await store.loadStamp(deniedRecord.fingerprintHash), null);
      assert.equal((await gateResult({ bot: botB, attestor, store })).ok, false);
      assert.equal((await gateResult({ bot: botA, attestor, store })).ok, true);
    } finally {
      wipeAll(botA, botB, attestor);
    }
  });
});

describe("legacy duplicate records", () => {
  it("resolves duplicate bot records on read and persists consolidation on the next write", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "abv-id-dup-"));
    const storePath = path.join(dir, "store.json");
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-id-dup";
    try {
      const source = createSnapshotStampStore({ version: 1, records: {}, denylist: ["aa".repeat(32)] });
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store: source, anchor }));
      const first = await source.loadStampByBotId(profileId);
      await issueBotStamps(
        issueArgs({
          profileId,
          bot: botB,
          attestor,
          store: source,
          anchor,
          extra: { issue: { renew: true } },
        }),
      );
      const second = await source.loadStampByBotId(profileId);
      const other = makeWallet();
      try {
        await issueBotStamps(issueArgs({ profileId: "qa-bot-id-other", bot: other, attestor, store: source, anchor }));
        const unrelated = await source.loadStampByBotId("qa-bot-id-other");
        await writeFile(
          storePath,
          `${JSON.stringify(
            {
              version: 1,
              records: {
                [first.record.fingerprintHash]: first.record,
                [second.record.fingerprintHash]: { ...second.record, history: [] },
                [unrelated.record.fingerprintHash]: unrelated.record,
              },
              denylist: ["aa".repeat(32)],
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
        const before = await readFile(storePath, "utf8");
        const store = createFileStampStore(storePath);
        await assertCurrentOnly(store, {
          profileId,
          currentFingerprint: second.record.fingerprintHash,
          oldFingerprint: first.record.fingerprintHash,
          currentAddress: addressOf(botB),
          oldAddress: addressOf(botA),
        });
        assert.equal((await store.listRecords()).length, 2);
        assert.equal(await readFile(storePath, "utf8"), before);
        const dry = await issueBotStamps(
          issueArgs({
            profileId,
            bot: botB,
            attestor,
            store,
            anchor,
            extra: { issue: { dryRun: true } },
          }),
        );
        assert.equal(["signed_dry_run", "skipped_already_anchored"].includes(dry.results[0].status), true);
        assert.equal(await readFile(storePath, "utf8"), before);
        await store.addDenylistEntries(["bb".repeat(32)]);
        const persisted = JSON.parse(await readFile(storePath, "utf8"));
        assert.equal(Object.keys(persisted.records).length, 2);
        assert.equal(persisted.records[second.record.fingerprintHash].history.some((entry) => entry.fingerprintHash === first.record.fingerprintHash), true);
        assert.equal(persisted.denylist.includes("aa".repeat(32)), true);
        assert.equal(persisted.denylist.includes("bb".repeat(32)), true);
        assert.equal(persisted.records[unrelated.record.fingerprintHash].botId, "qa-bot-id-other");
      } finally {
        wipeAll(other);
      }
    } finally {
      wipeAll(botA, botB, attestor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when duplicate records share the latest sequence", async () => {
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const source = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
    const profileId = "qa-bot-id-ambig";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store: source, anchor }));
      const first = await source.loadStampByBotId(profileId);
      await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store: source, anchor, extra: { issue: { renew: true } } }),
      );
      const second = await source.loadStampByBotId(profileId);
      const ambiguous = {
        version: 1,
        records: {
          [first.record.fingerprintHash]: { ...first.record, stamp: { ...first.record.stamp, sequence: 2 } },
          [second.record.fingerprintHash]: second.record,
        },
        denylist: [],
      };
      assert.throws(() => createSnapshotStampStore(ambiguous), (err) => err.code === "bad_store");
    } finally {
      wipeAll(botA, botB, attestor);
    }
  });

  it("does not let a superseded denial override a newer reinstatement", async () => {
    const bot = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const source = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
    const profileId = "qa-bot-id-legacy-reinst";
    try {
      await issueBotStamps(issueArgs({ profileId, bot, attestor, store: source, anchor }));
      const denied = await denyStoredBot(source, attestor, profileId);
      await source.removeDenylistEntry?.(denied.fingerprintHash);
      const reinstated = await reinstateBotStamp({
        profileId,
        operatorConfirm: reinstateConfirmToken(profileId),
        registrations: [synthRegistration(profileId)],
        baseAgentIds: { [profileId]: 11 },
        botVerifyingKeys: publicKeyMap(profileId, bot),
        attestorVerifyingKeyHex: attestor.publicKeyHex,
        signStamp: signWithWallet(attestor),
        anchorSubmitter: anchor,
        store: source,
        now: NOW,
      });
      assert.equal(reinstated.status, "reinstated");
      const current = await source.loadStampByBotId(profileId);
      const store = createSnapshotStampStore({
        version: 1,
        records: {
          [denied.fingerprintHash]: denied,
          [current.record.fingerprintHash]: current.record,
        },
        denylist: [],
      });
      const loaded = await store.loadStampByBotId(profileId);
      assert.equal(loaded.record.stamp.denied, 0);
      assert.equal(loaded.record.stamp.sequence, current.record.stamp.sequence);
      const rerun = await issueBotStamps(issueArgs({ profileId, bot, attestor, store, anchor }));
      assert.equal(rerun.results[0].status, "skipped_already_anchored");
    } finally {
      wipeAll(bot, attestor);
    }
  });
});

describe("identity change gate, worker, human route, and KV sync", () => {
  let node;
  let tcp;
  let connectTcp;
  let worker;
  let tmp;

  before(async () => {
    installTestGlobals();
    node = await startConnectionBoundNode();
    tcp = { count: 0 };
    connectTcp = connectTcpFactory(node.port, tcp);
    worker = createBotRegistrationWorker({ connectTcp });
    tmp = await mkdtemp(path.join(os.tmpdir(), "abv-id-worker-"));
  });

  after(async () => {
    await new Promise((resolve) => node.server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  });

  it("refuses the old identity on gate verify and bot session, accepts the current identity, and keeps human-route refusal", async () => {
    const storePath = path.join(tmp, "store.json");
    const store = createFileStampStore(storePath);
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-id-worker";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor, now: Math.floor(Date.now() / 1000) }));
      const first = await store.loadStampByBotId(profileId);
      await issueBotStamps(
        issueArgs({
          profileId,
          bot: botB,
          attestor,
          store,
          anchor,
          now: Math.floor(Date.now() / 1000),
          extra: { issue: { renew: true } },
        }),
      );
      const current = await store.loadStampByBotId(profileId);
      const snapshot = await store.snapshot();
      const envBase = {
        ENFORCE_BOT_GATE: "true",
        REQUIRE_HUMAN_CHECK: "false",
        TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
        AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
        __TEST_CONNECT_TCP: connectTcp,
        AGENTBV_GATED_SESSION: null,
        AGENTBV_REPLAY_GUARD: null,
        THYREOS_NODE_SESSION: null,
      };
      envBase.AGENTBV_GATED_SESSION = doNamespace(AgentBvGatedSession, envBase);
      envBase.THYREOS_NODE_SESSION = doNamespace(ThyreosNodeSession, envBase);
      envBase.AGENTBV_REPLAY_GUARD = doNamespace(AgentBvReplayGuard, envBase, { singleton: true });

      const oldProof = createBotAuthProof({
        botWallet: botA,
        action: "gate",
        nonce: "11".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      const oldVerify = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: botA.publicKeyHex, botProof: oldProof }),
        }),
        envBase,
      );
      assert.equal(oldVerify.status, 403);

      const newProof = createBotAuthProof({
        botWallet: botB,
        action: "gate",
        nonce: "22".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      const newVerify = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: botB.publicKeyHex, botProof: newProof }),
        }),
        envBase,
      );
      assert.equal(newVerify.status, 200);
      assert.equal((await newVerify.json()).ok, true);

      function workerSocketImpl(env) {
        return class {
          constructor(url) {
            this.listeners = { open: [], message: [], close: [], error: [] };
            this.readyState = 0;
            const httpUrl = String(url).replace(/^ws/, "http");
            worker
              .fetch(new Request(httpUrl, { headers: { Upgrade: "websocket" } }), env)
              .then(async (resp) => {
                if (resp.status !== 101 || !resp.webSocket) {
                  this.readyState = 3;
                  for (const fn of this.listeners.error) fn({});
                  for (const fn of this.listeners.close) fn({});
                  return;
                }
                this.inner = resp.webSocket;
                this.readyState = 1;
                this.inner.addEventListener("message", (event) => {
                  for (const fn of this.listeners.message) fn(event);
                });
                this.inner.addEventListener("close", (event) => {
                  this.readyState = 3;
                  for (const fn of this.listeners.close) fn(event);
                });
                for (const fn of this.listeners.open) fn({});
              })
              .catch((err) => {
                for (const fn of this.listeners.error) fn(err);
              });
          }
          send(data) {
            this.inner.send(data);
          }
          close() {
            this.inner?.close();
          }
          addEventListener(type, fn) {
            this.listeners[type].push(fn);
          }
        };
      }

      const beforeOld = tcp.count;
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: botA,
            commitmentHex: first.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(envBase),
          }),
        (err) => err.code === "stamp_not_found" || err.code === "bot_key_mismatch",
      );
      assert.equal(tcp.count, beforeOld);

      const anchored = await submitGatedBotAnchor({
        wallet: botB,
        commitmentHex: current.commitmentHex,
        nonce: 0,
        relayBase: "https://agentbv.test",
        webSocketImpl: workerSocketImpl(envBase),
      });
      assert.equal(anchored.ok, true);

      const exported = await exportStampStoreToKvBulkFile(storePath, path.join(tmp, "bulk.json"));
      const kv = makeKv();
      await populateKvFromBulk(kv, exported.entries);
      kv.lists = 0;
      const kvStore = createKvStampStore(kv);
      assert.equal(await kvStore.loadStamp(first.record.fingerprintHash), null);
      assert.equal((await kvStore.loadStampByBotAddress(addressOf(botB))).record.fingerprintHash, current.record.fingerprintHash);
      assert.equal(await kvStore.lookupKnownBotAddress(addressOf(botA)), true);
      assert.equal(kv.lists, 0);

      kv.data.set(`fp:${first.record.fingerprintHash}`, kv.data.get(`fp:${current.record.fingerprintHash}`));
      assert.equal(await kvStore.loadStamp(first.record.fingerprintHash), null);
      assert.equal((await gateResult({ bot: botB, attestor, store: kvStore, now: Math.floor(Date.now() / 1000) })).ok, true);

      const humanEnv = {
        ...envBase,
        AGENTBV_STAMP_STORE: kv,
        AGENTBV_STAMP_STORE_JSON: "",
      };
      async function submitHuman(wallet) {
        const opened = await worker.fetch(
          new Request("https://agentbv.test/api/thyreos/session", { headers: { Upgrade: "websocket" } }),
          humanEnv,
        );
        const ws = opened.webSocket;
        ws.accept();
        const challenge = await new Promise((resolve) => {
          ws.addEventListener("message", (event) => resolve(JSON.parse(event.data)));
        });
        const resultPromise = new Promise((resolve) => {
          ws.addEventListener("message", (event) => {
            const parsed = JSON.parse(event.data);
            if (parsed.type === "result") resolve(parsed);
          });
        });
        const handshake = signHandshake({
          wallet,
          chainIdHex: PINNED_CHAIN_ID,
          challengeNonce: challenge.challenge,
        });
        const commitment = "55".repeat(32);
        const signed = signAnchor({
          wallet,
          chainIdHex: PINNED_CHAIN_ID,
          commitment,
          nonce: 0,
        });
        ws.send(
          JSON.stringify({
            type: "submit",
            publicKey: wallet.publicKeyHex,
            handshakeSignature: handshake.signatureHex,
            challengeNonce: challenge.challenge,
            commitment,
            nonce: 0,
            anchorSignature: signed.signatureHex,
          }),
        );
        return resultPromise;
      }
      assert.equal((await submitHuman(botA)).code, "known_bot_key");
      assert.equal((await submitHuman(botB)).code, "known_bot_key");
    } finally {
      wipeAll(botA, botB, attestor);
    }
  });

  it("refuses a superseded record even when a custom store returns it", async () => {
    const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
    const botA = makeWallet();
    const botB = makeWallet();
    const attestor = makeWallet();
    const anchor = createMemoryAnchor({ included: true });
    const profileId = "qa-bot-id-custom";
    try {
      await issueBotStamps(issueArgs({ profileId, bot: botA, attestor, store, anchor }));
      const first = await store.loadStampByBotId(profileId);
      await issueBotStamps(
        issueArgs({ profileId, bot: botB, attestor, store, anchor, extra: { issue: { renew: true } } }),
      );
      const current = await store.loadStampByBotId(profileId);
      const custom = {
        async loadStampByBotAddress(address) {
          if (address === addressOf(botA)) return first;
          if (address === addressOf(botB)) return current;
          return null;
        },
        async loadStamp(fingerprint) {
          if (fingerprint === first.record.fingerprintHash) return first;
          if (fingerprint === current.record.fingerprintHash) return current;
          return null;
        },
        async loadStampByBotId() {
          return current;
        },
        async loadDenylist() {
          return [];
        },
      };
      const refused = await gateResult({ bot: botA, attestor, store: custom });
      assert.equal(refused.ok, false);
      const accepted = await gateResult({ bot: botB, attestor, store: custom });
      assert.equal(accepted.ok, true);
    } finally {
      wipeAll(botA, botB, attestor);
    }
  });
});
