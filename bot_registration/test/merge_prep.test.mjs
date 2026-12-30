import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bytesToHex, deriveThyreosAddress } from "../shared/thyreos-client/wallet.mjs";
import { createSnapshotStampStore } from "../src/stampStore.mjs";
import { issueBotStamps } from "../src/botBatchIssuer.mjs";
import { checkRegisteredBotStatus, createBotAuthProof } from "../src/botGate.mjs";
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
      if (this.peer) for (const fn of this.peer.listeners.close) fn({});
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

function doNamespace(Class, env, { singleton = false, withIdFromName = true } = {}) {
  let shared = null;
  const namespace = {
    newUniqueId() {
      return crypto.randomUUID();
    },
    get() {
      const instance = singleton
        ? shared || (shared = new Class({ storage: memoryStorage() }, env))
        : new Class({ storage: memoryStorage() }, env);
      return {
        fetch: (request, init) =>
          instance.fetch(request instanceof Request ? request : new Request(request, init)),
      };
    },
  };
  if (withIdFromName) namespace.idFromName = (name) => name;
  return namespace;
}

async function issueOne(profileId) {
  const bot = makeWallet();
  const attestor = makeWallet();
  const store = createSnapshotStampStore({ version: 1, records: {}, denylist: [] });
  const issued = await issueBotStamps({
    registrations: [synthRegistration(profileId)],
    baseAgentIds: { [profileId]: 41 },
    botVerifyingKeys: publicKeyMap(profileId, bot),
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: signWithWallet(attestor),
    anchorSubmitter: createMemoryAnchor({ included: true }),
    store,
  });
  assert.equal(issued.counts.issued, 1);
  const loaded = await store.loadStampByBotId(profileId);
  return { bot, attestor, store, loaded: loaded.record, profileId };
}

describe("status check address conflicts", () => {
  it("rejects conflicting botAddressHex and botAddress and accepts matching or single values", async () => {
    const ctx = await issueOne("synth-bot-address-conflict");
    const other = makeWallet();
    try {
      const own = bytesToHex(deriveThyreosAddress(ctx.bot.publicKey));
      const foreign = bytesToHex(deriveThyreosAddress(other.publicKey));
      const base = {
        profileId: ctx.profileId,
        store: ctx.store,
        trustedAttestorVkHex: ctx.attestor.publicKeyHex,
        now: NOW,
      };
      const conflict = await checkRegisteredBotStatus({ ...base, botAddressHex: own, botAddress: foreign });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.code, "bad_request");
      const reverse = await checkRegisteredBotStatus({ ...base, botAddressHex: foreign, botAddress: own });
      assert.equal(reverse.ok, false);
      assert.equal(reverse.code, "bad_request");

      const same = await checkRegisteredBotStatus({ ...base, botAddressHex: own, botAddress: "0x" + own.toUpperCase() });
      assert.equal(same.ok, true, JSON.stringify(same));
      assert.equal(same.kind, "status");
      const onlyHex = await checkRegisteredBotStatus({ ...base, botAddressHex: own });
      assert.equal(onlyHex.ok, true);
      const onlyAddress = await checkRegisteredBotStatus({ ...base, botAddress: own });
      assert.equal(onlyAddress.ok, true);
    } finally {
      wipeAll(ctx.bot, ctx.attestor, other);
    }
  });
});

describe("replay guard without idFromName", () => {
  it("fails closed on gate verify and bot session when the replay namespace has no idFromName", async () => {
    installTestGlobals();
    const ctx = await issueOne("synth-bot-replay-idfromname");
    try {
      const snapshot = await ctx.store.snapshot();
      const env = {
        ENFORCE_BOT_GATE: "true",
        TRUSTED_ATTESTOR_VK_HEX: ctx.attestor.publicKeyHex,
        AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
      };
      env.AGENTBV_GATED_SESSION = doNamespace(AgentBvGatedSession, env);
      env.AGENTBV_REPLAY_GUARD = doNamespace(AgentBvReplayGuard, env, { singleton: true, withIdFromName: false });
      const worker = createBotRegistrationWorker({
        connectTcp: async () => {
          throw new Error("tcp should not run");
        },
      });
      const proof = createBotAuthProof({
        botWallet: ctx.bot,
        action: "gate",
        nonce: "33".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      const verify = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botPublicKeyHex: ctx.bot.publicKeyHex, botProof: proof }),
        }),
        env,
      );
      const verifyBody = await verify.json();
      assert.equal(verifyBody.ok, false);
      assert.equal(verify.status, 503);
      assert.equal(verifyBody.code, "gate_unconfigured");

      const opened = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/bot/session", { headers: { Upgrade: "websocket" } }),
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
            proofNonce: "44".repeat(16),
            commitment: ctx.loaded.commitmentHex,
            timestamp: Math.floor(Date.now() / 1000),
          }),
        }),
      );
      const closed = await closedPromise;
      assert.equal(closed.ok, false);
      assert.ok(["gate_unconfigured", "replay_store_required"].includes(closed.code), closed.code);

      // A namespace with idFromName still works and shares one guard.
      const okEnv = { ...env };
      okEnv.AGENTBV_REPLAY_GUARD = doNamespace(AgentBvReplayGuard, okEnv, { singleton: true });
      const accepted = await worker.fetch(
        new Request("https://agentbv.test/api/agentbv/gate/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            botPublicKeyHex: ctx.bot.publicKeyHex,
            botProof: createBotAuthProof({
              botWallet: ctx.bot,
              action: "gate",
              nonce: "55".repeat(16),
              timestamp: Math.floor(Date.now() / 1000),
            }),
          }),
        }),
        okEnv,
      );
      const acceptedBody = await accepted.json();
      assert.equal(acceptedBody.ok, true, JSON.stringify(acceptedBody));
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });
});
