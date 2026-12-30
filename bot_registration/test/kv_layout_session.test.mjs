import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { randomBytes } from "node:crypto";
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
  KV_STORE_KEY,
  createKvStampStore,
  createSnapshotStampStore,
} from "../src/stampStore.mjs";
import { createFileStampStore } from "../src/stampFileStore.mjs";
import {
  exportStampStoreToKvBulkFile,
  populateKvFromBulk,
} from "../src/stampKvSync.mjs";
import { issueBotStamps, signedStampMessage, STAMP_CONTEXT } from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/stampCodec.mjs";
import { createBotAuthProof } from "../src/botGate.mjs";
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

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
  const commands = { chain: 0, challenge: 0, auth: 0, submit: 0, lastAuthKey: null, lastSubmitKey: null };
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
          commands.chain += 1;
          socket.write(`CHAIN ${PINNED_CHAIN_ID}\n`);
          continue;
        }
        if (line === "CHALLENGE") {
          commands.challenge += 1;
          challenge = randomBytes(32).toString("hex");
          socket.write(`CHALLENGE ${challenge}\n`);
          continue;
        }
        if (line.startsWith("AUTH ")) {
          commands.auth += 1;
          const parts = line.trim().split(/\s+/);
          commands.lastAuthKey = parts[1];
          const nonce = parts.at(-1);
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
          commands.lastSubmitKey = publicKey;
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
    gets: [],
    lists: 0,
    failGet: false,
    async get(key) {
      this.gets.push(key);
      if (this.failGet) throw new Error("kv read failed");
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async list() {
      this.lists += 1;
      return { keys: [...data.keys()].map((name) => ({ name })) };
    },
  };
}

async function issueToFile({ storePath, now = Math.floor(Date.now() / 1000), profileId, denied = false }) {
  const bot = makeWallet();
  const attestor = makeWallet();
  const store = createFileStampStore(storePath);
  const issued = await issueBotStamps({
    registrations: [synthRegistration(profileId)],
    baseAgentIds: { [profileId]: 61 },
    botVerifyingKeys: publicKeyMap(profileId, bot),
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: signWithWallet(attestor),
    anchorSubmitter: createMemoryAnchor({ included: true }),
    store,
    now,
  });
  assert.equal(issued.counts.issued, 1);
  if (denied) {
    const loaded = await store.loadStampByBotId(profileId);
    const deniedStamp = { ...loaded.record.stamp, denied: 1 };
    const deniedBody = encodeStampBody(deniedStamp);
    const deniedSig = await signWithWallet(attestor)(signedStampMessage(deniedBody), STAMP_CONTEXT);
    await store.putRecord({
      ...loaded.record,
      stamp: deniedStamp,
      bodyHex: bytesToHex(deniedBody),
      commitmentHex: stampCommitmentHex(deniedBody),
      signatureHex: bytesToHex(deniedSig),
      denied: 1,
    });
  }
  return { bot, attestor, store, profileId };
}

function makeEnv({ attestor, kv, connectTcp, extra = {} }) {
  const env = {
    ENFORCE_BOT_GATE: "true",
    REQUIRE_HUMAN_CHECK: "false",
    TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
    AGENTBV_STAMP_STORE: kv,
    __TEST_CONNECT_TCP: connectTcp,
    ...extra,
  };
  env.AGENTBV_GATED_SESSION = doNamespace(AgentBvGatedSession, env);
  env.THYREOS_NODE_SESSION = doNamespace(ThyreosNodeSession, env);
  env.AGENTBV_REPLAY_GUARD = doNamespace(AgentBvReplayGuard, env, { singleton: true });
  return env;
}

async function openHumanSession(worker, env) {
  const opened = await worker.fetch(
    new Request("https://agentbv.test/api/thyreos/session", {
      headers: { Upgrade: "websocket" },
    }),
    env,
  );
  assert.equal(opened.status, 101);
  const ws = opened.webSocket;
  ws.accept();
  const challenge = await new Promise((resolve, reject) => {
    ws.addEventListener("message", (event) => resolve(JSON.parse(event.data)));
    setTimeout(() => reject(new Error("human challenge timeout")), 5000);
  });
  assert.equal(challenge.type, "challenge");
  return { ws, challenge };
}

function submitPayload(wallet, challenge, overrides = {}) {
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
  return {
    type: "submit",
    publicKey: wallet.publicKeyHex,
    handshakeSignature: handshake.signatureHex,
    challengeNonce: challenge.challenge,
    commitment,
    nonce: 0,
    anchorSignature: signed.signatureHex,
    ...overrides,
  };
}

function workerSocketImpl(worker, env) {
  return class {
    constructor(url) {
      this.listeners = { open: [], message: [], close: [], error: [] };
      this.readyState = 0;
      const httpUrl = String(url).replace(/^ws/, "http");
      worker
        .fetch(
          new Request(httpUrl, {
            headers: { Upgrade: "websocket" },
          }),
          env,
        )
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

async function waitResult(ws) {
  return new Promise((resolve, reject) => {
    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(event.data);
      if (parsed.type === "result") resolve(parsed);
    });
    setTimeout(() => reject(new Error("human result timeout")), 5000);
  });
}

async function submitHumanSession(worker, env, wallet, { raw, frames } = {}) {
  const { ws, challenge } = await openHumanSession(worker, env);
  const resultPromise = waitResult(ws);
  if (frames) {
    for (const frame of frames) ws.send(frame);
  } else if (raw) {
    ws.send(typeof raw === "function" ? raw(challenge) : raw);
  } else {
    ws.send(JSON.stringify(submitPayload(wallet, challenge)));
  }
  return resultPromise;
}

describe("KV layout sync and human session key checks", () => {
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
    tmp = await mkdtemp(path.join(os.tmpdir(), "abv-kv-layout-"));
  });

  after(async () => {
    await new Promise((resolve) => node.server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  });

  it("refuses current, denied, expired, and history-only bot keys from actual sync output", async () => {
    const currentPath = path.join(tmp, "current.json");
    const current = await issueToFile({ storePath: currentPath, profileId: "synth-bot-kv-current" });
    const deniedPath = path.join(tmp, "denied.json");
    const denied = await issueToFile({
      storePath: deniedPath,
      profileId: "synth-bot-kv-denied",
      denied: true,
    });
    const expiredPath = path.join(tmp, "expired.json");
    const expired = await issueToFile({
      storePath: expiredPath,
      profileId: "synth-bot-kv-expired",
      now: Math.floor(Date.now() / 1000) - 40 * 24 * 3600,
    });
    const historyPath = path.join(tmp, "history.json");
    const history = await issueToFile({ storePath: historyPath, profileId: "synth-bot-kv-history" });
    const human = makeWallet();
    try {
      const loaded = await history.store.loadStampByBotId(history.profileId);
      await history.store.putRecord({
        ...loaded.record,
        botAddress: "11".repeat(32),
        identityPreimage: { ...loaded.record.identityPreimage, botAddress: "11".repeat(32) },
        history: [
          {
            sequence: 1,
            botAddress: loaded.record.botAddress,
            commitmentHex: loaded.record.commitmentHex,
            txHash: loaded.record.txHash,
          },
        ],
      });

      async function kvFromStore(storePath) {
        const outPath = `${storePath}.bulk.json`;
        const exported = await exportStampStoreToKvBulkFile(storePath, outPath);
        const kv = makeKv();
        await populateKvFromBulk(kv, exported.entries);
        assert.equal(kv.data.has(KV_LAYOUT_KEY), true);
        assert.equal(kv.data.has(KV_STORE_KEY), false);
        return kv;
      }

      const beforeAuth = node.commands.auth;
      const beforeSubmit = node.commands.submit;

      const currentKv = await kvFromStore(currentPath);
      const currentEnv = makeEnv({ attestor: current.attestor, kv: currentKv, connectTcp });
      const currentRefused = await submitHumanSession(worker, currentEnv, current.bot);
      assert.equal(currentRefused.code, "known_bot_key");

      const deniedKv = await kvFromStore(deniedPath);
      const deniedEnv = makeEnv({ attestor: denied.attestor, kv: deniedKv, connectTcp });
      const deniedRefused = await submitHumanSession(worker, deniedEnv, denied.bot);
      assert.equal(deniedRefused.code, "known_bot_key");

      const expiredKv = await kvFromStore(expiredPath);
      const expiredEnv = makeEnv({ attestor: expired.attestor, kv: expiredKv, connectTcp });
      const expiredRefused = await submitHumanSession(worker, expiredEnv, expired.bot);
      assert.equal(expiredRefused.code, "known_bot_key");

      const historyKv = await kvFromStore(historyPath);
      const historyAddress = bytesToHex(deriveThyreosAddress(history.bot.publicKey));
      assert.equal(historyKv.data.has(`addr:${historyAddress}`), true);
      const historyEnv = makeEnv({ attestor: history.attestor, kv: historyKv, connectTcp });
      const historyRefused = await submitHumanSession(worker, historyEnv, history.bot);
      assert.equal(historyRefused.code, "known_bot_key");

      currentKv.gets = [];
      currentKv.lists = 0;
      const humanResult = await submitHumanSession(worker, currentEnv, human);
      assert.equal(humanResult.ok, true);
      assert.equal(currentKv.lists, 0);
      assert.equal(currentKv.gets.includes(KV_STORE_KEY), false);
      assert.equal(currentKv.gets.includes(KV_LAYOUT_KEY), true);
      assert.equal(
        currentKv.gets.some((key) => key.startsWith("fp:")),
        false,
      );
      assert.equal(node.commands.auth, beforeAuth + 1);
      assert.equal(node.commands.submit, beforeSubmit + 1);

      const missing = makeKv();
      const missingEnv = makeEnv({ attestor: current.attestor, kv: missing, connectTcp });
      const missingResult = await submitHumanSession(worker, missingEnv, human);
      assert.equal(missingResult.code, "bot_key_lookup_failed");

      const badVersion = makeKv(new Map(currentKv.data));
      const marker = JSON.parse(badVersion.data.get(KV_LAYOUT_KEY));
      marker.version = 99;
      badVersion.data.set(KV_LAYOUT_KEY, JSON.stringify(marker));
      const badVersionEnv = makeEnv({ attestor: current.attestor, kv: badVersion, connectTcp });
      const badVersionResult = await submitHumanSession(worker, badVersionEnv, human);
      assert.equal(badVersionResult.code, "bot_key_lookup_failed");

      const inconsistent = makeKv(new Map(currentKv.data));
      const humanAddress = bytesToHex(deriveThyreosAddress(human.publicKey));
      const sampleAddrKey = [...inconsistent.data.keys()].find((key) => key.startsWith("addr:"));
      const sample = JSON.parse(inconsistent.data.get(sampleAddrKey));
      sample.address = humanAddress;
      inconsistent.data.set(`addr:${humanAddress}`, JSON.stringify(sample));
      const inconsistentEnv = makeEnv({ attestor: current.attestor, kv: inconsistent, connectTcp });
      const inconsistentResult = await submitHumanSession(worker, inconsistentEnv, human);
      assert.equal(inconsistentResult.code, "bot_key_lookup_failed");

      const readError = makeKv(new Map(currentKv.data));
      readError.failGet = true;
      const readErrorEnv = makeEnv({ attestor: current.attestor, kv: readError, connectTcp });
      const readErrorResult = await submitHumanSession(worker, readErrorEnv, human);
      assert.equal(readErrorResult.code, "bot_key_lookup_failed");

      assert.equal(node.commands.auth, beforeAuth + 1);
      assert.equal(node.commands.submit, beforeSubmit + 1);
    } finally {
      wipeAll(current.bot, current.attestor, denied.bot, denied.attestor, expired.bot, expired.attestor, history.bot, history.attestor, human);
    }
  });

  it("forwards the same publicKey that was checked, including duplicates, hex variants, binary, and consecutive frames", async () => {
    const storePath = path.join(tmp, "human-keys.json");
    const ctx = await issueToFile({ storePath, profileId: "synth-bot-kv-keys" });
    const human = makeWallet();
    try {
      const outPath = path.join(tmp, "human-keys.bulk.json");
      const exported = await exportStampStoreToKvBulkFile(storePath, outPath);
      const kv = makeKv();
      await populateKvFromBulk(kv, exported.entries);
      const env = makeEnv({ attestor: ctx.attestor, kv, connectTcp });

      const { ws, challenge } = await openHumanSession(worker, env);
      const payload = submitPayload(human, challenge);
      const beforeAuth = node.commands.auth;
      const resultPromise = waitResult(ws);
      ws.send(JSON.stringify({ type: "hello" }));
      ws.send(JSON.stringify(payload));
      const consecutive = await resultPromise;
      assert.equal(consecutive.ok, true);
      assert.equal(node.commands.lastAuthKey, human.publicKeyHex);
      assert.equal(node.commands.lastSubmitKey, human.publicKeyHex);
      assert.equal(node.commands.auth, beforeAuth + 1);

      const upper = `0x${human.publicKeyHex.toUpperCase()}`;
      const upperResult = await submitHumanSession(worker, env, human, {
        raw: (ch) => JSON.stringify(submitPayload(human, ch, { publicKey: upper })),
      });
      assert.equal(upperResult.ok, true);
      assert.equal(node.commands.lastAuthKey, human.publicKeyHex);
      assert.equal(node.commands.lastSubmitKey, human.publicKeyHex);

      const binaryResult = await submitHumanSession(worker, env, human, {
        raw: (ch) => new TextEncoder().encode(JSON.stringify(submitPayload(human, ch))),
      });
      assert.equal(binaryResult.ok, true);
      assert.equal(node.commands.lastAuthKey, human.publicKeyHex);
      assert.equal(node.commands.lastSubmitKey, human.publicKeyHex);

      const blobResult = await submitHumanSession(worker, env, human, {
        raw: (ch) => new Blob([JSON.stringify(submitPayload(human, ch))]),
      });
      assert.equal(blobResult.ok, true);
      assert.equal(node.commands.lastAuthKey, human.publicKeyHex);
      assert.equal(node.commands.lastSubmitKey, human.publicKeyHex);

      const duplicateHuman = await submitHumanSession(worker, env, human, {
        raw: (ch) => {
          const body = submitPayload(human, ch);
          return `{"type":"submit","publicKey":"${ctx.bot.publicKeyHex}","publicKey":"${human.publicKeyHex}","handshakeSignature":"${body.handshakeSignature}","challengeNonce":"${body.challengeNonce}","commitment":"${body.commitment}","nonce":0,"anchorSignature":"${body.anchorSignature}"}`;
        },
      });
      assert.equal(duplicateHuman.ok, true);
      assert.equal(node.commands.lastAuthKey, human.publicKeyHex);
      assert.equal(node.commands.lastSubmitKey, human.publicKeyHex);

      const escapedBot = await submitHumanSession(worker, env, human, {
        raw: (ch) => {
          const body = submitPayload(human, ch);
          return `{"type":"submit","publicKey":"${human.publicKeyHex}","public\\u004bey":"${ctx.bot.publicKeyHex}","handshakeSignature":"${body.handshakeSignature}","challengeNonce":"${body.challengeNonce}","commitment":"${body.commitment}","nonce":0,"anchorSignature":"${body.anchorSignature}"}`;
        },
      });
      assert.equal(escapedBot.code, "known_bot_key");

      const botUpper = await submitHumanSession(worker, env, ctx.bot, {
        raw: (ch) => JSON.stringify(submitPayload(ctx.bot, ch, { publicKey: `0x${ctx.bot.publicKeyHex.toUpperCase()}` })),
      });
      assert.equal(botUpper.code, "known_bot_key");
    } finally {
      wipeAll(ctx.bot, ctx.attestor, human);
    }
  });

  it("keeps bot session and gate verify working on the synced KV layout", async () => {
    const storePath = path.join(tmp, "gate.json");
    const ctx = await issueToFile({ storePath, profileId: "synth-bot-kv-gate" });
    try {
      const outPath = path.join(tmp, "gate.bulk.json");
      await exportStampStoreToKvBulkFile(storePath, outPath);
      const bulk = JSON.parse(await readFile(outPath, "utf8"));
      const kv = makeKv();
      await populateKvFromBulk(kv, bulk);
      const env = makeEnv({ attestor: ctx.attestor, kv, connectTcp });
      const now = Math.floor(Date.now() / 1000);
      const proof = createBotAuthProof({
        botWallet: ctx.bot,
        action: "gate",
        nonce: "22".repeat(16),
        timestamp: now,
      });
      const ok = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            botPublicKeyHex: ctx.bot.publicKeyHex,
            botProof: proof,
          }),
        }),
        env,
      );
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).ok, true);

      const store = createKvStampStore(kv);
      const loaded = await store.loadStampByBotAddress(bytesToHex(deriveThyreosAddress(ctx.bot.publicKey)));
      assert.equal(loaded.record.botId, ctx.profileId);

      const before = tcp.count;
      const anchored = await submitGatedBotAnchor({
        wallet: ctx.bot,
        commitmentHex: loaded.commitmentHex,
        nonce: 0,
        relayBase: "https://agentbv.test",
        webSocketImpl: workerSocketImpl(worker, env),
      });
      assert.equal(anchored.ok, true);
      assert.equal(tcp.count, before + 1);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("refuses to sync when two bots share one address and the CLI writes bulk JSON only", async () => {
    const storePath = path.join(tmp, "conflict.json");
    const first = await issueToFile({ storePath, profileId: "synth-bot-kv-a" });
    const second = makeWallet();
    try {
      const loaded = await first.store.loadStampByBotId(first.profileId);
      const conflictRecord = {
        ...loaded.record,
        botId: "synth-bot-kv-b",
        fingerprintHash: "ab".repeat(32),
        identityPreimage: {
          ...loaded.record.identityPreimage,
          profileId: "synth-bot-kv-b",
        },
        stamp: { ...loaded.record.stamp, botId: "synth-bot-kv-b", fingerprintHash: "ab".repeat(32) },
      };
      const snapshot = createSnapshotStampStore(await first.store.snapshot());
      await assert.rejects(() => snapshot.putRecord(conflictRecord), (err) => err.code === "bot_address_conflict");
      const conflictPath = path.join(tmp, "conflict-store.json");
      await writeFile(
        conflictPath,
        `${JSON.stringify(
          {
            version: 1,
            records: {
              [loaded.record.fingerprintHash]: loaded.record,
              [conflictRecord.fingerprintHash]: conflictRecord,
            },
            denylist: [],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await assert.rejects(
        () => exportStampStoreToKvBulkFile(conflictPath, path.join(tmp, "conflict.bulk.json")),
        (err) => err.code === "bot_address_conflict",
      );

      const cleanPath = path.join(tmp, "cli-store.json");
      const clean = await issueToFile({ storePath: cleanPath, profileId: "synth-bot-kv-cli" });
      try {
        const outPath = path.join(tmp, "cli.bulk.json");
        const ran = spawnSync(
          process.execPath,
          [path.join(appRoot, "scripts/sync-stamp-store-kv.mjs"), "--store", cleanPath, "--out", outPath],
          { encoding: "utf8" },
        );
        assert.equal(ran.status, 0, ran.stderr);
        const parsed = JSON.parse(ran.stdout);
        assert.equal(parsed.ok, true);
        const bulk = JSON.parse(await readFile(outPath, "utf8"));
        assert.equal(bulk.at(-1).key, KV_LAYOUT_KEY);
        assert.equal(ran.stdout.includes("secret"), false);
      } finally {
        wipeAll(clean.bot, clean.attestor);
      }
    } finally {
      wipeAll(first.bot, first.attestor, second);
    }
  });
});
