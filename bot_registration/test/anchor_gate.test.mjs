import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import net from "node:net";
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
import { createSnapshotStampStore } from "../src/stampStore.mjs";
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
  const commands = { chain: 0, challenge: 0, auth: 0, submit: 0 };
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

function workerSocketImpl(worker, env, extraHeaders = {}) {
  return class {
    constructor(url) {
      this.listeners = { open: [], message: [], close: [], error: [] };
      this.readyState = 0;
      const httpUrl = String(url).replace(/^ws/, "http");
      worker
        .fetch(
          new Request(httpUrl, {
            headers: { Upgrade: "websocket", ...extraHeaders },
          }),
          env,
        )
        .then(async (resp) => {
          if (resp.status !== 101 || !resp.webSocket) {
            const body = await resp.text();
            this.readyState = 3;
            for (const fn of this.listeners.error) fn({ body, status: resp.status });
            for (const fn of this.listeners.close) fn({});
            this.lastHttp = { status: resp.status, body };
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

async function issueLiveBot({ now = Math.floor(Date.now() / 1000), profileId = "synth-bot-anchor" } = {}) {
  const bot = makeWallet();
  const attestor = makeWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  const issued = await issueBotStamps({
    registrations: [synthRegistration(profileId)],
    baseAgentIds: { [profileId]: 51 },
    botVerifyingKeys: publicKeyMap(profileId, bot),
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: signWithWallet(attestor),
    anchorSubmitter: createMemoryAnchor({ included: true }),
    store,
    now,
  });
  assert.equal(issued.counts.issued, 1);
  const loaded = await store.loadStampByBotId(profileId);
  return { bot, attestor, store, issued, loaded, profileId };
}

function makeEnv({ store, attestor, extra = {}, connectTcp }) {
  const env = {
    ENFORCE_BOT_GATE: "true",
    REQUIRE_HUMAN_CHECK: "false",
    TRUSTED_ATTESTOR_VK_HEX: attestor.publicKeyHex,
    AGENTBV_STAMP_STORE_JSON: null,
    __TEST_CONNECT_TCP: connectTcp,
    ...extra,
  };
  env.AGENTBV_GATED_SESSION = doNamespace(AgentBvGatedSession, env);
  env.THYREOS_NODE_SESSION = doNamespace(ThyreosNodeSession, env);
  env.AGENTBV_REPLAY_GUARD = doNamespace(AgentBvReplayGuard, env, { singleton: true });
  return env;
}

async function snapshotEnv(ctx, connectTcp, extra = {}) {
  const snapshot = await ctx.store.snapshot();
  return makeEnv({
    store: ctx.store,
    attestor: ctx.attestor,
    connectTcp,
    extra: {
      AGENTBV_STAMP_STORE_JSON: JSON.stringify(snapshot),
      ...extra,
    },
  });
}

describe("gated bot anchor path", () => {
  let node;
  let tcp;
  let connectTcp;
  let worker;

  before(async () => {
    installTestGlobals();
    node = await startConnectionBoundNode();
    tcp = { count: 0 };
    connectTcp = connectTcpFactory(node.port, tcp);
    worker = createBotRegistrationWorker({
      connectTcp,
      fetchImpl: async (url, init) => {
        if (String(url).includes("/turnstile/v0/siteverify")) {
          const body = String(init?.body || "");
          const ok = body.includes("valid-token");
          return {
            ok: true,
            async text() {
              return JSON.stringify({ success: ok });
            },
          };
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    });
  });

  after(() => {
    node.server.close();
    globalThis.Response = OriginalResponse;
  });

  it("lets a valid registered bot anchor through unmodified shared 1.3.0", async () => {
    const ctx = await issueLiveBot();
    const before = tcp.count;
    try {
      const env = await snapshotEnv(ctx, connectTcp);
      const result = await submitGatedBotAnchor({
        wallet: ctx.bot,
        commitmentHex: ctx.loaded.commitmentHex,
        nonce: 0,
        relayBase: "https://agentbv.test",
        webSocketImpl: workerSocketImpl(worker, env),
      });
      assert.equal(result.ok, true);
      assert.equal(result.tx.length, 64);
      assert.equal(tcp.count, before + 1);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("refuses an unregistered bot before any TCP connection", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-reg" });
    const stranger = makeWallet();
    const before = tcp.count;
    try {
      const env = await snapshotEnv(ctx, connectTcp);
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: stranger,
            commitmentHex: ctx.loaded.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, env),
          }),
        (err) => err.code === "stamp_not_found",
      );
      assert.equal(tcp.count, before);
    } finally {
      wipeAll(ctx.bot, ctx.attestor, stranger);
    }
  });

  it("refuses an expired stamp before any TCP connection", async () => {
    const past = Math.floor(Date.now() / 1000) - 40 * 24 * 3600;
    const ctx = await issueLiveBot({ now: past, profileId: "synth-bot-expired" });
    const before = tcp.count;
    try {
      const env = await snapshotEnv(ctx, connectTcp);
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: ctx.bot,
            commitmentHex: ctx.loaded.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, env),
          }),
        (err) => err.code === "expired",
      );
      assert.equal(tcp.count, before);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("refuses denied stamps and denylisted fingerprints before any TCP connection", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-denied" });
    const before = tcp.count;
    try {
      const loaded = ctx.loaded.record;
      const deniedStamp = { ...loaded.stamp, denied: 1 };
      const deniedBody = encodeStampBody(deniedStamp);
      const deniedSig = await signWithWallet(ctx.attestor)(signedStampMessage(deniedBody), STAMP_CONTEXT);
      const deniedRecord = {
        ...loaded,
        stamp: deniedStamp,
        bodyHex: bytesToHex(deniedBody),
        commitmentHex: stampCommitmentHex(deniedBody),
        signatureHex: bytesToHex(deniedSig),
      };
      const deniedStore = createSnapshotStampStore({
        version: 1,
        records: { [deniedRecord.fingerprintHash]: deniedRecord },
      });
      const deniedSnap = await deniedStore.snapshot();
      const deniedEnv = makeEnv({
        store: deniedStore,
        attestor: ctx.attestor,
        connectTcp,
        extra: { AGENTBV_STAMP_STORE_JSON: JSON.stringify(deniedSnap) },
      });
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: ctx.bot,
            commitmentHex: deniedRecord.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, deniedEnv),
          }),
        (err) => err.code === "denied",
      );
      assert.equal(tcp.count, before);

      const env = await snapshotEnv(ctx, connectTcp, {
        AGENTBV_DENYLIST_JSON: JSON.stringify([loaded.fingerprintHash]),
      });
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: ctx.bot,
            commitmentHex: ctx.loaded.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, env),
          }),
        (err) => err.code === "denied",
      );
      assert.equal(tcp.count, before);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("refuses a stored denylist entry on the bot session and unions AGENTBV_DENYLIST_JSON", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-stored-deny" });
    const before = tcp.count;
    try {
      await ctx.store.addDenylistEntries([ctx.loaded.record.fingerprintHash]);
      const storedEnv = await snapshotEnv(ctx, connectTcp);
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: ctx.bot,
            commitmentHex: ctx.loaded.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, storedEnv),
          }),
        (err) => err.code === "denied",
      );
      assert.equal(tcp.count, before);

      const other = await issueLiveBot({ profileId: "synth-bot-env-deny" });
      try {
        const unionEnv = await snapshotEnv(other, connectTcp, {
          AGENTBV_DENYLIST_JSON: JSON.stringify([other.loaded.record.fingerprintHash]),
        });
        await assert.rejects(
          () =>
            submitGatedBotAnchor({
              wallet: other.bot,
              commitmentHex: other.loaded.commitmentHex,
              nonce: 0,
              relayBase: "https://agentbv.test",
              webSocketImpl: workerSocketImpl(worker, unionEnv),
            }),
          (err) => err.code === "denied",
        );
        assert.equal(tcp.count, before);

        await ctx.store.addDenylistEntries([ctx.loaded.record.fingerprintHash]);
        const storedPlusEmptyEnv = await snapshotEnv(ctx, connectTcp, {
          AGENTBV_DENYLIST_JSON: JSON.stringify([]),
        });
        await assert.rejects(
          () =>
            submitGatedBotAnchor({
              wallet: ctx.bot,
              commitmentHex: ctx.loaded.commitmentHex,
              nonce: 0,
              relayBase: "https://agentbv.test",
              webSocketImpl: workerSocketImpl(worker, storedPlusEmptyEnv),
            }),
          (err) => err.code === "denied",
        );
        assert.equal(tcp.count, before);
      } finally {
        wipeAll(other.bot, other.attestor);
      }
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("refuses a wrong attestor before any TCP connection", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-attestor" });
    const other = makeWallet();
    const before = tcp.count;
    try {
      const env = await snapshotEnv(ctx, connectTcp, {
        TRUSTED_ATTESTOR_VK_HEX: other.publicKeyHex,
      });
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: ctx.bot,
            commitmentHex: ctx.loaded.commitmentHex,
            nonce: 0,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, env),
          }),
        (err) => err.code === "attestor_mismatch",
      );
      assert.equal(tcp.count, before);
    } finally {
      wipeAll(ctx.bot, ctx.attestor, other);
    }
  });

  it("refuses a replayed bot_auth proof before opening another TCP connection", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-replay" });
    try {
      const env = await snapshotEnv(ctx, connectTcp);
      const proofNonce = "ab".repeat(16);
      const first = await submitGatedBotAnchor({
        wallet: ctx.bot,
        commitmentHex: ctx.loaded.commitmentHex,
        nonce: 0,
        proofNonce,
        relayBase: "https://agentbv.test",
        webSocketImpl: workerSocketImpl(worker, env),
      });
      assert.equal(first.ok, true);
      const afterFirst = tcp.count;
      await assert.rejects(
        () =>
          submitGatedBotAnchor({
            wallet: ctx.bot,
            commitmentHex: ctx.loaded.commitmentHex,
            nonce: 0,
            proofNonce,
            relayBase: "https://agentbv.test",
            webSocketImpl: workerSocketImpl(worker, env),
          }),
        (err) => err.code === "proof_replayed",
      );
      assert.equal(tcp.count, afterFirst);
    } finally {
      wipeAll(ctx.bot, ctx.attestor);
    }
  });

  it("refuses post-auth submit substitution with bot_submit_mismatch", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-subst" });
    const other = makeWallet();
    try {
      const env = await snapshotEnv(ctx, connectTcp);
      const Socket = workerSocketImpl(worker, env);
      const ws = new Socket("wss://agentbv.test/api/agentbv/bot/session");
      await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve);
        ws.addEventListener("error", reject);
        setTimeout(() => reject(new Error("open timeout")), 5000);
      });
      const proof = createBotAuthProof({
        botWallet: ctx.bot,
        action: "anchor",
        commitment: ctx.loaded.commitmentHex,
        nonce: 0,
        proofNonce: "cd".repeat(16),
        timestamp: Math.floor(Date.now() / 1000),
      });
      const challenge = await new Promise((resolve, reject) => {
        ws.addEventListener("message", (event) => {
          const parsed = JSON.parse(event.data);
          if (parsed.type === "challenge" || parsed.type === "result") resolve(parsed);
        });
        ws.send(
          JSON.stringify({
            type: "bot_auth",
            botPublicKeyHex: ctx.bot.publicKeyHex,
            commitment: ctx.loaded.commitmentHex,
            nonce: 0,
            botProof: proof,
          }),
        );
        setTimeout(() => reject(new Error("challenge timeout")), 5000);
      });
      assert.equal(challenge.type, "challenge");
      const handshake = signHandshake({
        wallet: ctx.bot,
        chainIdHex: PINNED_CHAIN_ID,
        challengeNonce: challenge.challenge,
      });
      const signed = signAnchor({
        wallet: other,
        chainIdHex: PINNED_CHAIN_ID,
        commitment: ctx.loaded.commitmentHex,
        nonce: 0,
      });
      const result = await new Promise((resolve, reject) => {
        ws.addEventListener("message", (event) => {
          const parsed = JSON.parse(event.data);
          if (parsed.type === "result") resolve(parsed);
        });
        ws.send(
          JSON.stringify({
            type: "submit",
            publicKey: other.publicKeyHex,
            handshakeSignature: handshake.signatureHex,
            challengeNonce: challenge.challenge,
            commitment: ctx.loaded.commitmentHex,
            nonce: 0,
            anchorSignature: signed.signatureHex,
          }),
        );
        setTimeout(() => reject(new Error("result timeout")), 5000);
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "bot_submit_mismatch");
    } finally {
      wipeAll(ctx.bot, ctx.attestor, other);
    }
  });

  it("returns 403 for split-connection endpoints when ENFORCE_BOT_GATE=true", async () => {
    const env = {
      ENFORCE_BOT_GATE: "true",
      __TEST_CONNECT_TCP: connectTcp,
    };
    const before = tcp.count;
    for (const [path, init] of [
      ["/api/thyreos/challenge", { method: "GET" }],
      ["/api/thyreos/anchor", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
      ["/api/thyreos/transfer", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
    ]) {
      const resp = await worker.fetch(new Request(`https://agentbv.test${path}`, init), env);
      assert.equal(resp.status, 403);
      const body = await resp.json();
      assert.equal(body.code, "split_anchor_disabled");
    }
    const height = await worker.fetch(new Request("https://agentbv.test/api/health"), env);
    assert.equal(height.status, 200);
    assert.equal(tcp.count, before);
  });

  it("enforces Turnstile on the human session only when REQUIRE_HUMAN_CHECK=true", async () => {
    const human = makeWallet();
    try {
      const baseEnv = {
        ENFORCE_BOT_GATE: "true",
        REQUIRE_HUMAN_CHECK: "true",
        TURNSTILE_SECRET_KEY: "test-secret",
        AGENTBV_STAMP_STORE_JSON: JSON.stringify({ version: 1, records: {} }),
        __TEST_CONNECT_TCP: connectTcp,
      };
      baseEnv.THYREOS_NODE_SESSION = doNamespace(ThyreosNodeSession, baseEnv);

      const missing = await worker.fetch(
        new Request("https://agentbv.test/api/thyreos/session", {
          headers: { Upgrade: "websocket" },
        }),
        baseEnv,
      );
      assert.equal(missing.status, 403);
      assert.equal((await missing.json()).code, "human_check_required");

      const invalid = await worker.fetch(
        new Request("https://agentbv.test/api/thyreos/session", {
          headers: { Upgrade: "websocket", "X-Turnstile-Token": "bad-token" },
        }),
        baseEnv,
      );
      assert.equal(invalid.status, 403);
      assert.equal((await invalid.json()).code, "human_check_failed");

      const beforeValid = tcp.count;
      const valid = await worker.fetch(
        new Request("https://agentbv.test/api/thyreos/session", {
          headers: { Upgrade: "websocket", "X-Turnstile-Token": "valid-token" },
        }),
        baseEnv,
      );
      assert.equal(valid.status, 101);
      const ws = valid.webSocket;
      ws.accept();
      const challenge = await new Promise((resolve, reject) => {
        ws.addEventListener("message", (event) => resolve(JSON.parse(event.data)));
        setTimeout(() => reject(new Error("human challenge timeout")), 5000);
      });
      assert.equal(challenge.type, "challenge");
      const handshake = signHandshake({
        wallet: human,
        chainIdHex: PINNED_CHAIN_ID,
        challengeNonce: challenge.challenge,
      });
      const commitment = "55".repeat(32);
      const signed = signAnchor({
        wallet: human,
        chainIdHex: PINNED_CHAIN_ID,
        commitment,
        nonce: 0,
      });
      const result = await new Promise((resolve, reject) => {
        ws.addEventListener("message", (event) => {
          const parsed = JSON.parse(event.data);
          if (parsed.type === "result") resolve(parsed);
        });
        ws.send(
          JSON.stringify({
            type: "submit",
            publicKey: human.publicKeyHex,
            handshakeSignature: handshake.signatureHex,
            challengeNonce: challenge.challenge,
            commitment,
            nonce: 0,
            anchorSignature: signed.signatureHex,
          }),
        );
        setTimeout(() => reject(new Error("human result timeout")), 5000);
      });
      assert.equal(result.ok, true);
      assert.equal(tcp.count, beforeValid + 1);

      const openEnv = {
        ENFORCE_BOT_GATE: "true",
        REQUIRE_HUMAN_CHECK: "false",
        AGENTBV_STAMP_STORE_JSON: JSON.stringify({ version: 1, records: {} }),
        __TEST_CONNECT_TCP: connectTcp,
      };
      openEnv.THYREOS_NODE_SESSION = doNamespace(ThyreosNodeSession, openEnv);
      const open = await worker.fetch(
        new Request("https://agentbv.test/api/thyreos/session", {
          headers: { Upgrade: "websocket" },
        }),
        openEnv,
      );
      assert.equal(open.status, 101);
    } finally {
      wipeAll(human);
    }
  });

  async function submitHumanSession(env, wallet) {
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
    return new Promise((resolve, reject) => {
      ws.addEventListener("message", (event) => {
        const parsed = JSON.parse(event.data);
        if (parsed.type === "result") resolve(parsed);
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
      setTimeout(() => reject(new Error("human result timeout")), 5000);
    });
  }

  it("refuses known bot keys on the human session and still lets humans anchor", async () => {
    const ctx = await issueLiveBot({ profileId: "synth-bot-human-route" });
    const human = makeWallet();
    try {
      const env = await snapshotEnv(ctx, connectTcp);
      const beforeAuth = node.commands.auth;
      const beforeSubmit = node.commands.submit;
      const refused = await submitHumanSession(env, ctx.bot);
      assert.equal(refused.ok, false);
      assert.equal(refused.code, "known_bot_key");
      assert.equal(node.commands.auth, beforeAuth);
      assert.equal(node.commands.submit, beforeSubmit);

      const loaded = ctx.loaded.record;
      const deniedStamp = { ...loaded.stamp, denied: 1 };
      const deniedBody = encodeStampBody(deniedStamp);
      const deniedSig = await signWithWallet(ctx.attestor)(signedStampMessage(deniedBody), STAMP_CONTEXT);
      const deniedRecord = {
        ...loaded,
        stamp: deniedStamp,
        bodyHex: bytesToHex(deniedBody),
        commitmentHex: stampCommitmentHex(deniedBody),
        signatureHex: bytesToHex(deniedSig),
      };
      const deniedStore = createSnapshotStampStore({
        version: 1,
        records: { [deniedRecord.fingerprintHash]: deniedRecord },
      });
      const deniedEnv = makeEnv({
        store: deniedStore,
        attestor: ctx.attestor,
        connectTcp,
        extra: { AGENTBV_STAMP_STORE_JSON: JSON.stringify(await deniedStore.snapshot()) },
      });
      const denied = await submitHumanSession(deniedEnv, ctx.bot);
      assert.equal(denied.code, "known_bot_key");
      assert.equal(node.commands.auth, beforeAuth);
      assert.equal(node.commands.submit, beforeSubmit);

      const past = Math.floor(Date.now() / 1000) - 40 * 24 * 3600;
      const expiredCtx = await issueLiveBot({ now: past, profileId: "synth-bot-human-expired" });
      try {
        const expiredEnv = await snapshotEnv(expiredCtx, connectTcp);
        const expired = await submitHumanSession(expiredEnv, expiredCtx.bot);
        assert.equal(expired.code, "known_bot_key");
        assert.equal(node.commands.auth, beforeAuth);
        assert.equal(node.commands.submit, beforeSubmit);
      } finally {
        wipeAll(expiredCtx.bot, expiredCtx.attestor);
      }

      const historyRecord = {
        ...loaded,
        botAddress: "11".repeat(32),
        identityPreimage: { ...loaded.identityPreimage, botAddress: "11".repeat(32) },
        history: [
          {
            sequence: 1,
            botAddress: loaded.botAddress,
            commitmentHex: loaded.commitmentHex,
            txHash: loaded.txHash,
          },
        ],
      };
      const historyStore = createSnapshotStampStore({
        version: 1,
        records: { [historyRecord.fingerprintHash]: historyRecord },
      });
      const historyEnv = makeEnv({
        store: historyStore,
        attestor: ctx.attestor,
        connectTcp,
        extra: { AGENTBV_STAMP_STORE_JSON: JSON.stringify(await historyStore.snapshot()) },
      });
      const historical = await submitHumanSession(historyEnv, ctx.bot);
      assert.equal(historical.code, "known_bot_key");
      assert.equal(node.commands.auth, beforeAuth);
      assert.equal(node.commands.submit, beforeSubmit);

      const errorEnv = makeEnv({
        store: ctx.store,
        attestor: ctx.attestor,
        connectTcp,
        extra: { AGENTBV_STAMP_STORE_JSON: "{not-json" },
      });
      const lookupError = await submitHumanSession(errorEnv, human);
      assert.equal(lookupError.ok, false);
      assert.equal(lookupError.code, "bot_key_lookup_failed");
      assert.equal(node.commands.auth, beforeAuth);
      assert.equal(node.commands.submit, beforeSubmit);

      const missingEnv = makeEnv({
        store: ctx.store,
        attestor: ctx.attestor,
        connectTcp,
        extra: { AGENTBV_STAMP_STORE_JSON: null },
      });
      const missing = await submitHumanSession(missingEnv, human);
      assert.equal(missing.ok, false);
      assert.equal(missing.code, "stamp_store_unconfigured");
      assert.equal(node.commands.auth, beforeAuth);
      assert.equal(node.commands.submit, beforeSubmit);

      const humanResult = await submitHumanSession(env, human);
      assert.equal(humanResult.ok, true);
      assert.equal(node.commands.auth, beforeAuth + 1);
      assert.equal(node.commands.submit, beforeSubmit + 1);
    } finally {
      wipeAll(ctx.bot, ctx.attestor, human);
    }
  });
});
