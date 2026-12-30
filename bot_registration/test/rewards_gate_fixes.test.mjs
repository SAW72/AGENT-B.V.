import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { bytesToHex, deriveThyreosAddress } from "../shared/thyreos-client/wallet.mjs";
import { createSnapshotStampStore } from "../src/stampStore.mjs";
import { issueBotStamps, signedStampMessage, STAMP_CONTEXT } from "../src/botBatchIssuer.mjs";
import { encodeStampBody, stampCommitmentHex } from "../src/stampCodec.mjs";
import {
  checkRegisteredBotStatus,
  createBotAuthProof,
  isRegisteredBotSessionResult,
  verifyRegisteredBot,
} from "../src/botGate.mjs";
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
  AgentBvGatedSession,
  AgentBvReplayGuard,
  createBotRegistrationWorker,
} from "../worker.mjs";

const NOW = 1_800_000_000;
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

async function issueOne(profileId = "synth-bot-status") {
  const bot = makeWallet();
  const attestor = makeWallet();
  const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
  const issued = await issueBotStamps({
    registrations: [synthRegistration(profileId)],
    baseAgentIds: { [profileId]: 31 },
    botVerifyingKeys: publicKeyMap(profileId, bot),
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: signWithWallet(attestor),
    anchorSubmitter: createMemoryAnchor({ included: true }),
    store,
    now: NOW,
  });
  assert.equal(issued.counts.issued, 1);
  const loaded = await store.loadStampByBotId(profileId);
  const proof = createBotAuthProof({
    botWallet: bot,
    action: "gate",
    nonce: "11".repeat(16),
    timestamp: NOW,
  });
  return { bot, attestor, store, issued, loaded, proof, profileId };
}

async function resignRecord(record, attestor, mutate) {
  const next = mutate({ ...record, stamp: { ...record.stamp }, identityPreimage: { ...record.identityPreimage } });
  const body = encodeStampBody(next.stamp);
  const signature = await signWithWallet(attestor)(signedStampMessage(body), STAMP_CONTEXT);
  return {
    ...next,
    bodyHex: bytesToHex(body),
    commitmentHex: stampCommitmentHex(body),
    signatureHex: bytesToHex(signature),
  };
}

function storeWith(record, denylist = []) {
  return createSnapshotStampStore({
    version: 1,
    records: { [record.fingerprintHash]: record },
    denylist,
  });
}

async function gate(ctx, extra = {}) {
  return verifyRegisteredBot({
    botPublicKeyHex: ctx.bot.publicKeyHex,
    botProof: extra.proof || ctx.proof,
    now: extra.now ?? NOW,
    store: extra.store || ctx.store,
    replayStore: extra.replayStore === undefined ? createMemoryReplayStore() : extra.replayStore,
    trustedAttestorVkHex: extra.trustedAttestorVkHex || ctx.attestor.publicKeyHex,
    denylist: extra.denylist || [],
  });
}

async function status(ctx, extra = {}) {
  return checkRegisteredBotStatus({
    profileId: extra.profileId === undefined ? ctx.profileId : extra.profileId,
    botAddress: extra.botAddress,
    fingerprintHash: extra.fingerprintHash,
    store: extra.store || ctx.store,
    trustedAttestorVkHex: extra.trustedAttestorVkHex || ctx.attestor.publicKeyHex,
    denylist: extra.denylist || [],
    now: extra.now ?? NOW,
  });
}

function importSpecifiers(source) {
  const found = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s+["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.push(match[1]);
  }
  return found;
}

async function walkImportGraph(entry) {
  const seen = new Set();
  const nodeBuiltins = [];
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (specifier.startsWith("node:")) {
        nodeBuiltins.push({ file, specifier });
        continue;
      }
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        queue.push(path.resolve(path.dirname(file), specifier));
      }
    }
  }
  return { files: [...seen], nodeBuiltins };
}

describe("record-level revocation", () => {
  it("refuses record.revoked, record.denied, and stamp.revoked on the gate and status check", async () => {
    const ctx = await issueOne("synth-bot-revoke");
    try {
      for (const mutate of [
        (record) => ({ ...record, revoked: true }),
        (record) => ({ ...record, denied: 1 }),
        (record) => ({ ...record, stamp: { ...record.stamp, revoked: 1 } }),
      ]) {
        const marked = mutate(ctx.loaded.record);
        const store = storeWith(marked);
        const gated = await gate(ctx, { store });
        assert.equal(gated.ok, false);
        assert.equal(gated.code, "denied");
        const checked = await status(ctx, { store });
        assert.equal(checked.ok, false);
        assert.equal(checked.code, "denied");
      }
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("does not treat a historical denied flag as current revocation after reinstatement", async () => {
    const ctx = await issueOne("synth-bot-history-denied");
    try {
      const reinstated = {
        ...ctx.loaded.record,
        history: [
          {
            sequence: 1,
            denied: 1,
            fingerprintHash: "aa".repeat(32),
            botAddress: ctx.loaded.record.botAddress,
          },
        ],
      };
      const store = storeWith(reinstated);
      const gated = await gate(ctx, { store });
      assert.equal(gated.ok, true);
      const checked = await status(ctx, { store });
      assert.equal(checked.ok, true);
      assert.equal(checked.kind, "status");
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});

describe("replay store fail closed", () => {
  it("refuses a valid proof when no usable replay store is passed", async () => {
    const ctx = await issueOne("synth-bot-replay-missing");
    try {
      const missing = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(missing.ok, false);
      assert.equal(missing.code, "replay_store_required");
      const unusable = await verifyRegisteredBot({
        botPublicKeyHex: ctx.bot.publicKeyHex,
        botProof: ctx.proof,
        now: NOW,
        store: ctx.store,
        replayStore: {},
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
      });
      assert.equal(unusable.code, "replay_store_required");
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("fails closed on Worker bot session and gate verify when AGENTBV_REPLAY_GUARD is unbound", async () => {
    installTestGlobals();
    const ctx = await issueOne("synth-bot-replay-worker");
    try {
      const snapshot = await ctx.store.snapshot();
      const env = {
        ENFORCE_BOT_GATE: "true",
        TRUSTED_ATTESTOR_VK_HEX: ctx.attestor.publicKeyHex,
        AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
      };
      env.AGENTBV_GATED_SESSION = doNamespace(AgentBvGatedSession, env);
      const worker = createBotRegistrationWorker({
        connectTcp: async () => {
          throw new Error("tcp should not run");
        },
      });
      const verify = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: ctx.bot.publicKeyHex, botProof: ctx.proof }),
        }),
        env,
      );
      assert.equal(verify.status, 503);
      assert.equal((await verify.json()).code, "gate_unconfigured");

      const opened = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/bot/session", {
          headers: { Upgrade: "websocket" },
        }),
        env,
      );
      assert.equal(opened.status, 101);
      const ws = opened.webSocket;
      ws.accept();
      const closedPromise = new Promise((resolve, reject) => {
        ws.addEventListener("message", (event) => resolve(JSON.parse(event.data)));
        setTimeout(() => reject(new Error("bot session result timeout")), 5000);
      });
      ws.send(
        JSON.stringify({
          type: "bot_auth",
          botPublicKeyHex: ctx.bot.publicKeyHex,
          commitment: ctx.loaded.commitmentHex,
          nonce: 0,
          botProof: createBotAuthProof({
            botWallet: ctx.bot,
            action: "anchor",
            nonce: 0,
            proofNonce: "22".repeat(16),
            commitment: ctx.loaded.commitmentHex,
            timestamp: Math.floor(Date.now() / 1000),
          }),
        }),
      );
      const closed = await closedPromise;
      assert.equal(closed.ok, false);
      assert.equal(closed.code, "gate_unconfigured");
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});

describe("status-only check", () => {
  it("accepts a valid current bot without a proof and refuses expired, denied, revoked, denylisted, superseded, bad signature, and wrong source chain", async () => {
    const ctx = await issueOne("synth-bot-status-ok");
    const nextBot = makeWallet();
    try {
      const ok = await status(ctx);
      assert.equal(ok.ok, true);
      assert.equal(ok.kind, "status");
      assert.equal(ok.sessionEligible, false);
      assert.equal(ok.actorType, "registered_bot_status");
      assert.equal(isRegisteredBotSessionResult(ok), false);

      const byAddress = await checkRegisteredBotStatus({
        botAddress: bytesToHex(deriveThyreosAddress(ctx.bot.publicKey)),
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        now: NOW,
      });
      assert.equal(byAddress.ok, true);

      const byFingerprint = await checkRegisteredBotStatus({
        fingerprintHash: ctx.loaded.record.fingerprintHash,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        now: NOW,
      });
      assert.equal(byFingerprint.ok, true);

      const expired = await status(ctx, { now: NOW + 30 * 24 * 3600 });
      assert.equal(expired.code, "expired");

      const deniedRecord = await resignRecord(ctx.loaded.record, ctx.attestor, (record) => ({
        ...record,
        stamp: { ...record.stamp, denied: 1 },
        denied: 1,
      }));
      assert.equal((await status(ctx, { store: storeWith(deniedRecord) })).code, "denied");

      const revoked = { ...ctx.loaded.record, revoked: true };
      assert.equal((await status(ctx, { store: storeWith(revoked) })).code, "denied");

      assert.equal(
        (await status(ctx, { denylist: [ctx.loaded.record.fingerprintHash] })).code,
        "denied",
      );

      const historical = {
        ...ctx.loaded.record,
        history: [{ fingerprintHash: "bb".repeat(32), denied: 0, botAddress: ctx.loaded.record.botAddress }],
      };
      const historicalStore = storeWith(historical, ["bb".repeat(32)]);
      assert.equal((await status(ctx, { store: historicalStore })).code, "denied");
      assert.equal((await gate(ctx, { store: historicalStore })).code, "denied");

      await issueBotStamps({
        registrations: [synthRegistration(ctx.profileId)],
        baseAgentIds: { [ctx.profileId]: 31 },
        botVerifyingKeys: publicKeyMap(ctx.profileId, nextBot),
        attestorVerifyingKeyHex: ctx.attestor.publicKeyHex,
        signStamp: signWithWallet(ctx.attestor),
        anchorSubmitter: createMemoryAnchor({ included: true }),
        store: ctx.store,
        now: NOW,
        renew: true,
      });
      const superseded = await checkRegisteredBotStatus({
        fingerprintHash: ctx.loaded.record.fingerprintHash,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        now: NOW,
      });
      assert.equal(superseded.ok, false);
      assert.equal(superseded.code, "stamp_not_found");

      const other = makeWallet();
      const badSig = await status(ctx, { trustedAttestorVkHex: other.publicKeyHex });
      wipeAll(other);
      assert.equal(badSig.code, "attestor_mismatch");

      const flipped = {
        ...ctx.loaded.record,
        signatureHex: `${ctx.loaded.record.signatureHex.slice(0, -2)}00`,
      };
      const current = await ctx.store.loadStampByBotId(ctx.profileId);
      const badSignature = await checkRegisteredBotStatus({
        profileId: ctx.profileId,
        store: storeWith({ ...current.record, signatureHex: flipped.signatureHex }),
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        now: NOW,
      });
      assert.equal(badSignature.code, "bad_signature");

      const wrongChain = await resignRecord(current.record, ctx.attestor, (record) => ({
        ...record,
        stamp: { ...record.stamp, sourceChainId: 11155111 },
        identityPreimage: { ...record.identityPreimage, sourceChainId: 11155111 },
      }));
      const wrongChainStatus = await checkRegisteredBotStatus({
        profileId: ctx.profileId,
        store: storeWith(wrongChain),
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        now: NOW,
      });
      assert.equal(wrongChainStatus.ok, false);
      assert.equal(wrongChainStatus.code, "wrong_chain");
    } finally {
      wipeAll(ctx.bot, ctx.attestor, nextBot);
    }
  });

  it("cannot open a bot session from a status result", async () => {
    installTestGlobals();
    const ctx = await issueOne("synth-bot-status-session");
    try {
      const checked = await status(ctx);
      assert.equal(checked.ok, true);
      assert.equal(isRegisteredBotSessionResult(checked), false);

      const snapshot = await ctx.store.snapshot();
      const env = {
        ENFORCE_BOT_GATE: "true",
        TRUSTED_ATTESTOR_VK_HEX: ctx.attestor.publicKeyHex,
        AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
      };
      env.AGENTBV_GATED_SESSION = doNamespace(AgentBvGatedSession, env);
      env.AGENTBV_REPLAY_GUARD = doNamespace(AgentBvReplayGuard, env, { singleton: true });
      const worker = createBotRegistrationWorker({
        connectTcp: async () => {
          throw new Error("tcp should not run");
        },
      });
      const opened = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/bot/session", {
          headers: { Upgrade: "websocket" },
        }),
        env,
      );
      assert.equal(opened.status, 101);
      const ws = opened.webSocket;
      ws.accept();
      const closedPromise = new Promise((resolve, reject) => {
        ws.addEventListener("message", (event) => resolve(JSON.parse(event.data)));
        setTimeout(() => reject(new Error("status session timeout")), 5000);
      });
      ws.send(JSON.stringify({ type: "bot_auth", status: checked }));
      const closed = await closedPromise;
      assert.equal(closed.ok, false);
      assert.notEqual(closed.code, undefined);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});

describe("source chain allowlist", () => {
  it("refuses a source chain other than 84532, including 1 and 8453", async () => {
    const ctx = await issueOne("synth-bot-chain");
    try {
      for (const chainId of [1, 8453, 84531, 11155111]) {
        let store;
        if (chainId === 1 || chainId === 8453) {
          store = storeWith({
            ...ctx.loaded.record,
            stamp: { ...ctx.loaded.record.stamp, sourceChainId: chainId },
          });
        } else {
          const mutated = await resignRecord(ctx.loaded.record, ctx.attestor, (record) => ({
            ...record,
            stamp: { ...record.stamp, sourceChainId: chainId },
            identityPreimage: { ...record.identityPreimage, sourceChainId: chainId },
          }));
          store = storeWith(mutated);
        }
        const gated = await gate(ctx, { store });
        assert.equal(gated.ok, false);
        const checked = await status(ctx, { store });
        assert.equal(checked.ok, false);
      }
      const accepted = await gate(ctx);
      assert.equal(accepted.ok, true);
      assert.equal(accepted.erc8004.sourceChainId, 84532);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});

describe("worker-safe import graph", () => {
  it("walks static and dynamic imports from botGate.mjs and finds no node: builtins", async () => {
    const entry = path.join(appRoot, "src", "botGate.mjs");
    const graph = await walkImportGraph(entry);
    assert.equal(graph.nodeBuiltins.length, 0, JSON.stringify(graph.nodeBuiltins));
    assert.equal(graph.files.some((file) => file.endsWith(`${path.sep}stampStore.mjs`)), true);
    assert.equal(graph.files.some((file) => file.endsWith(`${path.sep}stampFileStore.mjs`)), false);
    const stampStore = await readFile(path.join(appRoot, "src", "stampStore.mjs"), "utf8");
    assert.equal(stampStore.includes("node:fs"), false);
    assert.equal(stampStore.includes("createFileStampStore"), false);
  });
});
