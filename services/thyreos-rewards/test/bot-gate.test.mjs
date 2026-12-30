import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { signAdminRequest, signAppRequest } from "../src/auth.mjs";
import { createRewardsHttpHandler } from "../src/http.mjs";
import { RewardsService } from "../src/ledger.mjs";
import { DurableObjectStorageAdapter, MemoryStorage } from "../src/storage.mjs";
import { createTestnetSigner } from "../src/signer.mjs";
import { PINNED_CHAIN_ID, PINNED_NETWORK_ID, REWARDS_SIGN_CONTEXT } from "../src/constants.mjs";
import {
  bytesToHex,
  canonicalJson,
  computeActionCommitment,
  deriveThyreosAddress,
  hexToBytes,
  hmacSha256Hex,
  randomHex,
  sha256Hex,
  signMlDsa87,
} from "../src/crypto.mjs";
import {
  BOT_GATE_ACTIONS,
  buildRewardsBotGateFromEnv,
  computeBotGateCommitment,
  createLedgerReplayStore,
  createRewardsBotGate,
  createSnapshotRosterStore,
  decodeAttestorKeyFromBase64,
  decodeAttestorKeyValue,
  parseBotGateMode,
  pruneExpiredBotReplayRecords,
  REPLAY_PRUNE_LIMIT,
} from "../src/botGateAdapter.mjs";

import { createSnapshotStampStore } from "../../../bot_registration/src/stampStore.mjs";
import { issueBotStamps, signedStampMessage, STAMP_CONTEXT } from "../../../bot_registration/src/botBatchIssuer.mjs";
import { createBotAuthProof } from "../../../bot_registration/src/botGate.mjs";
import { BASE_SEPOLIA_ERC8004_REGISTRY } from "../../../bot_registration/src/botIdentity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOW_MS = Date.UTC(2026, 11, 29, 12, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

const walletsByPublicKey = new Map();

function generateWallet() {
  const keys = ml_dsa87.keygen();
  const publicKeyHex = bytesToHex(keys.publicKey);
  const address = deriveThyreosAddress(keys.publicKey);
  const wallet = {
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    publicKeyHex,
    address,
    addressHex: address,
  };
  walletsByPublicKey.set(publicKeyHex, wallet);
  return wallet;
}

function toBase64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function signRewardsMsg(wallet, message) {
  return bytesToHex(signMlDsa87(wallet.secretKey, wallet.publicKey, message, REWARDS_SIGN_CONTEXT));
}

function signStampFn(attestor) {
  return async (message, contextLabel) => {
    const context = new TextEncoder().encode(contextLabel || STAMP_CONTEXT);
    return ml_dsa87.sign(message, attestor.secretKey, { context });
  };
}

function memoryAnchor() {
  const txs = new Map();
  let n = 0;
  return {
    async submitZeroAmountAnchor({ commitmentHex }) {
      n += 1;
      const tx = n.toString(16).padStart(64, "a");
      txs.set(tx, { tx, included: true, commitment: commitmentHex, blockHeight: 100 + n });
      return { ok: true, tx };
    },
    async getTransaction(txHash) {
      return txs.get(txHash) || { tx: txHash, included: false };
    },
  };
}

async function issueSyntheticStamp({ profileId, botWallet, attestor, store, nowSec = NOW_SEC, ttlSeconds = 86400, sequence = undefined, priorSequence = undefined, denied = false }) {
  const reg = {
    profileId,
    name: "Synthetic " + profileId,
    chainId: 84532,
    to: "0x" + BASE_SEPOLIA_ERC8004_REGISTRY,
    from: "0x1111111111111111111111111111111111111111",
    value: "0",
    dryRun: { call: {} },
  };
  const issued = await issueBotStamps({
    registrations: [reg],
    baseAgentIds: { [profileId]: 101 },
    botVerifyingKeys: { [profileId]: botWallet.publicKeyHex },
    attestorVerifyingKeyHex: attestor.publicKeyHex,
    signStamp: signStampFn(attestor),
    anchorSubmitter: memoryAnchor(),
    store,
    now: nowSec,
    ttlSeconds,
    sequence,
    priorSequence,
    denied,
  });
  assert.equal(issued.counts.issued, 1);
  return await store.loadStampByBotAddress(botWallet.address);
}

function makeBotGateProof(botWallet, action, nowMs = NOW_MS, commitment = undefined) {
  const botProof = createBotAuthProof({
    botWallet,
    action,
    nonce: randomHex(16),
    timestamp: Math.floor(nowMs / 1000),
    ...(commitment ? { commitment } : {}),
  });
  if (commitment) botProof.commitment = commitment;
  return {
    botPublicKeyHex: botWallet.publicKeyHex,
    botProof,
  };
}

function routeActionForPath(reqPath) {
  if (reqPath === "/v1/challenges") return BOT_GATE_ACTIONS.challengeCreate;
  if (/^\/v1\/challenges\/[^/]+\/complete$/.test(reqPath)) return BOT_GATE_ACTIONS.challengeComplete;
  if (reqPath === "/v1/actions") return BOT_GATE_ACTIONS.actionRegister;
  if (/^\/v1\/actions\/[^/]+\/submission$/.test(reqPath)) return BOT_GATE_ACTIONS.actionSubmit;
  if (/^\/v1\/actions\/[^/]+\/evidence$/.test(reqPath)) return BOT_GATE_ACTIONS.actionEvidence;
  if (/^\/v1\/actions\/[^/]+\/appeal$/.test(reqPath)) return BOT_GATE_ACTIONS.actionAppeal;
  return null;
}

function pathParamsForPath(reqPath) {
  const complete = reqPath.match(/^\/v1\/challenges\/([^/]+)\/complete$/);
  if (complete) return { challengeId: complete[1] };
  const action = reqPath.match(/^\/v1\/actions\/([^/]+)\/(submission|evidence|appeal)$/);
  if (action) return { actionId: action[1] };
  return {};
}

function makeFakeChain() {
  const balances = new Map();
  const nonces = new Map();
  const txs = new Map();
  return {
    setBalance(addr, amount) {
      balances.set(addr.toLowerCase(), BigInt(amount));
    },
    setNonce(addr, next) {
      nonces.set(addr.toLowerCase(), next);
    },
    putTx(tx, info) {
      txs.set(tx.toLowerCase(), info);
    },
    async getBalance(addr) {
      return { amount: balances.get(addr.toLowerCase()) ?? 0n };
    },
    async getNonce(addr) {
      return { next: nonces.get(addr.toLowerCase()) ?? 0 };
    },
    async getHeight() {
      return { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 200 };
    },
    async getTransaction(tx) {
      const info = txs.get(tx.toLowerCase());
      if (!info) return { included: false, failed: false, finality: null, confirmations: 0 };
      return info;
    },
    async getFinality(tx) {
      const info = txs.get(tx.toLowerCase());
      if (!info) return { included: false, finality: null, confirmations: 0 };
      return info;
    },
  };
}

function createGateHarness({ botGate, liveEnabled = true, storage: providedStorage = null } = {}) {
  let nowMs = NOW_MS;
  const storage = providedStorage || new MemoryStorage();
  const chain = makeFakeChain();
  const payoutKeys = ml_dsa87.keygen();
  const signer = createTestnetSigner({
    publicKey: payoutKeys.publicKey,
    secretKey: payoutKeys.secretKey,
  });
  const reserveWallet = generateWallet();
  chain.setBalance(reserveWallet.address, "80000");
  chain.setBalance(signer.address, "20000");
  chain.setNonce(signer.address, 0);

  const broadcasts = [];
  const broadcaster = {
    liveEnabled,
    async submitTransfer(signed) {
      broadcasts.push(signed);
      return { ok: true, tx: signed.tx };
    },
  };

  const service = new RewardsService({
    storage,
    chainClient: chain,
    signer,
    broadcaster,
    botGate,
    poolAddresses: {
      reserveAddress: reserveWallet.address,
      payoutWalletAddress: signer.address,
    },
    now: () => nowMs,
  });

  const appSecrets = { "agent-bv": "secret-abv", pos: "secret-pos", migration: "secret-mig" };
  const operatorSecrets = { "op-1": "secret-op-1" };
  const handler = createRewardsHttpHandler({ service, appSecrets, operatorSecrets });

  async function callApp({ app = "agent-bv", method = "POST", path: reqPath, body = null, session = null, bindBotGate = true, idempotencyKey: fixedIdempotencyKey = null }) {
    if (bindBotGate && body && body.botGate && body.botGate.botProof && body.botGate.botProof.commitment === undefined) {
      const signerWallet = walletsByPublicKey.get(body.botGate.botPublicKeyHex);
      const action = routeActionForPath(reqPath);
      if (signerWallet && action) {
        let challengeMessage;
        const complete = reqPath.match(/^\/v1\/challenges\/([^/]+)\/complete$/);
        if (complete) {
          const state = await service._loadState();
          challengeMessage = state.challenges[complete[1]]?.message;
        }
        const commitment = computeBotGateCommitment({
          app,
          action,
          pathParams: pathParamsForPath(reqPath),
          body,
          ...(challengeMessage === undefined ? {} : { challengeMessage }),
        });
        body = {
          ...body,
          botGate: makeBotGateProof(signerWallet, action, nowMs, commitment),
        };
      }
    }
    const rawBody = body === null ? "" : JSON.stringify(body);
    const ts = String(Math.floor(nowMs / 1000));
    const nonce = randomHex(16);
    const idempotencyKey = method === "POST" ? (fixedIdempotencyKey || "idem_" + randomHex(8)) : "";
    const sig = signAppRequest(appSecrets[app], {
      app,
      method,
      pathAndQuery: reqPath,
      timestamp: ts,
      nonce,
      idempotencyKey,
      builderSession: session || "",
      rawBody,
    });
    const headers = {
      "x-rewards-app": app,
      "x-rewards-timestamp": ts,
      "x-rewards-nonce": nonce,
      "x-rewards-signature": sig,
    };
    if (method === "POST") {
      headers["content-type"] = "application/json";
      headers["idempotency-key"] = idempotencyKey;
    }
    if (session) headers["x-builder-session"] = session;
    const res = await handler(new Request("https://rewards.test" + reqPath, { method, headers, body: method === "POST" ? rawBody : undefined }));
    return { status: res.status, body: await res.json(), headers: res.headers };
  }

  async function callAdmin({ method = "POST", path: reqPath, body = null }) {
    const rawBody = body === null ? "" : JSON.stringify(body);
    const ts = String(Math.floor(nowMs / 1000));
    const nonce = randomHex(16);
    const sig = signAdminRequest(operatorSecrets["op-1"], {
      operatorId: "op-1",
      method,
      pathAndQuery: reqPath,
      timestamp: ts,
      nonce,
      rawBody,
    });
    const headers = {
      "x-rewards-operator": "op-1",
      "x-rewards-timestamp": ts,
      "x-rewards-nonce": nonce,
      "x-rewards-signature": sig,
    };
    if (method === "POST") headers["content-type"] = "application/json";
    const res = await handler(new Request("https://rewards.test" + reqPath, { method, headers, body: method === "POST" ? rawBody : undefined }));
    return { status: res.status, body: await res.json() };
  }

  async function openSeason() {
    const unpause = await callAdmin({ path: "/v1/admin/pause", body: { paused: false } });
    assert.equal(unpause.status, 200, JSON.stringify(unpause.body));
    const res = await callAdmin({
      path: "/v1/admin/season",
      body: {
        seasonId: "s-gate",
        status: "open",
        reserveAddress: reserveWallet.address,
        payoutWalletAddress: signer.address,
        maxFeePerPayout: "0",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  async function provisionBuilder(wallet) {
    const res = await callAdmin({
      path: "/v1/admin/builders",
      body: { payoutWallet: wallet.address, humanCheckPassed: true },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function startSession(wallet, { proofWallet = null } = {}) {
    const ch = await callApp({
      path: "/v1/challenges",
      body: {
        purpose: "session",
        publicKey: wallet.publicKeyHex,
        ...(proofWallet ? { botGate: makeBotGateProof(proofWallet, BOT_GATE_ACTIONS.challengeCreate, nowMs) } : {}),
      },
    });
    assert.equal(ch.status, 201, JSON.stringify(ch.body));
    const comp = await callApp({
      path: "/v1/challenges/" + ch.body.challengeId + "/complete",
      body: {
        proofs: [{ publicKey: wallet.publicKeyHex, signature: signRewardsMsg(wallet, ch.body.message) }],
        ...(proofWallet ? { botGate: makeBotGateProof(proofWallet, BOT_GATE_ACTIONS.challengeComplete, nowMs) } : {}),
      },
    });
    assert.equal(comp.status, 200, JSON.stringify(comp.body));
    return comp.body.sessionToken;
  }

  async function registerAgent(payoutWallet, agentWallet, session, { proofWallet = null } = {}) {
    const ch = await callApp({
      path: "/v1/challenges",
      session,
      body: {
        purpose: "register_agent",
        publicKey: agentWallet.publicKeyHex,
        ...(proofWallet ? { botGate: makeBotGateProof(proofWallet, BOT_GATE_ACTIONS.challengeCreate, nowMs) } : {}),
      },
    });
    assert.equal(ch.status, 201, JSON.stringify(ch.body));
    const comp = await callApp({
      path: "/v1/challenges/" + ch.body.challengeId + "/complete",
      session,
      body: {
        proofs: [
          { publicKey: payoutWallet.publicKeyHex, signature: signRewardsMsg(payoutWallet, ch.body.message) },
          { publicKey: agentWallet.publicKeyHex, signature: signRewardsMsg(agentWallet, ch.body.message) },
        ],
        ...(proofWallet ? { botGate: makeBotGateProof(proofWallet, BOT_GATE_ACTIONS.challengeComplete, nowMs) } : {}),
      },
    });
    assert.equal(comp.status, 200, JSON.stringify(comp.body));
    return comp.body.agentId;
  }

  async function submitConfirmedAction({ wallet, session, projectId, agentId = null, milestones = [], proofWallet = null }) {
    const fp = randomHex(32);
    const rev = randomHex(32);
    const reg = await callApp({
      path: "/v1/actions",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: wallet.address,
        projectId,
        ...(agentId ? { agentId } : {}),
        ...(milestones.length ? { milestones } : {}),
        details: {
          botId: "bot-desc",
          projectFingerprint: fp,
          projectDescription: "Synthetic project",
          revisionHash: rev,
          changeDescription: "Initial commit",
          sample: false, sourceChainId: 84532,
        },
        ...(proofWallet ? { botGate: makeBotGateProof(proofWallet, BOT_GATE_ACTIONS.actionRegister, nowMs) } : {}),
      },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const tx = randomHex(32);
    chain.putTx(tx, {
      included: true,
      failed: false,
      sender: wallet.address,
      nonce: 0,
      amount: "0",
      commitment: reg.body.commitment,
      finality: "NODE-CLAIMED FINAL",
      confirmations: 100,
      blockHeight: 201,
    });
    const sub = await callApp({
      path: "/v1/actions/" + reg.body.actionId + "/submission",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        tx,
        ...(proofWallet ? { botGate: makeBotGateProof(proofWallet, BOT_GATE_ACTIONS.actionSubmit, nowMs) } : {}),
      },
    });
    assert.equal(sub.status, 202, JSON.stringify(sub.body));
    return { action: reg.body, submission: sub.body, tx, fp };
  }

  return {
    service,
    storage,
    chain,
    signer,
    reserveWallet,
    broadcasts,
    broadcaster,
    callApp,
    callAdmin,
    openSeason,
    provisionBuilder,
    startSession,
    registerAgent,
    submitConfirmedAction,
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
  };
}

test("worker.mjs bundles cleanly with bot_registration import and uses zero node: builtins", async () => {
  const workerPath = path.resolve(__dirname, "../worker.mjs");
  const visited = new Set();
  const builtins = [];
  function walk(file) {
    const abs = path.resolve(file);
    if (visited.has(abs)) return;
    visited.add(abs);
    const src = fs.readFileSync(abs, "utf8");
    const re = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
    for (const m of src.matchAll(re)) {
      const spec = m[1];
      if (spec.startsWith("node:")) {
        builtins.push({ file: abs, spec });
      } else if (spec.startsWith(".")) {
        const target = path.resolve(path.dirname(abs), spec);
        assert.ok(fs.existsSync(target), "Missing relative import: " + spec + " from " + abs);
        walk(target);
      }
    }
  }
  walk(workerPath);
  assert.ok(visited.size >= 15);
  assert.deepEqual(builtins, []);
  const mod = await import("../worker.mjs");
  assert.equal(typeof mod.RewardsLedgerDO, "function");
  assert.equal(typeof mod.default?.fetch, "function");
});

test("bot gate mode defaults to off and unknown mode fails closed everywhere", async () => {
  assert.deepEqual(parseBotGateMode(undefined), { mode: "off", valid: true, error: null });
  assert.deepEqual(parseBotGateMode(""), { mode: "off", valid: true, error: null });
  assert.equal(parseBotGateMode("unknown_mode").valid, false);

  const h = createGateHarness({ botGate: createRewardsBotGate({ mode: "strict_typo" }) });
  await h.openSeason();
  const builderWallet = generateWallet();
  await h.provisionBuilder(builderWallet);

  const status = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(status.status, 200);
  assert.equal(status.body.botGate.mode, "invalid");
  assert.equal(status.body.botGate.modeValid, false);

  // Unknown mode fails closed on request route (never silently becomes off)
  const ch = await h.callApp({
    path: "/v1/challenges",
    body: { purpose: "session", publicKey: builderWallet.publicKeyHex },
  });
  assert.equal(ch.status, 503, JSON.stringify(ch.body));
  assert.equal(ch.body.error.code, "bot_gate_unconfigured");
});

test("attestor key accepts base64 2592-byte public key or SHA-256 KV pin and refuses private keys", async () => {
  const attestor = generateWallet();
  const b64 = toBase64(attestor.publicKey);
  assert.equal(b64.length, 3456);
  const pin = sha256Hex(attestor.publicKey);

  assert.equal(decodeAttestorKeyFromBase64(b64, pin), attestor.publicKeyHex);
  assert.throws(() => decodeAttestorKeyFromBase64(b64, "11".repeat(32)), /does not match/);
  assert.throws(() => decodeAttestorKeyFromBase64(toBase64(new Uint8Array(100))), /2592 bytes/);
  assert.throws(() => decodeAttestorKeyFromBase64(toBase64(attestor.secretKey)), /Refusing private key/);
  assert.throws(() => decodeAttestorKeyFromBase64(toBase64(new Uint8Array(32))), /Refusing private key/);
  assert.throws(() => decodeAttestorKeyValue({ publicKeyHex: attestor.publicKeyHex, secretKey: "aa" }), /Secret key|signing_key_refused|refused/i);

  // KV + SHA-256 pin via buildRewardsBotGateFromEnv
  const kvMap = new Map();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-kv-pin", botWallet: bot, attestor, store });
  kvMap.set("agentbv-bot-roster", JSON.stringify({ version: 1, bots: [{ botId: "synth-kv-pin", address: bot.address }] }));
  kvMap.set("agentbv-attestor-vk", b64);
  const kv = { async get(k) { return kvMap.get(k) ?? null; } };
  const gate = buildRewardsBotGateFromEnv(
    {
      BOT_GATE_MODE: "enforce",
      AGENTBV_STAMP_STORE_JSON: JSON.stringify({ version: 1, records: Object.fromEntries((await store.listRecords()).map((r) => [r.fingerprintHash, r])) }),
      BOT_GATE_ROSTER_KV: kv,
      BOT_GATE_ATTESTOR_VK_SHA256: pin,
    },
    new MemoryStorage(),
    { now: () => NOW_MS },
  );
  const res = await gate.checkStatus({ candidateAddresses: [bot.address], nowMs: NOW_MS });
  assert.equal(res.ok, true);
  assert.equal(res.enforced, true);
});

test("enforce mode fails closed when stamp store, roster, attestor key, or replay store is missing or unreadable", async () => {
  const attestor = generateWallet();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-failclosed", botWallet: bot, attestor, store });
  const roster = createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-failclosed", address: bot.address }] });
  const replay = createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS });
  const b64 = toBase64(attestor.publicKey);

  const brokenCases = [
    { name: "missing stampStore", gate: createRewardsBotGate({ mode: "enforce", stampStore: null, rosterStore: roster, replayStore: replay, attestorVkB64: b64 }) },
    { name: "unreadable stampStore", gate: createRewardsBotGate({ mode: "enforce", stampStore: { async loadStampByBotAddress() { throw new Error("kv down"); }, async listRecords() { throw new Error("kv down"); } }, rosterStore: roster, replayStore: replay, attestorVkB64: b64 }) },
    { name: "missing rosterStore", gate: createRewardsBotGate({ mode: "enforce", stampStore: store, rosterStore: null, replayStore: replay, attestorVkB64: b64 }) },
    { name: "unreadable rosterStore", gate: createRewardsBotGate({ mode: "enforce", stampStore: store, rosterStore: { async loadAddresses() { throw new Error("roster unreadable"); } }, replayStore: replay, attestorVkB64: b64 }) },
    { name: "missing attestor key", gate: createRewardsBotGate({ mode: "enforce", stampStore: store, rosterStore: roster, replayStore: replay, attestorVkB64: null }) },
    { name: "missing replayStore", gate: createRewardsBotGate({ mode: "enforce", stampStore: store, rosterStore: roster, replayStore: null, attestorVkB64: b64 }) },
    { name: "unreadable replayStore", gate: createRewardsBotGate({ mode: "enforce", stampStore: store, rosterStore: roster, replayStore: { async consume() { throw new Error("replay io err"); } }, attestorVkB64: b64 }) },
  ];

  for (const c of brokenCases) {
    const h = createGateHarness({ botGate: c.gate });
    await h.openSeason();
    await h.provisionBuilder(bot);
    const ch = await h.callApp({
      path: "/v1/challenges",
      body: {
        purpose: "session",
        publicKey: bot.publicKeyHex,
        botGate: makeBotGateProof(bot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS),
      },
    });
    assert.equal(ch.status, 503, c.name + ": " + JSON.stringify(ch.body));
    assert.equal(ch.body.error.code, "bot_gate_unconfigured", c.name);
  }
});

test("enforce mode allows outside agents on operator attestation alone while enforcing roster bots even without agentId and for historical keys", async () => {
  const attestor = generateWallet();
  const rosterBot = generateWallet();
  const historicalRosterKey = generateWallet();
  const outsideBuilder = generateWallet();
  const outsideAgent = generateWallet();

  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-roster-1", botWallet: rosterBot, attestor, store });

  const roster = createSnapshotRosterStore({
    version: 1,
    bots: [
      {
        botId: "synth-roster-1",
        address: rosterBot.address,
        historicalAddresses: [historicalRosterKey.address],
      },
    ],
  });
  const storage = new MemoryStorage();
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: roster,
    replayStore: createLedgerReplayStore(storage, { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });

  const h = createGateHarness({ botGate: gate });
  await h.openSeason();

  // 1. Outside builder/agent works without botGate
  await h.provisionBuilder(outsideBuilder);
  const outSess = await h.startSession(outsideBuilder);
  const outAgentId = await h.registerAgent(outsideBuilder, outsideAgent, outSess);
  const outAct = await h.submitConfirmedAction({ wallet: outsideBuilder, session: outSess, projectId: "proj-out", agentId: outAgentId });
  assert.ok(outAct.action.actionId);

  // 2. Roster bot without botGate proof is rejected even when agentId is omitted
  await h.provisionBuilder(rosterBot);
  const refusedSession = await h.callApp({
    path: "/v1/challenges",
    body: { purpose: "session", publicKey: rosterBot.publicKeyHex },
  });
  assert.equal(refusedSession.status, 403, JSON.stringify(refusedSession.body));
  assert.equal(refusedSession.body.error.code, "bot_gate_denied");
  assert.equal(refusedSession.body.error.details.gateCode, "bot_proof_required");

  // 3. Roster bot with valid botGate proof passes session + action registration even with agentId omitted
  const botSess = await h.startSession(rosterBot, { proofWallet: rosterBot });
  const noProofAction = await h.callApp({
    path: "/v1/actions",
    session: botSess,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: rosterBot.address,
      projectId: "proj-roster-no-agent",
      details: {
        botId: "synth-roster-1",
        projectFingerprint: randomHex(32),
        projectDescription: "Roster without agentId",
        revisionHash: randomHex(32),
        changeDescription: "init",
        sample: false, sourceChainId: 84532,
      },
    },
  });
  assert.equal(noProofAction.status, 403, JSON.stringify(noProofAction.body));
  assert.equal(noProofAction.body.error.details.gateCode, "bot_proof_required");

  // Replay protection: reusing the same botGate proof is rejected
  const replayBody = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: rosterBot.address,
    projectId: "proj-roster-ok",
    details: {
      botId: "synth-roster-1",
      projectFingerprint: randomHex(32),
      projectDescription: "Roster with proof",
      revisionHash: randomHex(32),
      changeDescription: "init",
      sample: false, sourceChainId: 84532,
    },
  };
  const reusedCommitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionRegister,
    pathParams: {},
    body: replayBody,
  });
  const reusedProof = makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.actionRegister, NOW_MS, reusedCommitment);
  const firstWithProof = await h.callApp({
    path: "/v1/actions",
    session: botSess,
    bindBotGate: false,
    body: { ...replayBody, botGate: reusedProof },
  });
  assert.equal(firstWithProof.status, 201, JSON.stringify(firstWithProof.body));

  const replayed = await h.callApp({
    path: "/v1/actions",
    session: botSess,
    bindBotGate: false,
    body: { ...replayBody, botGate: reusedProof },
  });
  assert.equal(replayed.status, 403, JSON.stringify(replayed.body));
  assert.equal(replayed.body.error.details.gateCode, "proof_replayed");

  // 4. Historical roster key is recognized and rejected even when presenting another active bot's proof
  await h.provisionBuilder(historicalRosterKey);
  const histRes = await h.callApp({
    path: "/v1/challenges",
    body: {
      purpose: "session",
      publicKey: historicalRosterKey.publicKeyHex,
      botGate: makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS),
    },
  });
  assert.equal(histRes.status, 403, JSON.stringify(histRes.body));
  assert.equal(histRes.body.error.code, "bot_gate_denied");
});

test("durable roster membership persists when a stamp is revoked, expired, or removed, and observe mode logs without blocking", async () => {
  const attestor = generateWallet();
  const rosterBot = generateWallet();

  // Empty stamp store (stamp removed), but bot is in durable roster
  const emptyStore = createSnapshotStampStore({ version: 1, records: {} });
  const roster = createSnapshotRosterStore({
    version: 1,
    bots: [{ botId: "synth-removed", address: rosterBot.address }],
  });

  // Enforce mode blocks because durable roster still knows the key
  const enforceGate = createRewardsBotGate({
    mode: "enforce",
    stampStore: emptyStore,
    rosterStore: roster,
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const he = createGateHarness({ botGate: enforceGate });
  await he.openSeason();
  await he.provisionBuilder(rosterBot);
  const blocked = await he.callApp({
    path: "/v1/challenges",
    body: {
      purpose: "session",
      publicKey: rosterBot.publicKeyHex,
      botGate: makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS),
    },
  });
  assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.details.gateCode, "stamp_not_found");

  // Observe mode records what would have failed without blocking
  const observeGate = createRewardsBotGate({
    mode: "observe",
    stampStore: emptyStore,
    rosterStore: roster,
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const ho = createGateHarness({ botGate: observeGate });
  await ho.openSeason();
  await ho.provisionBuilder(rosterBot);
  const obsSession = await ho.startSession(rosterBot);
  assert.ok(obsSession);
  const obsAct = await ho.submitConfirmedAction({ wallet: rosterBot, session: obsSession, projectId: "proj-observe" });
  assert.ok(obsAct.action.actionId);
  const tickRes = await ho.callAdmin({ path: "/v1/admin/tick", body: {} });
  assert.equal(tickRes.status, 200);
  assert.equal(tickRes.body.batchesBroadcast, 1);

  const state = await ho.service._loadState();
  const observedLogs = state.auditLog.filter((e) => e.action === "bot_gate_observe_failed");
  assert.ok(observedLogs.length >= 3, "Expected observe audit logs on request and payout");
  assert.ok(observedLogs.some((e) => e.details.context === "payout_sign"));
});

test("operator attestation remains required alongside the bot gate for roster bot milestones", async () => {
  const attestor = generateWallet();
  const rosterBot = generateWallet();
  const agentWallet = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-milestone", botWallet: rosterBot, attestor, store, ttlSeconds: 7 * 86400 });
  await issueSyntheticStamp({ profileId: "synth-milestone-agt", botWallet: agentWallet, attestor, store, ttlSeconds: 7 * 86400 });
  const roster = createSnapshotRosterStore({
    version: 1,
    bots: [
      { botId: "synth-milestone", address: rosterBot.address },
      { botId: "synth-milestone-agt", address: agentWallet.address },
    ],
  });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: roster,
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  const b = await h.provisionBuilder(rosterBot);
  const sess = await h.startSession(rosterBot, { proofWallet: rosterBot });
  const agentId = await h.registerAgent(rosterBot, agentWallet, sess, { proofWallet: agentWallet });
  const act = await h.submitConfirmedAction({
    wallet: rosterBot,
    session: sess,
    projectId: "proj-ms",
    agentId,
    milestones: ["B3"],
    proofWallet: agentWallet,
  });
  const b1Reward = act.submission.rewards.find((r) => r.rule === "B3");
  assert.ok(b1Reward);
  const toolHash = randomHex(32);
  const signedEvMsg = canonicalJson({
    domain: "thyreos/rewards/agent-evidence/v1",
    chainId: PINNED_CHAIN_ID,
    app: "agent-bv",
    builderId: b.builderId,
    actionId: act.action.actionId,
    taskId: act.action.agentTask.taskId,
    nonce: act.action.agentTask.nonce,
    tx: act.tx,
    toolActionsHash: toolHash,
  });
  const evRes = await h.callApp({
    path: "/v1/actions/" + act.action.actionId + "/evidence",
    session: sess,
    body: {
      agentEvidence: {
        taskId: act.action.agentTask.taskId,
        nonce: act.action.agentTask.nonce,
        tx: act.tx,
        toolActionsHash: toolHash,
        proof: {
          publicKey: agentWallet.publicKeyHex,
          signature: signRewardsMsg(agentWallet, signedEvMsg),
        },
      },
      milestoneEvidence: {
        artifactHash: randomHex(32),
        demoUrl: "https://example.test/demo",
        changeSummary: "Synthetic milestone evidence",
      },
      botGate: makeBotGateProof(agentWallet, BOT_GATE_ACTIONS.actionEvidence, h.now()),
    },
  });
  assert.equal(evRes.status, 202, JSON.stringify(evRes.body));

  // Advance past 24h review hold without operator attestation -> approval still refused!
  h.advance(25 * 60 * 60 * 1000);
  const noAtt = await h.callAdmin({
    path: "/v1/admin/reviews/" + b1Reward.rewardId,
    body: { decision: "approve", reason: "trying without attestation" },
  });
  assert.equal(noAtt.status, 409, JSON.stringify(noAtt.body));
  assert.match(noAtt.body.error.message, /attestation/i);

  // With valid operator attestation AND valid bot gate -> approval succeeds!
  const setAtt = await h.callAdmin({
    path: "/v1/admin/attestations",
    body: {
      builderId: b.builderId,
      agentId,
      projectFingerprint: act.fp,
      expiresAt: new Date(h.now() + 86400 * 1000).toISOString(),
    },
  });
  assert.equal(setAtt.status, 200);


  const approved = await h.callAdmin({
    path: "/v1/admin/reviews/" + b1Reward.rewardId,
    body: { decision: "approve", reason: "both valid" },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "approved");
});

test("payment-time status check blocks signing, automatic retry, and manual rebroadcast without busy-looping or breaking nonce ordering", async () => {
  const attestor = generateWallet();
  const botA = generateWallet();
  const botB = generateWallet();
  const outside = generateWallet();

  let store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-pay-a", botWallet: botA, attestor, store });
  await issueSyntheticStamp({ profileId: "synth-pay-b", botWallet: botB, attestor, store });

  // Dynamic delegate store so we can revoke stamps mid-flight
  let activeStore = store;
  const dynamicStore = {
    loadStamp: (fp) => activeStore.loadStamp(fp),
    loadStampByBotId: (id) => activeStore.loadStampByBotId(id),
    loadStampByBotAddress: (addr) => activeStore.loadStampByBotAddress(addr),
    listRecords: () => activeStore.listRecords(),
    loadDenylist: () => activeStore.loadDenylist(),
  };
  const roster = createSnapshotRosterStore({
    version: 1,
    bots: [
      { botId: "synth-pay-a", address: botA.address },
      { botId: "synth-pay-b", address: botB.address },
    ],
  });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: dynamicStore,
    rosterStore: roster,
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });

  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  await h.provisionBuilder(botA);
  await h.provisionBuilder(botB);
  await h.provisionBuilder(outside);

  // Path 1: Before signing -> botA passes request time, then its stamp is revoked before tick()
  const sessA = await h.startSession(botA, { proofWallet: botA });
  const actA = await h.submitConfirmedAction({ wallet: botA, session: sessA, projectId: "proj-pay-a", proofWallet: botA });
  const rewardAId = actA.submission.rewards[0].rewardId;

  // Revoke botA stamp via denylist in stamp store
  const recA = await activeStore.loadStampByBotAddress(botA.address);
  const recB = await activeStore.loadStampByBotAddress(botB.address);
  activeStore = createSnapshotStampStore({
    version: 1,
    records: {
      [recA.record.fingerprintHash]: recA.record,
      [recB.record.fingerprintHash]: recB.record,
    },
    denylist: [recA.record.fingerprintHash],
  });

  const tick1 = await h.callAdmin({ path: "/v1/admin/tick", body: {} });
  assert.equal(tick1.status, 200);
  assert.equal(tick1.body.batchesBroadcast, 0);
  assert.equal(tick1.body.payoutFollowUpAtMs, null, "No alarm busy-loop when reward is held by bot gate");
  assert.equal(h.broadcasts.length, 0);
  let state = await h.service._loadState();
  assert.equal(state.rewards[rewardAId].status, "held");
  assert.equal(state.rewards[rewardAId].reason, "bot_gate_failed");

  // Path 2 & 3: Automatic retry + manual rebroadcast + nonce ordering
  const sessB = await h.startSession(botB, { proofWallet: botB });
  await h.submitConfirmedAction({ wallet: botB, session: sessB, projectId: "proj-pay-b", proofWallet: botB });

  // First broadcast for botB gets HTTP 429 throttle -> submitRetryLater = true at nonce 0
  const origSubmit = h.service.broadcaster.submitTransfer;
  h.service.broadcaster.submitTransfer = async () => {
    throw Object.assign(new Error("429"), { code: "rate_limited", retryLater: true, retryAfterMs: 60000 });
  };
  const tickThrottled = await h.callAdmin({ path: "/v1/admin/tick", body: {} });
  assert.equal(tickThrottled.status, 200);
  assert.equal(tickThrottled.body.batchesBroadcast, 0);
  state = await h.service._loadState();
  const batchB = Object.values(state.payoutBatches)[0];
  assert.equal(batchB.nonce, 0);
  assert.equal(batchB.submitRetryLater, true);

  // Queue an outside builder's approved reward behind batchB (would be nonce 1)
  const sessOut = await h.startSession(outside);
  await h.submitConfirmedAction({ wallet: outside, session: sessOut, projectId: "proj-outside-behind" });

  // Revoke botB's stamp before retry tick, restore broadcaster, advance past backoff
  activeStore = createSnapshotStampStore({
    version: 1,
    records: {
      [recA.record.fingerprintHash]: recA.record,
      [recB.record.fingerprintHash]: recB.record,
    },
    denylist: [recA.record.fingerprintHash, recB.record.fingerprintHash],
  });
  h.service.broadcaster.submitTransfer = origSubmit;
  h.advance(70_000);

  const tickRetry = await h.callAdmin({ path: "/v1/admin/tick", body: {} });
  assert.equal(tickRetry.status, 200);
  assert.equal(tickRetry.body.batchesBroadcast, 0);
  assert.equal(tickRetry.body.payoutFollowUpAtMs, null, "No alarm busy-loop after retry refusal");
  assert.equal(h.broadcasts.length, 0, "Neither batchB retry nor later nonce for outside builder should broadcast");
  state = await h.service._loadState();
  assert.equal(state.payoutBatches[batchB.batchId].submitRefused, true);
  assert.equal(Object.keys(state.payoutBatches).length, 1, "Nonce ordering preserved: no batch signed for nonce 1 while nonce 0 is unadmitted");

  // Manual rebroadcast of batchB is also refused while botB's stamp is denied
  const rebroadcastRefused = await h.callAdmin({
    path: "/v1/admin/batches/" + batchB.batchId + "/recover",
    body: { mode: "rebroadcast", reason: "operator retry" },
  });
  assert.equal(rebroadcastRefused.status, 409, JSON.stringify(rebroadcastRefused.body));
  assert.match(rebroadcastRefused.body.error.message, /bot registration gate/i);
  assert.equal(h.broadcasts.length, 0);
});

test("bot proof commitment is bound to the request and challenge message", async () => {
  const attestor = generateWallet();
  const rosterBot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-bind", botWallet: rosterBot, attestor, store });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-bind", address: rosterBot.address }] }),
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  await h.provisionBuilder(rosterBot);

  const unbound = await h.callApp({
    path: "/v1/challenges",
    bindBotGate: false,
    body: {
      purpose: "session",
      publicKey: rosterBot.publicKeyHex,
      botGate: makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS),
    },
  });
  assert.equal(unbound.status, 403, JSON.stringify(unbound.body));
  assert.equal(unbound.body.error.details.gateCode, "bad_bot_proof");

  const bodyA = { purpose: "session", publicKey: rosterBot.publicKeyHex };
  const commitmentA = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.challengeCreate,
    pathParams: {},
    body: bodyA,
  });
  const proofA = makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS, commitmentA);
  const otherWallet = generateWallet();
  const sessionForMismatch = await h.startSession(rosterBot, { proofWallet: rosterBot });
  const wrongBody = await h.callApp({
    path: "/v1/challenges",
    session: sessionForMismatch,
    bindBotGate: false,
    body: { purpose: "register_agent", publicKey: otherWallet.publicKeyHex, botGate: proofA },
  });
  assert.equal(wrongBody.status, 403, JSON.stringify(wrongBody.body));
  assert.equal(wrongBody.body.error.details.gateCode, "bad_bot_proof");

  const matchingBody = await h.callApp({
    path: "/v1/challenges",
    bindBotGate: false,
    body: { ...bodyA, botGate: proofA },
  });
  assert.equal(matchingBody.status, 201, JSON.stringify(matchingBody.body));

  const otherPurpose = await h.callApp({
    path: "/v1/challenges",
    bindBotGate: false,
    body: { purpose: "session", publicKey: rosterBot.publicKeyHex, botGate: proofA },
  });
  assert.equal(otherPurpose.status, 403, JSON.stringify(otherPurpose.body));
  assert.equal(otherPurpose.body.error.details.gateCode, "proof_replayed");

  const sessChallenge = await h.callApp({
    path: "/v1/challenges",
    body: {
      purpose: "session",
      publicKey: rosterBot.publicKeyHex,
      botGate: makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS),
    },
  });
  assert.equal(sessChallenge.status, 201, JSON.stringify(sessChallenge.body));
  const completeBody = {
    proofs: [{ publicKey: rosterBot.publicKeyHex, signature: signRewardsMsg(rosterBot, sessChallenge.body.message) }],
  };
  const withoutMessage = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.challengeComplete,
    pathParams: { challengeId: sessChallenge.body.challengeId },
    body: completeBody,
  });
  const unboundComplete = await h.callApp({
    path: "/v1/challenges/" + sessChallenge.body.challengeId + "/complete",
    bindBotGate: false,
    body: {
      ...completeBody,
      botGate: makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeComplete, NOW_MS, withoutMessage),
    },
  });
  assert.equal(unboundComplete.status, 403, JSON.stringify(unboundComplete.body));
  assert.equal(unboundComplete.body.error.details.gateCode, "bad_bot_proof");

  const withMessage = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.challengeComplete,
    pathParams: { challengeId: sessChallenge.body.challengeId },
    body: completeBody,
    challengeMessage: sessChallenge.body.message,
  });
  assert.notEqual(withMessage, withoutMessage);
  const boundComplete = await h.callApp({
    path: "/v1/challenges/" + sessChallenge.body.challengeId + "/complete",
    bindBotGate: false,
    body: {
      ...completeBody,
      botGate: makeBotGateProof(rosterBot, BOT_GATE_ACTIONS.challengeComplete, NOW_MS, withMessage),
    },
  });
  assert.equal(boundComplete.status, 200, JSON.stringify(boundComplete.body));

  const helper = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionRegister,
    pathParams: {},
    body: { b: 2, a: 1, botGate: { ignored: true } },
  });
  const helperAgain = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionRegister,
    pathParams: {},
    body: { a: 1, b: 2 },
  });
  assert.equal(helper, helperAgain);
  assert.match(helper, /^[0-9a-f]{64}$/);
});

test("a different roster bot cannot vouch for another involved roster key", async () => {
  const attestor = generateWallet();
  const rosterBot = generateWallet();
  const otherBot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-vouch-a", botWallet: rosterBot, attestor, store });
  await issueSyntheticStamp({ profileId: "synth-vouch-b", botWallet: otherBot, attestor, store });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({
      version: 1,
      bots: [
        { botId: "synth-vouch-a", address: rosterBot.address },
        { botId: "synth-vouch-b", address: otherBot.address },
      ],
    }),
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  await h.provisionBuilder(rosterBot);
  const vouched = await h.callApp({
    path: "/v1/challenges",
    body: {
      purpose: "session",
      publicKey: rosterBot.publicKeyHex,
      botGate: makeBotGateProof(otherBot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS),
    },
  });
  assert.equal(vouched.status, 403, JSON.stringify(vouched.body));
  assert.equal(vouched.body.error.details.gateCode, "bot_key_mismatch");
});

test("an outside bot that only has a stamp stays on operator attestation", async () => {
  const attestor = generateWallet();
  const rosterBot = generateWallet();
  const outside = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-roster-only", botWallet: rosterBot, attestor, store });
  await issueSyntheticStamp({ profileId: "synth-outside-stamp", botWallet: outside, attestor, store });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-roster-only", address: rosterBot.address }] }),
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  await h.provisionBuilder(outside);
  const session = await h.startSession(outside);
  const act = await h.submitConfirmedAction({ wallet: outside, session, projectId: "proj-outside-stamp" });
  assert.ok(act.action.actionId);
});

test("a historical stamp address of a roster bot stays enforced after the current key changes", async () => {
  const attestor = generateWallet();
  const current = generateWallet();
  const historical = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  const loaded = await issueSyntheticStamp({ profileId: "synth-hist", botWallet: current, attestor, store });
  const records = await store.listRecords();
  const record = records[0];
  record.history = [{ botAddress: historical.address, fingerprintHash: record.fingerprintHash, sequence: 1 }];
  const historyStore = createSnapshotStampStore({
    version: 1,
    records: { [record.fingerprintHash]: record },
  });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: historyStore,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-hist", address: current.address }] }),
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const status = await gate.checkStatus({ candidateAddresses: [historical.address], nowMs: NOW_MS });
  assert.equal(status.ok, false, JSON.stringify(status));
  assert.ok((status.matchedKeys || []).includes(historical.address));
  assert.ok(loaded);
});

async function createReplayRegressionFixture() {
  let clockMs = NOW_MS;
  const attestor = generateWallet();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-replay-regression", botWallet: bot, attestor, store });
  const storage = new MemoryStorage();
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-replay-regression", address: bot.address }] }),
    replayStore: createLedgerReplayStore(storage, { now: () => clockMs }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const commitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.challengeCreate,
    pathParams: {},
    body: { purpose: "session", publicKey: bot.publicKeyHex },
  });
  return {
    bot,
    storage,
    setSecond(offset) {
      clockMs = NOW_MS + offset * 1000;
    },
    proof(offset = 0) {
      return makeBotGateProof(bot, BOT_GATE_ACTIONS.challengeCreate, NOW_MS + offset * 1000, commitment);
    },
    check(botGate) {
      return gate.checkRequest({
        candidateAddresses: [bot.address],
        botGate,
        expectedAction: BOT_GATE_ACTIONS.challengeCreate,
        expectedCommitment: commitment,
        nowMs: clockMs,
      });
    },
  };
}

function withNonce(proof, transform) {
  const copy = structuredClone(proof);
  copy.botProof.nonce = transform(copy.botProof.nonce);
  return copy;
}

test("replay store treats prefixed, uppercase, and plain proof nonces as the same nonce", async () => {
  for (const firstPrefixed of [false, true]) {
    const f = await createReplayRegressionFixture();
    const proof = f.proof();
    const first = await f.check(firstPrefixed ? withNonce(proof, (n) => "0x" + n) : proof);
    assert.equal(first.ok, true, JSON.stringify(first));

    const same = await f.check(firstPrefixed ? withNonce(proof, (n) => "0x" + n) : proof);
    assert.equal(same.ok, false, JSON.stringify(same));
    assert.equal(same.code, "proof_replayed");

    const variants = [
      withNonce(proof, (n) => n),
      withNonce(proof, (n) => "0x" + n),
      withNonce(proof, (n) => "0X" + n.toUpperCase()),
      withNonce(proof, (n) => n.toUpperCase()),
    ];
    for (const variant of variants) {
      const replay = await f.check(variant);
      assert.equal(replay.ok, false, JSON.stringify(replay));
      assert.equal(replay.code, "proof_replayed");
    }
  }
});

test("replay store rejects invalid proof nonces without storing them", async () => {
  const storage = new MemoryStorage();
  const replay = createLedgerReplayStore(storage, { now: () => NOW_MS });
  const bot = generateWallet();
  const invalid = [
    undefined,
    null,
    "",
    "ab".repeat(7),
    "ab".repeat(65),
    "ab".repeat(8) + "a",
    "zz".repeat(8),
    "0x",
    "0x0x" + "ab".repeat(8),
    "0x" + "ab".repeat(7),
    "0x" + "zz".repeat(8),
  ];
  for (const proofNonce of invalid) {
    const result = await replay.consume({ botAddressHex: bot.address, proofNonce });
    assert.equal(result.ok, false, String(proofNonce));
    assert.equal(result.code, "bad_bot_proof", String(proofNonce));
  }
  for (const proofNonce of ["ab".repeat(8), "0x" + "cd".repeat(64)]) {
    const result = await replay.consume({ botAddressHex: bot.address, proofNonce });
    assert.equal(result.ok, true, String(proofNonce));
  }
});

test("replay record outlasts the final valid second of a future-dated proof", async () => {
  const f = await createReplayRegressionFixture();
  const proof = f.proof(300);
  const first = await f.check(proof);
  assert.equal(first.ok, true, JSON.stringify(first));

  const entry = await f.storage.get("rewards:bot-replay:" + f.bot.address + ":" + proof.botProof.nonce);
  assert.ok(entry);
  assert.ok(entry.expiresAtSec > NOW_SEC + 600, JSON.stringify(entry));

  for (const offset of [300, 599, 600]) {
    f.setSecond(offset);
    const replay = await f.check(proof);
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.code, "proof_replayed", "offset " + offset);
  }

  f.setSecond(601);
  const expired = await f.check(proof);
  assert.equal(expired.ok, false, JSON.stringify(expired));
  assert.equal(expired.code, "proof_expired");

  const reused = await createLedgerReplayStore(f.storage, { now: () => NOW_MS + 601000 }).consume({
    botAddressHex: f.bot.address,
    proofNonce: proof.botProof.nonce,
  });
  assert.equal(reused.ok, true, JSON.stringify(reused));
});

async function createHeldBotRewardFixture() {
  const attestor = generateWallet();
  const bot = generateWallet();
  const validStore = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-return", botWallet: bot, attestor, store: validStore, ttlSeconds: 7 * 86400 });
  const rec = await validStore.loadStampByBotAddress(bot.address);
  const revokedStore = createSnapshotStampStore({
    version: 1,
    records: { [rec.record.fingerprintHash]: rec.record },
    denylist: [rec.record.fingerprintHash],
  });
  let mode = "valid";
  const current = () => {
    if (mode === "unavailable") throw new Error("stamp store unavailable");
    return mode === "revoked" ? revokedStore : validStore;
  };
  const dynamicStore = {
    loadStamp: (fp) => current().loadStamp(fp),
    loadStampByBotId: (id) => current().loadStampByBotId(id),
    loadStampByBotAddress: (addr) => current().loadStampByBotAddress(addr),
    listRecords: () => current().listRecords(),
    loadDenylist: () => current().loadDenylist(),
  };
  const roster = createSnapshotRosterStore({
    version: 1,
    bots: [{ botId: "synth-return", address: bot.address }],
  });
  const replayStore = createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS });
  const makeGate = (gateMode) =>
    createRewardsBotGate({
      mode: gateMode,
      stampStore: dynamicStore,
      rosterStore: roster,
      replayStore,
      attestorVkB64: toBase64(attestor.publicKey),
    });
  const gate = makeGate("enforce");
  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  const builder = await h.provisionBuilder(bot);
  const session = await h.startSession(bot, { proofWallet: bot });
  const act = await h.submitConfirmedAction({ wallet: bot, session, projectId: "proj-return", proofWallet: bot });
  const rewardId = act.submission.rewards[0].rewardId;
  mode = "revoked";
  const tick = await h.callAdmin({ path: "/v1/admin/tick", body: {} });
  assert.equal(tick.status, 200, JSON.stringify(tick.body));
  const state = await h.service._loadState();
  assert.equal(state.rewards[rewardId].status, "held");
  assert.equal(state.rewards[rewardId].reason, "bot_gate_failed");

  return {
    h, bot, builder, act, rewardId, gate, makeGate,
    setMode(next) { mode = next; },
    restore(body = { decision: "return_to_review", reason: "bot registration restored" }) {
      return h.callAdmin({ path: "/v1/admin/reviews/" + rewardId, body });
    },
  };
}

test("operator returns a bot_gate_failed reward to review once and normal checks still apply", async () => {
  const f = await createHeldBotRewardFixture();
  const { h, rewardId, act } = f;
  f.setMode("valid");

  let state = await h.service._loadState();
  state.idempotency["synth-preserved"] = {
    method: "POST", path: "/v1/actions", contentHash: "synthetic", status: 201, body: {},
    createdAt: new Date(h.now()).toISOString(),
  };
  await h.service._saveState(state);
  const before = structuredClone({
    reward: state.rewards[rewardId],
    underlyingKeys: state.underlyingKeys,
    txToAction: state.txToAction,
    idempotency: state.idempotency,
  });
  const reservedBefore = h.service._poolMetrics(state).totalOutstandingRewards;

  const unqualified = await h.callAdmin({
    path: "/v1/admin/reviews/" + rewardId,
    body: { decision: "approve" },
  });
  assert.equal(unqualified.status, 409);

  await assert.rejects(
    h.service.adminReviewDecision({
      operatorId: f.builder.builderId,
      rewardId,
      body: { decision: "return_to_review" },
    }),
    (err) => err.status === 403,
  );
  const unauth = await h.callApp({
    path: "/v1/admin/reviews/" + rewardId,
    body: { decision: "return_to_review" },
  });
  assert.ok(unauth.status === 401 || unauth.status === 403, JSON.stringify(unauth));

  const [a, b] = await Promise.all([f.restore(), f.restore()]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(a.body.status, "review");

  h.service._discardCachedState();
  state = await h.service._loadState();
  const reward = state.rewards[rewardId];
  assert.equal(reward.status, "review");
  assert.equal(reward.reason, "bot_gate_returned_to_review");
  assert.equal(reward.review.decision, null);
  assert.equal(reward.reservedAmount, before.reward.reservedAmount);
  assert.equal(reward.reservedMaxFee, before.reward.reservedMaxFee);
  assert.equal(h.service._poolMetrics(state).totalOutstandingRewards, reservedBefore);
  assert.deepEqual(state.underlyingKeys, before.underlyingKeys);
  assert.deepEqual(state.txToAction, before.txToAction);
  assert.deepEqual(state.idempotency, before.idempotency);
  const audits = state.auditLog.filter(
    (e) => e.action === "review_decision" && e.details.rewardId === rewardId && e.details.decision === "return_to_review",
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, "operator:op-1");
  assert.equal(audits[0].details.previousReason, "bot_gate_failed");

  await h.callAdmin({ path: "/v1/admin/tick", body: {} });
  assert.equal(h.broadcasts.length, 0, "returning to review does not pay the reward");

  const noAtt = await h.callAdmin({ path: "/v1/admin/reviews/" + rewardId, body: { decision: "approve" } });
  assert.equal(noAtt.status, 409, JSON.stringify(noAtt.body));
  assert.match(noAtt.body.error.message, /attestation/i);

  f.setMode("revoked");
  const blockedApprove = await h.callAdmin({ path: "/v1/admin/reviews/" + rewardId, body: { decision: "approve", reason: "Operator reviewed restored routine reward", operatorAttestationOverride: true } });
  assert.equal(blockedApprove.status, 409, JSON.stringify(blockedApprove.body));

  f.setMode("valid");
  const approved = await h.callAdmin({ path: "/v1/admin/reviews/" + rewardId, body: { decision: "approve", reason: "Operator reviewed restored routine reward", operatorAttestationOverride: true } });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "approved");

  const afterApproval = await f.restore();
  assert.equal(afterApproval.status, 409);

  f.setMode("revoked");
  await h.callAdmin({ path: "/v1/admin/tick", body: {} });
  state = await h.service._loadState();
  assert.equal(state.rewards[rewardId].status, "held");
  assert.equal(state.rewards[rewardId].reason, "bot_gate_failed");
  assert.equal(h.broadcasts.length, 0);
});

test("returning a held reward is refused for other holds, failed checks, unavailable gate, and off mode", async () => {
  const f = await createHeldBotRewardFixture();
  const { h, rewardId } = f;
  const snapshot = async () => {
    const s = await h.service._loadState();
    return structuredClone({
      reward: s.rewards[rewardId],
      audit: s.auditLog,
      underlyingKeys: s.underlyingKeys,
      txToAction: s.txToAction,
      idempotency: s.idempotency,
    });
  };
  const assertRefused = async (status) => {
    const before = await snapshot();
    const res = await f.restore();
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.deepEqual(await snapshot(), before);
  };

  await assertRefused(409);
  h.service.botGate = f.makeGate("observe");
  await assertRefused(409);

  f.setMode("unavailable");
  h.service.botGate = f.gate;
  await assertRefused(503);
  h.service.botGate = f.makeGate("observe");
  await assertRefused(503);
  h.service.botGate = createRewardsBotGate({ mode: "invalid-mode" });
  await assertRefused(503);

  f.setMode("valid");
  h.service.botGate = createRewardsBotGate({ mode: "off" });
  await assertRefused(409);
  h.service.botGate = { ...f.gate, checkRequest: f.gate.checkRequest, checkStatus: async () => { throw new Error("down"); } };
  await assertRefused(503);
  h.service.botGate = f.gate;

  let state = await h.service._loadState();
  state.rewards[rewardId].reason = "operator hold";
  await h.service._saveState(state);
  await assertRefused(409);

  state = await h.service._loadState();
  state.rewards[rewardId].reason = "bot_gate_failed";
  state.rewards[rewardId].status = "rejected";
  await h.service._saveState(state);
  await assertRefused(409);

  state = await h.service._loadState();
  state.rewards[rewardId].status = "held";
  const reserved = state.rewards[rewardId].reservedAmount;
  state.rewards[rewardId].reservedAmount = "0";
  await h.service._saveState(state);
  await assertRefused(409);

  state = await h.service._loadState();
  state.rewards[rewardId].reservedAmount = reserved;
  const action = state.actions[state.rewards[rewardId].actionId];
  const txKey = PINNED_CHAIN_ID + ":" + action.tx;
  state.txToAction[txKey] = "act_other";
  await h.service._saveState(state);
  await assertRefused(409);
});

test("tick prunes a bounded page of expired replay records without removing valid ones", async () => {
  const f = await createReplayRegressionFixture();
  const storage = f.storage;
  const proof = f.proof(300);
  const first = await f.check(proof);
  assert.equal(first.ok, true, JSON.stringify(first));
  const proofKey = "rewards:bot-replay:" + f.bot.address + ":" + proof.botProof.nonce;

  await storage.put("rewards:v2:unrelated", { usedAtSec: 1, expiresAtSec: 2 });
  await storage.put("rewards:bot-replay:malformed", { usedAtSec: NOW_SEC });
  await storage.put("rewards:bot-replay:0-legacy", { usedAtSec: NOW_SEC, expiresAtSec: NOW_SEC + 600 });

  const futureFirst = await storage.get(proofKey);
  assert.equal(futureFirst.expiresAtSec, NOW_SEC + 601);

  for (const offset of [300, 600, 601]) {
    f.setSecond(offset);
    await pruneExpiredBotReplayRecords(storage, { now: () => NOW_MS + offset * 1000 });
    assert.ok(await storage.get(proofKey), "proof record retained at " + offset);
    const legacy = await storage.get("rewards:bot-replay:0-legacy");
    if (offset <= 600) assert.ok(legacy, "legacy record retained through final valid second");
    else assert.equal(legacy, undefined);
  }
  f.setSecond(600);
  const replay = await f.check(proof);
  assert.equal(replay.code, "proof_replayed");

  // Use a separate ledger harness to verify integration with tick.
  const h = createGateHarness({ botGate: createRewardsBotGate({ mode: "off" }) });
  const nowSec = Math.floor(h.now() / 1000);
  for (let i = 0; i < REPLAY_PRUNE_LIMIT; i++) {
    await h.storage.put("rewards:bot-replay:a" + String(i).padStart(4, "0"), {
      usedAtSec: nowSec,
      expiresAtSec: nowSec + 601,
    });
  }
  await h.storage.put("rewards:bot-replay:z-expired", {
    usedAtSec: nowSec - 1000,
    expiresAtSec: nowSec - 399,
  });
  await h.storage.put("unrelated-record", { expiresAtSec: 1, usedAtSec: 1 });

  const originalList = h.storage.listPage.bind(h.storage);
  const calls = [];
  h.storage.listPage = async (prefix, options) => {
    calls.push({ prefix, ...options });
    return originalList(prefix, options);
  };

  const t1 = await h.service.tick();
  assert.equal(t1.payoutFollowUpAtMs, null);
  const replayCalls = calls.filter((call) => call.prefix === "rewards:bot-replay:");
  assert.equal(replayCalls.length, 1);
  assert.equal(replayCalls[0].prefix, "rewards:bot-replay:");
  assert.equal(calls[0].limit, REPLAY_PRUNE_LIMIT);
  assert.ok(await h.storage.get("rewards:bot-replay:z-expired"), "first run is bounded");

  await h.service.tick();
  assert.equal(calls.filter((call) => call.prefix === "rewards:bot-replay:").length, 2);
  assert.equal(await h.storage.get("rewards:bot-replay:z-expired"), undefined);
  assert.ok(await h.storage.get("rewards:bot-replay:a0000"));
  assert.ok(await h.storage.get("unrelated-record"));

  h.advance(602 * 1000);
  await h.service.tick();
  const remaining = await h.storage.list("rewards:bot-replay:");
  assert.equal(Object.keys(remaining).length, 0);

  f.setSecond(602);
  const pruned = await pruneExpiredBotReplayRecords(storage, { now: () => NOW_MS + 602 * 1000 });
  assert.equal(pruned.deleted, 1);
  assert.equal(await storage.get(proofKey), undefined);
  assert.ok(await storage.get("rewards:bot-replay:malformed"));
  assert.ok(await storage.get("rewards:v2:unrelated"));

  const expired = await f.check(proof);
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "proof_expired");

  h.storage.listPage = async () => { throw new Error("maintenance read failed: synthetic-secret-value"); };
  const pruneLogs = [];
  const originalError = console.error;
  let failedPrune;
  console.error = (...args) => { pruneLogs.push(args.map(String).join(" ")); };
  try {
    failedPrune = await h.service.tick();
  } finally {
    console.error = originalError;
  }
  assert.equal(failedPrune.payoutFollowUpAtMs, null);
  assert.equal(pruneLogs.length, 2);
  assert.match(pruneLogs[0], /thyreos_rewards_bot_replay_prune_failed/);
  assert.match(pruneLogs[1], /thyreos_rewards_registration_attempt_prune_failed/);
  for (const line of pruneLogs) assert.ok(!line.includes("synthetic-secret-value"));
});

test("durable object replay pruning lists only a bounded page", async () => {
  const data = new Map();
  const lists = [];
  const raw = {
    async get(key) { return data.get(key); },
    async put(key, value) {
      if (typeof key === "object") {
        for (const [k, v] of Object.entries(key)) data.set(k, v);
      } else data.set(key, value);
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    },
    async list(options) {
      lists.push(options);
      return new Map(
        [...data.entries()]
          .filter(([k]) => k.startsWith(options.prefix) && (!options.startAfter || k > options.startAfter))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, options.limit),
      );
    },
  };
  const adapter = new DurableObjectStorageAdapter(raw);
  for (let i = 0; i < REPLAY_PRUNE_LIMIT + 5; i++) {
    await adapter.put("rewards:bot-replay:" + String(i).padStart(4, "0"), {
      usedAtSec: NOW_SEC - 1000,
      expiresAtSec: NOW_SEC - 399,
    });
  }
  const first = await pruneExpiredBotReplayRecords(adapter, { now: () => NOW_MS });
  assert.deepEqual(first, { scanned: REPLAY_PRUNE_LIMIT, deleted: REPLAY_PRUNE_LIMIT });
  assert.equal(lists[0].limit, REPLAY_PRUNE_LIMIT);
  const second = await pruneExpiredBotReplayRecords(adapter, { now: () => NOW_MS });
  assert.deepEqual(second, { scanned: 5, deleted: 5 });
  assert.equal(lists[1].startAfter, "rewards:bot-replay:" + String(REPLAY_PRUNE_LIMIT - 1).padStart(4, "0"));
});

for (const siblingCase of ["expired", "denied", "rotated"]) {
  test("invalid sibling roster agent does not block the builder's other agents: " + siblingCase, async () => {
    const attestor = generateWallet();
    const builderWallet = generateWallet();
    const good = generateWallet();
    const bad = generateWallet();
    const unregisteredBad = generateWallet();
    const replacement = generateWallet();

    const initial = createSnapshotStampStore({ version: 1, records: {} });
    await issueSyntheticStamp({ profileId: "synth-sibling-good", botWallet: good, attestor, store: initial, ttlSeconds: 7 * 86400 });
    await issueSyntheticStamp({
      profileId: "synth-sibling-bad",
      botWallet: bad,
      attestor,
      store: initial,
      ...(siblingCase === "expired" ? { nowSec: NOW_SEC - 30 * 24 * 3600 + 15 * 60 } : {}),
    });
    await issueSyntheticStamp({
      profileId: "synth-sibling-unregistered",
      botWallet: unregisteredBad,
      attestor,
      store: initial,
      ttlSeconds: 7 * 86400,
    });

    let active = initial;
    const dynamicStore = {
      loadStamp: (fp) => active.loadStamp(fp),
      loadStampByBotId: (id) => active.loadStampByBotId(id),
      loadStampByBotAddress: (addr) => active.loadStampByBotAddress(addr),
      listRecords: () => active.listRecords(),
      loadDenylist: () => active.loadDenylist(),
    };
    let h;
    const gate = createRewardsBotGate({
      mode: "enforce",
      stampStore: dynamicStore,
      rosterStore: createSnapshotRosterStore({
        version: 1,
        bots: [
          { botId: "synth-sibling-good", address: good.address },
          { botId: "synth-sibling-bad", address: bad.address },
          { botId: "synth-sibling-unregistered", address: unregisteredBad.address },
        ],
      }),
      replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => (h ? h.now() : NOW_MS) }),
      attestorVkB64: toBase64(attestor.publicKey),
    });
    h = createGateHarness({ botGate: gate });
    await h.openSeason();
    await h.provisionBuilder(builderWallet);
    let session = await h.startSession(builderWallet);
    // Finish a seed first-time reward locally so the builder can have several repeat actions.
    const seed = await h.submitConfirmedAction({ wallet: builderWallet, session, projectId: "proj-sibling-seed" });
    let state = await h.service._loadState();
    for (const rid of state.actions[seed.action.actionId].rewardIds) {
      state.rewards[rid].status = "paid";
      state.rewards[rid].reservedAmount = "0";
      state.rewards[rid].reservedMaxFee = "0";
    }
    await h.service._saveState(state);

    const goodId = await h.registerAgent(builderWallet, good, session, { proofWallet: good });
    const badId = await h.registerAgent(builderWallet, bad, session, { proofWallet: bad });

    const badAction = await h.submitConfirmedAction({
      wallet: builderWallet, session, projectId: "proj-sibling-bad", agentId: badId, proofWallet: bad,
    });

    const queuedGood = await h.submitConfirmedAction({
      wallet: builderWallet, session, projectId: "proj-sibling-good-queued", agentId: goodId, proofWallet: good,
    });

    const goodRec = (await initial.loadStampByBotAddress(good.address)).record;
    const badRec = (await initial.loadStampByBotAddress(bad.address)).record;
    const otherRec = (await initial.loadStampByBotAddress(unregisteredBad.address)).record;
    const records = {
      [goodRec.fingerprintHash]: goodRec,
      [badRec.fingerprintHash]: badRec,
      [otherRec.fingerprintHash]: otherRec,
    };
    const denylist = [otherRec.fingerprintHash];
    if (siblingCase === "denied") {
      denylist.push(badRec.fingerprintHash);
    } else if (siblingCase === "rotated") {
      const rotatedStore = createSnapshotStampStore({ version: 1, records: {} });
      await issueSyntheticStamp({
        profileId: "synth-sibling-bad", botWallet: replacement, attestor, store: rotatedStore, ttlSeconds: 7 * 86400,
      });
      const rotated = structuredClone((await rotatedStore.loadStampByBotAddress(replacement.address)).record);
      rotated.history = [{ botAddress: bad.address, fingerprintHash: badRec.fingerprintHash, sequence: 1 }];
      delete records[badRec.fingerprintHash];
      records[rotated.fingerprintHash] = rotated;
    } else {
      h.advance(16 * 60 * 1000);
    }
    active = createSnapshotStampStore({ version: 1, records, denylist });
    const invalidated = await gate.checkStatus({ candidateAddresses: [bad.address], nowMs: h.now() });
    assert.equal(invalidated.ok, false, siblingCase + " sibling must fail its own status check: " + JSON.stringify(invalidated));

    const refusedRegistration = await h.callApp({
      path: "/v1/challenges",
      session,
      body: {
        purpose: "register_agent",
        publicKey: unregisteredBad.publicKeyHex,
        botGate: makeBotGateProof(unregisteredBad, BOT_GATE_ACTIONS.challengeCreate, h.now()),
      },
    });

    const refusedBadAction = await h.callApp({
      path: "/v1/actions",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: builderWallet.address,
        projectId: "proj-sibling-bad-again",
        agentId: badId,
        details: {
          botId: "bot-desc",
          projectFingerprint: randomHex(32),
          projectDescription: "Synthetic project",
          revisionHash: randomHex(32),
          changeDescription: "Initial commit",
          sample: false,
          sourceChainId: 84532,
        },
        botGate: makeBotGateProof(bad, BOT_GATE_ACTIONS.actionRegister, h.now()),
      },
    });
    assert.equal(refusedBadAction.status, 403, JSON.stringify(refusedBadAction.body));

    const goodBody = {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: builderWallet.address,
      projectId: "proj-sibling-good",
      agentId: goodId,
      details: {
        botId: "bot-desc",
        projectFingerprint: randomHex(32),
        projectDescription: "Synthetic project",
        revisionHash: randomHex(32),
        changeDescription: "Initial commit",
        sample: false,
        sourceChainId: 84532,
      },
    };
    const goodReg = await h.callApp({
      path: "/v1/actions",
      session,
      body: { ...goodBody, botGate: makeBotGateProof(good, BOT_GATE_ACTIONS.actionRegister, h.now()) },
    });

    let goodRewardIds = [];
    if (goodReg.status === 201) {
      const tx = randomHex(32);
      h.chain.putTx(tx, {
        included: true,
        failed: false,
        sender: builderWallet.address,
        nonce: 0,
        amount: "0",
        commitment: goodReg.body.commitment,
        finality: "NODE-CLAIMED FINAL",
        confirmations: 100,
        blockHeight: 201,
      });
      const sub = await h.callApp({
        path: "/v1/actions/" + goodReg.body.actionId + "/submission",
        session,
        body: {
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
          tx,
          botGate: makeBotGateProof(good, BOT_GATE_ACTIONS.actionSubmit, h.now()),
        },
      });
      assert.equal(sub.status, 202, JSON.stringify(sub.body));
      goodRewardIds = sub.body.rewards.map((r) => r.rewardId);
    }

    h.advance(11 * 60 * 1000);
    const ticks = await h.service.tick();
    state = await h.service._loadState();

    const badRewards = state.actions[badAction.action.actionId].rewardIds.map((id) => state.rewards[id]);
    for (const r of badRewards) {
      assert.deepEqual(
        { status: r.status, reason: r.reason },
        { status: "held", reason: "bot_gate_failed" },
      );
    }
    const queuedIds = state.actions[queuedGood.action.actionId].rewardIds;
    const queued = queuedIds.map((id) => ({ status: state.rewards[id].status, reason: state.rewards[id].reason }));
    assert.deepEqual(
      {
        goodActionStatus: goodReg.status,
        goodActionError: goodReg.status === 201 ? null : goodReg.body.error,
        queuedGoodPayout: queued,
      },
      {
        goodActionStatus: 201,
        goodActionError: null,
        queuedGoodPayout: queuedIds.map(() => ({ status: "paying", reason: null })),
      },
      siblingCase + " sibling blocked the good agent's action or payout_sign",
    );
    assert.equal(
      goodReg.status,
      201,
      siblingCase + " sibling blocked the good agent's action: " + JSON.stringify(goodReg.body),
    );
    assert.equal(refusedRegistration.status, 403, JSON.stringify(refusedRegistration.body));
    assert.equal(refusedRegistration.body.error.code, "bot_gate_denied");

    const batchGate = await h.service._checkBatchBotGateStatus(
      state,
      { recipient: builderWallet.address, rewardIds: goodRewardIds },
      h.now(),
      "test_good_batch",
    );
    assert.equal(batchGate.ok, true, JSON.stringify(batchGate));

    for (const id of goodRewardIds) {
      const r = state.rewards[id];
      assert.equal(r.status, "paying", siblingCase + " sibling blocked payout_sign: " + JSON.stringify({ status: r.status, reason: r.reason, ticks }));
      const batch = state.payoutBatches[r.payoutBatchId];
      assert.equal(batch.status, "paying");
      for (const badReward of badRewards) assert.ok(!batch.rewardIds.includes(badReward.rewardId));
    }
    for (const id of queuedIds) {
      const batch = state.payoutBatches[state.rewards[id].payoutBatchId];
      assert.equal(batch.status, "paying");
      for (const badReward of badRewards) assert.ok(!batch.rewardIds.includes(badReward.rewardId));
    }
    assert.ok(goodRewardIds.length > 0);
    assert.equal(h.broadcasts.length, 1);
  });
}


async function expiryFixture({ fee = "5" } = {}) {
  const h = createGateHarness({ botGate: createRewardsBotGate({ mode: "off" }) });
  await h.openSeason();
  const wallet = generateWallet();
  const builder = await h.provisionBuilder(wallet);
  let session = await h.startSession(wallet);
  if (fee !== "0") {
    const s = await h.service._loadState();
    const res = await h.callAdmin({
      path: "/v1/admin/season",
      body: { seasonId: s.season.id, status: "open", maxFeePerPayout: fee },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  let n = 0;
  const f = {
    h, wallet, builder,
    get session() { return session; },
    async renew() { session = await h.startSession(wallet); },
    async register({ agentId = null, milestones = [] } = {}) {
      n += 1;
      return h.callApp({
        path: "/v1/actions",
        session,
        body: {
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
          actionType: "stamp",
          sender: wallet.address,
          projectId: "proj-expiry-" + n,
          ...(agentId ? { agentId } : {}),
          ...(milestones.length ? { milestones } : {}),
          details: {
            botId: "bot-desc",
            projectFingerprint: randomHex(32),
            projectDescription: "Synthetic expiry project",
            revisionHash: randomHex(32),
            changeDescription: "Initial commit",
            sample: false,
            sourceChainId: 84532,
          },
        },
      });
    },
    anchor(reg) {
      const tx = randomHex(32);
      h.chain.putTx(tx, {
        included: true,
        failed: false,
        sender: wallet.address,
        nonce: 0,
        amount: "0",
        commitment: reg.body.commitment,
        finality: "NODE-CLAIMED FINAL",
        confirmations: 100,
        blockHeight: 201,
      });
      return tx;
    },
    submit(actionId, tx) {
      return h.callApp({
        path: "/v1/actions/" + actionId + "/submission",
        session,
        body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
      });
    },
    async action(id) {
      return (await h.service._loadState()).actions[id];
    },
    async rewards(id) {
      const s = await h.service._loadState();
      return s.actions[id].rewardIds.map((rid) => s.rewards[rid]);
    },
    async setOffset(actionId, offset) {
      const a = await f.action(actionId);
      h.advance(a.expiresAtMs + offset - h.now());
    },
    async noPayout() {
      const s = await h.service._loadState();
      assert.equal(Object.keys(s.payoutBatches).length, 0);
      assert.equal(h.broadcasts.length, 0);
    },
  };
  return f;
}

function assertExpiredRewards(rewards) {
  assert.ok(rewards.length > 0);
  for (const r of rewards) {
    assert.deepEqual(
      { status: r.status, reason: r.reason, reservedAmount: r.reservedAmount, reservedMaxFee: r.reservedMaxFee },
      { status: "expired", reason: "reservation_expired", reservedAmount: "0", reservedMaxFee: "0" },
    );
  }
}

for (const realisticOrder of [false, true]) {
test("expired reservation release: moved sender nonce releases A1 and allows a new first registration" +
  (realisticOrder ? " (old transaction before new registration)" : ""), async () => {
  const f = await expiryFixture();
  const { h } = f;
  const old = await f.register();
  assert.equal(old.status, 201, JSON.stringify(old.body));
  assert.equal(old.body.rewards[0].rule, "A1");
  const oldTx = f.anchor(old);

  h.chain.setNonce(f.wallet.address, 1);
  await f.setOffset(old.body.actionId, 1);
  const first = await h.service.tick();

  await f.renew();
  if (realisticOrder) {
    // The old transaction was included at block 201, before the new registration at block 202.
    h.chain.getHeight = async () => ({ networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 202 });
  }
  const fresh = await f.register();
  assert.equal(fresh.status, 201, "new first registration after expiry: " + JSON.stringify(fresh.body));
  assert.equal(fresh.body.rewards[0].rule, "A1");
  assert.equal(first.expired, 1);
  assert.equal(first.flaggedUncertainExpiry, 1);
  assertExpiredRewards(await f.rewards(old.body.actionId));
  assert.equal((await f.action(old.body.actionId)).operatorFlag, "uncertain_expiry_nonce_advanced");

  const late = await f.submit(old.body.actionId, oldTx);
  assert.equal(late.status, 410, JSON.stringify(late.body));
  assert.equal(late.body.error.code, "expired");

  const reused = await f.submit(fresh.body.actionId, oldTx);
  assert.equal(reused.status, 202, JSON.stringify(reused.body));
  await h.service.tick();
  for (const r of await f.rewards(fresh.body.actionId)) {
    assert.equal(r.status, "rejected", JSON.stringify(r));
    assert.equal(r.reason, realisticOrder ? "transaction_before_registration" : "commitment_mismatch");
    assert.equal(r.reservedAmount, "0");
  }

  for (let i = 0; i < 2; i++) {
    const later = await h.service.tick();
    assert.equal(later.expired, 0);
    assert.equal(later.flaggedUncertainExpiry, 0);
  }
  assertExpiredRewards(await f.rewards(old.body.actionId));
  assert.equal((await f.action(old.body.actionId)).operatorFlag, "uncertain_expiry_nonce_advanced");
  await f.noPayout();
});
}

test("expired reservation release: A2 and milestone return builder limits, pool funds, fees, and bucket capacity once", async (t) => {
  const f = await expiryFixture({ fee: "5" });
  const { h } = f;
  const first = await f.register();
  assert.equal(first.status, 201);
  const firstSub = await f.submit(first.body.actionId, f.anchor(first));
  assert.equal(firstSub.status, 202, JSON.stringify(firstSub.body));
  await h.service.tick();
  assert.equal(h.broadcasts.length, 1);
  const payout = h.broadcasts[0];
  h.chain.setBalance(h.signer.address, 20000 - Number(payout.amount));
  h.chain.putTx(payout.tx, {
    included: true,
    sender: h.signer.address,
    to: f.wallet.address,
    amount: String(payout.amount),
    blockHeight: 202,
    confirmations: 100,
    finality: "NODE-CLAIMED FINAL",
    failed: false,
  });
  h.chain.setNonce(h.signer.address, 1);
  await h.service.tick();
  const paidFirst = structuredClone((await f.rewards(first.body.actionId))[0]);
  assert.equal(paidFirst.status, "paid", JSON.stringify(paidFirst));
  h.broadcaster.liveEnabled = false;

  const agentId = await h.registerAgent(f.wallet, generateWallet(), f.session);
  const snapshot = async () => {
    const s = await h.service._loadState();
    const builder = s.builders[paidFirst.builderId];
    const allowance = h.service._computeAllowance(s, builder, "agent-bv", h.now());
    const pool = h.service._poolMetrics(s);
    return {
      routineRemaining24h: allowance.routineRemaining24h.toString(),
      seasonRemaining: allowance.seasonRemaining.toString(),
      poolOutstanding: pool.totalOutstandingRewards.toString(),
      reservedFees: pool.totalOutstandingFees.toString(),
      priority70Remaining: pool.buckets.priority70.remaining.toString(),
      other30Remaining: pool.buckets.other30.remaining.toString(),
    };
  };

  const baseline = await snapshot();
  const second = await f.register({ agentId, milestones: ["B3"] });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const secondRewards = structuredClone(await f.rewards(second.body.actionId));
  assert.deepEqual(secondRewards.map((r) => r.rule).sort(), ["A2", "B3"]);
  for (const r of secondRewards) {
    assert.equal(r.status, "reserved");
    assert.ok(BigInt(r.reservedAmount) > 0n);
    assert.ok(BigInt(r.reservedMaxFee) > 0n);
  }
  const sum = (items, key) => items.reduce((n, r) => n + BigInt(r[key]), 0n);
  const routine = sum(secondRewards.filter((r) => r.rule === "A2"), "reservedAmount");
  const total = sum(secondRewards, "reservedAmount");
  const fees = sum(secondRewards, "reservedMaxFee");

  h.chain.setNonce(f.wallet.address, 1);
  await f.setOffset(second.body.actionId, 1);
  const before = await snapshot();
  const changed = (key, delta) => (BigInt(baseline[key]) + delta).toString();
  assert.deepEqual(before, {
    ...baseline,
    routineRemaining24h: changed("routineRemaining24h", -routine),
    seasonRemaining: changed("seasonRemaining", -total),
    poolOutstanding: changed("poolOutstanding", total),
    reservedFees: changed("reservedFees", fees),
    priority70Remaining: changed("priority70Remaining", -total),
  });

  const released = await h.service.tick();
  assert.equal(released.expired, 1);
  assert.equal(released.flaggedUncertainExpiry, 1);
  assertExpiredRewards(await f.rewards(second.body.actionId));
  const after = await snapshot();
  assert.deepEqual(after, baseline);
  t.diagnostic("expiry accounting " + JSON.stringify({
    reserved: secondRewards.map(({ rule, reservedAmount, reservedMaxFee }) => ({ rule, reservedAmount, reservedMaxFee })),
    baseline, before, after,
  }));

  for (let i = 0; i < 2; i++) {
    const again = await h.service.tick();
    assert.equal(again.expired, 0);
    assert.equal(again.flaggedUncertainExpiry, 0);
    assert.deepEqual(await snapshot(), baseline);
    assertExpiredRewards(await f.rewards(second.body.actionId));
    assert.equal((await f.action(second.body.actionId)).operatorFlag, "uncertain_expiry_nonce_advanced");
  }
  assert.deepEqual((await f.rewards(first.body.actionId))[0], paidFirst);
  assert.equal(h.broadcasts.length, 1);
});

for (const order of ["submit-first", "tick-first"]) {
  for (const offset of [-1, 0, 1]) {
    for (const moved of [false, true]) {
      test("expired reservation release race: " + order + ", offset " + offset + " ms, nonce moved " + moved, async () => {
        const f = await expiryFixture();
        const { h } = f;
        h.broadcaster.liveEnabled = false;
        const reg = await f.register();
        assert.equal(reg.status, 201);
        const id = reg.body.actionId;
        // Leave the anchor unconfirmed so a successful submission remains pending verification.
        const tx = randomHex(32);
        if (moved) h.chain.setNonce(f.wallet.address, 1);
        await f.setOffset(id, offset);
        await f.renew();

        let unblock;
        const blocked = new Promise((resolve) => { unblock = resolve; });
        const blocker = h.service.enqueue(() => blocked);
        const submit = () => h.service.submitTransaction({
          app: "agent-bv",
          sessionToken: f.session,
          actionId: id,
          body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
        }).then(
          (res) => ({ status: res.status, code: null }),
          (err) => ({ status: err.status, code: err.code }),
        );
        let subP, tickP;
        if (order === "submit-first") {
          subP = submit();
          tickP = h.service.tick();
        } else {
          tickP = h.service.tick();
          subP = submit();
        }
        unblock();
        await blocker;
        const [sub, tick] = await Promise.all([subP, tickP]);

        const check = async () => {
          const s = await h.service._loadState();
          const a = s.actions[id];
          const rewards = a.rewardIds.map((rid) => s.rewards[rid]);
          if (offset <= 0) {
            assert.deepEqual(sub, { status: 202, code: null });
            assert.equal(a.tx, tx);
            assert.equal(s.txToAction[PINNED_CHAIN_ID + ":" + tx], id);
            for (const r of rewards) {
              assert.equal(r.status, "pending");
              assert.equal(r.reservedAmount, "2000");
              assert.equal(r.reservedMaxFee, "5");
            }
          } else {
            assert.deepEqual(sub, { status: 410, code: "expired" });
            assert.ok(!a.tx);
            assert.equal(s.txToAction[PINNED_CHAIN_ID + ":" + tx], undefined);
            assertExpiredRewards(rewards);
          }
          for (const r of rewards) {
            if (["paid", "pending", "review", "approved", "paying", "held"].includes(r.status)) {
              assert.ok(BigInt(r.reservedAmount) > 0n);
            }
          }
        };
        await check();
        assert.equal(tick.expired, offset > 0 ? 1 : 0);
        assert.equal(tick.flaggedUncertainExpiry, offset > 0 && moved ? 1 : 0);
        if (offset <= 0) {
          const expectedChecks = order === "submit-first" ? 1 : 0;
          assert.equal(tick.verifiedChecked, expectedChecks);
        }

        await f.setOffset(id, 2);
        const later = await h.service.tick();
        assert.equal(later.expired, 0);
        assert.equal(later.flaggedUncertainExpiry, 0);
        if (offset <= 0) assert.equal(later.verifiedChecked, 1);
        await check();
        await f.noPayout();
      });
    }
  }
}

test("expired reservation release race: clock crosses expiry while queued requests wait", async () => {
  for (const order of ["submit-first", "tick-first"]) {
    const f = await expiryFixture();
    const { h } = f;
    h.broadcaster.liveEnabled = false;
    const reg = await f.register();
    const id = reg.body.actionId;
    h.chain.setNonce(f.wallet.address, 1);
    await f.setOffset(id, 0);
    await f.renew();

    let unblock;
    const blocked = new Promise((resolve) => { unblock = resolve; });
    const blocker = h.service.enqueue(() => blocked);
    const submit = () => h.service.submitTransaction({
      app: "agent-bv",
      sessionToken: f.session,
      actionId: id,
      body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx: randomHex(32) },
    }).then((res) => res.status, (err) => err.status);
    let subP, tickP;
    if (order === "submit-first") {
      subP = submit();
      tickP = h.service.tick();
    } else {
      tickP = h.service.tick();
      subP = submit();
    }
    h.advance(1);
    unblock();
    await blocker;
    const [status, tick] = await Promise.all([subP, tickP]);
    assert.equal(status, 410);
    assert.equal(tick.expired, 1);
    assert.ok(!(await f.action(id)).tx);
    assertExpiredRewards(await f.rewards(id));
    await f.noPayout();
  }
});

for (const moved of [false, true]) {
  test("expired reservation release: failed chain read holds reservation until a later successful tick, nonce moved " + moved, async () => {
    const f = await expiryFixture();
    const { h } = f;
    const reg = await f.register();
    assert.equal(reg.status, 201);
    const id = reg.body.actionId;
    const original = structuredClone(await f.rewards(id));
    await f.setOffset(id, 1);
    const getNonce = h.chain.getNonce.bind(h.chain);
    h.chain.getNonce = async (addr) => {
      if (addr.toLowerCase() === f.wallet.address.toLowerCase()) throw new Error("synthetic chain unavailable");
      return getNonce(addr);
    };
    for (let i = 0; i < 2; i++) {
      const failed = await h.service.tick();
      assert.equal(failed.expired, 0);
      assert.equal(failed.flaggedUncertainExpiry, 1);
      assert.deepEqual(await f.rewards(id), original);
      assert.equal((await f.action(id)).operatorFlag, "uncertain_expiry_chain_unavailable");
    }

    h.chain.getNonce = getNonce;
    if (moved) h.chain.setNonce(f.wallet.address, 1);
    const recovered = await h.service.tick();
    assert.equal(recovered.expired, 1);
    assert.equal(recovered.flaggedUncertainExpiry, moved ? 1 : 0);
    assertExpiredRewards(await f.rewards(id));
    const expectedFlag = moved ? "uncertain_expiry_nonce_advanced" : null;
    assert.equal((await f.action(id)).operatorFlag, expectedFlag);

    const later = await h.service.tick();
    assert.equal(later.expired, 0);
    assert.equal(later.flaggedUncertainExpiry, 0);
    assert.equal((await f.action(id)).operatorFlag, expectedFlag);
    await f.renew();
    assert.equal((await f.register()).status, 201);
  });
}


async function injectNonceResponses(h, address) {
  const { createThyreosChainClient } = await import("../src/chainClient.mjs");
  const original = h.chain.getNonce.bind(h.chain);
  const control = { enabled: true, body: { confirmed: null, pending: 0 }, reads: 0 };
  const client = createThyreosChainClient({
    fetchImpl: async (url, options) => {
      assert.equal(options.method, "GET");
      const path = new URL(url).pathname;
      if (path === "/v1/height") {
        return Response.json({ networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 200 });
      }
      assert.equal(path.toLowerCase(), ("/v1/nonce/" + address).toLowerCase());
      control.reads += 1;
      return Response.json(control.body);
    },
  });
  h.chain.getNonce = async (addr) => {
    if (control.enabled && addr.toLowerCase() === address.toLowerCase()) return client.getNonce(addr);
    return original(addr);
  };
  return control;
}

test("expiry hardening: malformed nonce through real chain client holds expired reservation until a good read", async () => {
  const malformed = [
    { confirmed: null, pending: 0 },
    { confirmed: "", pending: 0 },
    { confirmed: false, pending: 0 },
    { confirmed: true, pending: 0 },
    { confirmed: [], pending: 0 },
    { confirmed: 0, pending: null },
    { confirmed: 0, pending: false },
  ];
  for (const body of malformed) {
    const f = await expiryFixture();
    const { h } = f;
    const reg = await f.register();
    assert.equal(reg.status, 201);
    const id = reg.body.actionId;
    const original = structuredClone(await f.rewards(id));
    const control = await injectNonceResponses(h, f.wallet.address);
    control.body = body;
    await f.setOffset(id, 1);

    const held = await h.service.tick();
    assert.ok(control.reads > 0);
    assert.deepEqual(
      { expired: held.expired, flagged: held.flaggedUncertainExpiry, flag: (await f.action(id)).operatorFlag, rewards: await f.rewards(id) },
      { expired: 0, flagged: 1, flag: "uncertain_expiry_chain_unavailable", rewards: original },
      "malformed nonce " + JSON.stringify(body),
    );

    control.body = { confirmed: 0, pending: 0 };
    const released = await h.service.tick();
    assert.equal(released.expired, 1);
    assert.equal(released.flaggedUncertainExpiry, 0);
    assertExpiredRewards(await f.rewards(id));
    assert.equal((await f.action(id)).operatorFlag, null);
    await f.noPayout();
  }
});


test("expiry hardening: chain client accepts only non-negative safe integer nonces and digit strings", async () => {
  const { createThyreosChainClient, ChainClientError } = await import("../src/chainClient.mjs");
  let body;
  const client = createThyreosChainClient({
    fetchImpl: async (url) => new URL(url).pathname === "/v1/height"
      ? Response.json({ networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 200 })
      : Response.json(body),
  });
  const address = "bb".repeat(32);
  const invalid = [
    null, "", false, true, [], [5], {}, -1, 1.5, "1e3", " 5", "5 ", "5\n",
    "-1", "+1", "1.5", "0x10", "bad",
    Number.MAX_SAFE_INTEGER + 1, "9007199254740992",
  ];
  const rejected = (err) => err instanceof ChainClientError && err.code === "chain_unavailable";
  for (const field of ["confirmed", "pending"]) {
    for (const value of invalid) {
      body = { confirmed: 0, pending: 0, [field]: value };
      await assert.rejects(client.getNonce(address), rejected, field + " = " + JSON.stringify(value));
    }
    body = { confirmed: 0, pending: 0 };
    delete body[field];
    await assert.rejects(client.getNonce(address), rejected, "missing " + field);
  }
  for (const [confirmed, pending] of [
    [0, 0], [3, 5], ["0", "0"], ["7", "9"], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ["9007199254740991", "0"], [8, 2],
  ]) {
    body = { confirmed, pending };
    assert.deepEqual(await client.getNonce(address), {
      address,
      confirmed: Number(confirmed),
      pending: Number(pending),
      next: Math.max(Number(confirmed), Number(pending)),
    });
  }
});

const BAD_NONCE_REPLIES = [
  { confirmed: null, pending: 0 },
  { confirmed: true, pending: 0 },
  { confirmed: 0, pending: null },
  { confirmed: 0 },
];

test("expiry hardening: malformed nonce makes registration return 503 and creates no reservation", async () => {
  const f = await expiryFixture();
  const { h } = f;
  const control = await injectNonceResponses(h, f.wallet.address);
  for (const body of BAD_NONCE_REPLIES) {
    control.body = body;
    const res = await f.register();
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "chain_unavailable");
    assert.equal(res.body.error.retryable, true);
    const s = await h.service._loadState();
    assert.equal(Object.keys(s.actions).length, 0);
    assert.equal(Object.keys(s.rewards).length, 0);
  }
  control.body = { confirmed: "4", pending: "5" };
  const ok = await f.register();
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await f.action(ok.body.actionId)).registeredSenderNonce, 5);
});

async function approvedExpiryPayoutFixture() {
  const f = await expiryFixture();
  const reg = await f.register();
  assert.equal(reg.status, 201);
  const sub = await f.submit(reg.body.actionId, f.anchor(reg));
  assert.equal(sub.status, 202, JSON.stringify(sub.body));
  return { ...f, id: reg.body.actionId };
}

function countPayoutSignatures(h) {
  const original = h.service.signer;
  const counter = { nonces: [] };
  h.service.signer = Object.freeze({
    ...original,
    signTransfer(args) {
      counter.nonces.push(args.nonce);
      return original.signTransfer(args);
    },
  });
  return counter;
}

test("expiry hardening: malformed nonce prevents payout signing and a later good read pays", async () => {
  const p = await approvedExpiryPayoutFixture();
  const { h, id } = p;
  const counter = countPayoutSignatures(h);
  const control = await injectNonceResponses(h, h.signer.address);
  for (const body of BAD_NONCE_REPLIES) {
    control.body = body;
    await h.service.tick();
    assert.equal(counter.nonces.length, 0);
    assert.equal(h.broadcasts.length, 0);
    const s = await h.service._loadState();
    assert.equal(Object.keys(s.payoutBatches).length, 0);
    const [r] = await p.rewards(id);
    assert.equal(r.status, "approved");
    assert.equal(r.reservedAmount, "2000");
  }
  control.body = { confirmed: 3, pending: 4 };
  await h.service.tick();
  assert.deepEqual(counter.nonces, [4]);
  assert.equal(h.broadcasts.length, 1);
});

test("expiry hardening: malformed nonce leaves stalled payout unreleased", async () => {
  const p = await approvedExpiryPayoutFixture();
  const { h, id } = p;
  await h.service.tick();
  const [paying] = await p.rewards(id);
  assert.equal(paying.status, "paying");
  const batchId = paying.payoutBatchId;
  const counter = countPayoutSignatures(h);
  const control = await injectNonceResponses(h, h.signer.address);
  const before = structuredClone(await h.service._loadState());

  for (const body of BAD_NONCE_REPLIES) {
    control.body = body;
    const s0 = await h.service._loadState();
    await assert.rejects(
      h.service._classifyStalledPayout(s0.payoutBatches[batchId]),
      (err) => err.status === 503 && err.code === "chain_unavailable",
    );
    for (const mode of ["release", "rebroadcast", "consume_nonce"]) {
      const res = await h.callAdmin({
        path: "/v1/admin/batches/" + batchId + "/recover",
        body: {
          mode,
          reason: "Synthetic stalled payout check",
          ...(mode === "release" ? { replacementTx: randomHex(32) } : {}),
        },
      });
      assert.equal(res.status, 503, mode + ": " + JSON.stringify(res.body));
      assert.equal(res.body.error.code, "chain_unavailable");
    }
    const after = await h.service._loadState();
    assert.deepEqual(after.payoutBatches[batchId], before.payoutBatches[batchId]);
    assert.deepEqual(after.rewards[paying.rewardId], before.rewards[paying.rewardId]);
  }
  assert.equal(counter.nonces.length, 0);
  assert.equal(h.broadcasts.length, 1);
});

const EXPIRY_STATUS_FIELDS = [
  "actionId", "app", "builderId", "expiresAt", "reason", "reservationState", "rewardIds", "rewardStatuses",
];

test("expiry hardening: admin status lists held and released flagged expirations only to operators", async (t) => {
  const f = await expiryFixture();
  const { h } = f;

  const normal = await f.register();
  assert.equal(normal.status, 201);
  await f.setOffset(normal.body.actionId, 1);
  await h.service.tick();

  await f.renew();
  const released = await f.register();
  assert.equal(released.status, 201);
  h.chain.setNonce(f.wallet.address, 1);
  await f.setOffset(released.body.actionId, 1);
  await h.service.tick();

  await f.renew();
  const held = await f.register();
  assert.equal(held.status, 201);
  const control = await injectNonceResponses(h, f.wallet.address);
  await f.setOffset(held.body.actionId, 1);
  await h.service.tick();

  const res = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = res.body.flaggedExpiryReservations;
  assert.deepEqual(Object.keys(list).sort(), ["items", "total"]);
  assert.equal(list.total, 2);
  const s = await h.service._loadState();
  const expected = (id, reason, reservationState, status) => ({
    actionId: id,
    app: "agent-bv",
    builderId: s.actions[id].builderId,
    rewardIds: s.actions[id].rewardIds,
    rewardStatuses: [status],
    expiresAt: s.actions[id].expiresAt,
    reason,
    reservationState,
  });
  assert.deepEqual(list.items, [
    expected(held.body.actionId, "uncertain_expiry_chain_unavailable", "held", "reserved"),
    expected(released.body.actionId, "uncertain_expiry_nonce_advanced", "released", "expired"),
  ]);
  for (const item of list.items) assert.deepEqual(Object.keys(item).sort(), EXPIRY_STATUS_FIELDS);
  assert.ok(!list.items.some((item) => item.actionId === normal.body.actionId));
  t.diagnostic("admin expiry status " + JSON.stringify({ flaggedExpiryReservations: list }));

  const handler = createRewardsHttpHandler({
    service: h.service,
    appSecrets: { "agent-bv": "secret-abv" },
    operatorSecrets: { "op-1": "secret-op-1" },
  });
  const unauth = await handler(new Request("https://rewards.test/v1/admin/status"));
  assert.equal(unauth.status, 401);
  assert.equal((await unauth.json()).flaggedExpiryReservations, undefined);

  const app = await h.callApp({ method: "GET", path: "/v1/admin/status", session: f.session });
  assert.ok([401, 403].includes(app.status), JSON.stringify(app.body));
  assert.equal(app.body.flaggedExpiryReservations, undefined);

  const freshSession = await h.startSession(f.wallet);
  const action = await h.callApp({
    method: "GET",
    path: "/v1/actions/" + held.body.actionId,
    session: freshSession,
  });
  assert.equal(action.status, 200, JSON.stringify(action.body));
  // Other app routes must not expose this admin-only list or operator flags.
  assert.ok(!JSON.stringify(action.body).includes("flaggedExpiryReservations"));
  assert.ok(!JSON.stringify(action.body).includes("operatorFlag"));
  const actions = await h.callApp({ method: "GET", path: "/v1/actions", session: f.session });
  assert.ok(!JSON.stringify(actions.body).includes("flaggedExpiryReservations"));
  assert.ok(!JSON.stringify(actions.body).includes("operatorFlag"));

  control.body = { confirmed: 1, pending: 1 };
  await h.service.tick();
  const recovered = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.deepEqual(recovered.body.flaggedExpiryReservations.items.map((x) => [x.actionId, x.reservationState]), [
    [released.body.actionId, "released"],
  ]);
});

test("expiry hardening: admin status returns at most 100 flagged expirations, held first and newest first", async () => {
  const f = await expiryFixture();
  const { h } = f;
  const reg = await f.register();
  assert.equal(reg.status, 201);
  await h.service.enqueue(async () => {
    const s = await h.service._loadState();
    const baseAction = s.actions[reg.body.actionId];
    const baseReward = s.rewards[baseAction.rewardIds[0]];
    delete s.actions[baseAction.actionId];
    delete s.rewards[baseReward.rewardId];
    for (let i = 0; i < 105; i++) {
      const actionId = "act_synth_" + String(i).padStart(3, "0");
      const rewardId = "rwd_synth_" + String(i).padStart(3, "0");
      const held = i < 2;
      s.actions[actionId] = {
        ...structuredClone(baseAction),
        actionId,
        rewardIds: [rewardId],
        expiresAtMs: baseAction.expiresAtMs + i,
        operatorFlag: held ? "uncertain_expiry_chain_unavailable" : "uncertain_expiry_nonce_advanced",
      };
      s.rewards[rewardId] = {
        ...structuredClone(baseReward),
        rewardId,
        actionId,
        status: held ? "reserved" : "expired",
        reservedAmount: held ? baseReward.reservedAmount : "0",
        reservedMaxFee: held ? baseReward.reservedMaxFee : "0",
      };
    }
    await h.service._saveState(s);
  });
  const res = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = res.body.flaggedExpiryReservations;
  assert.equal(list.total, 105);
  assert.equal(list.items.length, 100);
  const id = (i) => "act_synth_" + String(i).padStart(3, "0");
  assert.deepEqual(
    list.items.map((x) => x.actionId),
    [1, 0, ...Array.from({ length: 98 }, (_, i) => 104 - i)].map(id),
  );
  assert.deepEqual(list.items.slice(0, 3).map((x) => x.reservationState), ["held", "held", "released"]);
});

test("expiry hardening: expired submission explains the lost reward and challenge expiry is unchanged", async () => {
  const f = await expiryFixture();
  const { h } = f;
  const reg = await f.register();
  const tx = f.anchor(reg);
  await f.setOffset(reg.body.actionId, 1);
  await f.renew();
  const expected = {
    code: "expired",
    message: "This reservation expired. This reward can no longer be earned from that stamp. Create a new reservation and anchor its new stamp.",
    retryable: false,
  };
  const before = await f.submit(reg.body.actionId, tx);
  assert.equal(before.status, 410);
  assert.deepEqual(before.body.error, expected);
  await h.service.tick();
  const after = await f.submit(reg.body.actionId, tx);
  assert.equal(after.status, 410);
  assert.deepEqual(after.body.error, expected);

  const ch = await h.callApp({
    path: "/v1/challenges",
    body: { purpose: "session", publicKey: f.wallet.publicKeyHex },
  });
  assert.equal(ch.status, 201);
  // Advance the clock after the challenge is loaded and before its expiry check.
  const storedExpiry = (await h.service._loadState()).challenges[ch.body.challengeId].expiresAtMs;
  const load = h.service._loadState.bind(h.service);
  h.service._loadState = async (...args) => {
    const state = await load(...args);
    h.service._loadState = load;
    h.advance(storedExpiry + 1 - h.now());
    return state;
  };
  await assert.rejects(
    h.service.completeChallenge({
      app: "agent-bv",
      challengeId: ch.body.challengeId,
      body: { proofs: [{ publicKey: f.wallet.publicKeyHex, signature: signRewardsMsg(f.wallet, ch.body.message) }] },
    }),
    (err) => {
      assert.equal(err.status, 410);
      assert.equal(err.code, "expired");
      assert.equal(err.message, "Challenge expired.");
      assert.equal(err.retryable, false);
      return true;
    },
  );
  await f.noPayout();
});


async function proofRetryFixture({ sharedReplayStorage = false } = {}) {
  const attestor = generateWallet();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-proof-retry", botWallet: bot, attestor, store });
  const roster = createSnapshotRosterStore({
    version: 1,
    bots: [{ botId: "synth-proof-retry", address: bot.address }],
  });
  const sharedStorage = sharedReplayStorage ? new MemoryStorage() : null;
  const replayStorage = sharedStorage || new MemoryStorage();
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: roster,
    replayStore: createLedgerReplayStore(replayStorage, { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate, storage: sharedStorage });
  await h.openSeason();
  await h.provisionBuilder(bot);
  const session = await h.startSession(bot, { proofWallet: bot });
  const body = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: bot.address,
    projectId: "proj-proof-retry",
    details: {
      botId: "synth-proof-retry",
      projectFingerprint: randomHex(32),
      projectDescription: "Synthetic proof retry",
      revisionHash: randomHex(32),
      changeDescription: "init",
      sample: false,
      sourceChainId: 84532,
    },
  };
  const commitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionRegister,
    pathParams: {},
    body,
  });
  const proof = makeBotGateProof(bot, BOT_GATE_ACTIONS.actionRegister, h.now(), commitment);
  const replayKey = "rewards:bot-replay:" + bot.address + ":" + proof.botProof.nonce;
  return {
    h, bot, body, proof, replayStorage, replayKey, session,
    register() {
      return h.callApp({
        path: "/v1/actions",
        session,
        bindBotGate: false,
        body: { ...body, botGate: proof },
      });
    },
    async replayCount() {
      const page = await replayStorage.listPage("rewards:bot-replay:", { limit: 1000 });
      return Object.keys(page || {}).length;
    },
  };
}

test("proof retry: failed chain reads do not use up the bot proof", async () => {
  for (const kind of ["height", "nonce", "pool"]) {
    const f = await proofRetryFixture();
    const { h } = f;
    const beforeReplay = await f.replayCount();
    const original = {
      getHeight: h.chain.getHeight.bind(h.chain),
      getNonce: h.chain.getNonce.bind(h.chain),
      getBalance: h.chain.getBalance.bind(h.chain),
    };
    if (kind === "height") h.chain.getHeight = async () => { throw new Error("synthetic height unavailable"); };
    if (kind === "nonce") h.chain.getNonce = async () => { throw new Error("synthetic nonce unavailable"); };
    if (kind === "pool") h.chain.getBalance = async () => { throw new Error("synthetic pool unavailable"); };

    const failed = await f.register();
    assert.equal(failed.status, 503, kind + ": " + JSON.stringify(failed.body));
    assert.equal(failed.body.error.code, "chain_unavailable", kind);
    assert.equal(failed.body.error.retryable, true, kind);
    assert.equal(Object.keys((await h.service._loadState()).actions).length, 0, kind);
    assert.equal(await f.replayCount(), beforeReplay, kind + " used up the proof");

    Object.assign(h.chain, original);
    const retry = await f.register();
    assert.equal(retry.status, 201, kind + " retry: " + JSON.stringify(retry.body));
    assert.equal(Object.keys((await h.service._loadState()).actions).length, 1, kind);
    assert.ok(await f.replayStorage.get(f.replayKey), kind + " success did not record the proof");
  }
});


test("proof retry: concurrent registrations with one proof create exactly one reservation", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  let entered = 0;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const original = h.chain.getHeight.bind(h.chain);
  h.chain.getHeight = async () => {
    entered += 1;
    if (entered === 1) await held;
    return original();
  };
  const first = f.register();
  const second = f.register();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(entered, 1, "second request stayed queued while the first held the chain read");
  release();
  const [a, b] = await Promise.all([first, second]);
  h.chain.getHeight = original;
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 403], JSON.stringify([a.body, b.body]));
  const loser = a.status === 403 ? a : b;
  assert.equal(loser.body.error.details.gateCode, "proof_replayed");
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 1);
  assert.equal(entered, 1, "loser was refused before its chain read");
});

test("proof retry: replay after success is refused and bad proofs fail before chain reads", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  const ok = await f.register();
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const replay = await f.register();
  assert.equal(replay.status, 403, JSON.stringify(replay.body));
  assert.equal(replay.body.error.details.gateCode, "proof_replayed");

  const g = await proofRetryFixture();
  let reads = 0;
  const origHeight = g.h.chain.getHeight.bind(g.h.chain);
  const origNonce = g.h.chain.getNonce.bind(g.h.chain);
  g.h.chain.getHeight = async () => { reads += 1; return origHeight(); };
  g.h.chain.getNonce = async (addr) => { reads += 1; return origNonce(addr); };
  const bad = structuredClone(g.proof);
  bad.botProof.signatureHex = "00".repeat(16);
  const refused = await g.h.callApp({
    path: "/v1/actions",
    session: (await g.h.startSession(g.bot, { proofWallet: g.bot })),
    bindBotGate: false,
    body: { ...g.body, botGate: bad },
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(reads, 0, "bad proof reached a chain read");

  const used = await proofRetryFixture();
  const first = await used.register();
  assert.equal(first.status, 201);
  let usedReads = 0;
  const uh = used.h.chain.getHeight.bind(used.h.chain);
  used.h.chain.getHeight = async () => { usedReads += 1; return uh(); };
  const again = await used.register();
  assert.equal(again.status, 403);
  assert.equal(again.body.error.details.gateCode, "proof_replayed");
  assert.equal(usedReads, 0, "already-used proof reached a chain read");
});

test("proof retry: stub nonce null stays held", async () => {
  const f = await expiryFixture();
  const { h } = f;
  const reg = await f.register();
  assert.equal(reg.status, 201);
  const id = reg.body.actionId;
  const originalRewards = structuredClone(await f.rewards(id));
  h.chain.getNonce = async () => null;
  await f.setOffset(id, 1);
  const tick = await h.service.tick();
  assert.equal(tick.expired, 0);
  assert.equal(tick.flaggedUncertainExpiry, 1);
  assert.deepEqual(await f.rewards(id), originalRewards);
  assert.equal((await f.action(id)).operatorFlag, "uncertain_expiry_chain_unavailable");
});

function hangingKv() {
  let resolveLate;
  const pending = new Promise((resolve) => { resolveLate = resolve; });
  return {
    reads: 0,
    get() {
      this.reads += 1;
      return pending;
    },
    resolveLate(value) { resolveLate(value); },
  };
}

test("proof retry: roster and attestor KV timeouts refuse and ignore late replies", async () => {
  const { createKvRosterStore, BOT_GATE_KV_READ_TIMEOUT_MS } = await import("../src/botGateAdapter.mjs");
  assert.equal(BOT_GATE_KV_READ_TIMEOUT_MS, 3000);

  const rosterKv = hangingKv();
  const roster = createKvRosterStore(rosterKv);
  const started = Date.now();
  await assert.rejects(roster.loadAddresses(), (err) => err.code === "bot_gate_unconfigured");
  assert.ok(Date.now() - started >= 2500);
  rosterKv.resolveLate(JSON.stringify({ version: 1, bots: [] }));
  await new Promise((r) => setTimeout(r, 20));

  const attestor = generateWallet();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-kv-timeout", botWallet: bot, attestor, store });
  const attKv = hangingKv();
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-kv-timeout", address: bot.address }] }),
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkKv: attKv,
    attestorVkSha256: "ab".repeat(32),
  });
  const proof = makeBotGateProof(bot, BOT_GATE_ACTIONS.actionRegister, NOW_MS, "11".repeat(32));
  const res = await gate.checkRequest({
    candidateAddresses: [bot.address],
    botGate: proof,
    expectedAction: BOT_GATE_ACTIONS.actionRegister,
    expectedCommitment: "11".repeat(32),
    nowMs: NOW_MS,
  });
  assert.equal(res.ok, false);
  assert.equal(res.unconfigured, true);
  assert.equal(res.code, "bot_gate_unconfigured");
  attKv.resolveLate("late");
  await new Promise((r) => setTimeout(r, 20));

  const status = await gate.checkStatus({ candidateAddresses: [bot.address], nowMs: NOW_MS });
  assert.equal(status.ok, false);
  assert.equal(status.code, "bot_gate_unconfigured");
});

test("proof retry: flagged expiry paging reaches every entry", async () => {
  const f = await expiryFixture();
  const { h } = f;
  const reg = await f.register();
  await h.service.enqueue(async () => {
    const s = await h.service._loadState();
    const baseAction = s.actions[reg.body.actionId];
    const baseReward = s.rewards[baseAction.rewardIds[0]];
    delete s.actions[baseAction.actionId];
    delete s.rewards[baseReward.rewardId];
    for (let i = 0; i < 105; i++) {
      const actionId = "act_page_" + String(i).padStart(3, "0");
      const rewardId = "rwd_page_" + String(i).padStart(3, "0");
      const held = i < 2;
      s.actions[actionId] = {
        ...structuredClone(baseAction),
        actionId,
        rewardIds: [rewardId],
        expiresAtMs: baseAction.expiresAtMs + i,
        operatorFlag: held ? "uncertain_expiry_chain_unavailable" : "uncertain_expiry_nonce_advanced",
      };
      s.rewards[rewardId] = {
        ...structuredClone(baseReward),
        rewardId,
        actionId,
        status: held ? "reserved" : "expired",
        reservedAmount: held ? baseReward.reservedAmount : "0",
        reservedMaxFee: held ? baseReward.reservedMaxFee : "0",
      };
    }
    await h.service._saveState(s);
  });

  const first = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body.flaggedExpiryReservations).sort(), ["items", "total"]);
  assert.equal(first.body.flaggedExpiryReservations.total, 105);
  assert.equal(first.body.flaggedExpiryReservations.items.length, 100);

  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const q = "/v1/admin/status?limit=40" + (cursor ? "&cursor=" + cursor : "");
    const page = await h.callAdmin({ method: "GET", path: q });
    assert.equal(page.status, 200, JSON.stringify(page.body));
    const list = page.body.flaggedExpiryReservations;
    assert.deepEqual(Object.keys(list).sort(), ["items", "nextCursor", "total"]);
    for (const item of list.items) {
      assert.deepEqual(Object.keys(item).sort(), [
        "actionId", "app", "builderId", "expiresAt", "reason", "reservationState", "rewardIds", "rewardStatuses",
      ]);
      seen.push(item.actionId);
    }
    cursor = list.nextCursor;
    pages += 1;
    assert.ok(pages < 10);
  } while (cursor);
  assert.equal(seen.length, 105);
  assert.equal(new Set(seen).size, 105);

  for (const bad of ["limit=0", "limit=101", "limit=1.5", "cursor=-1", "cursor=abc", "extra=1"]) {
    const res = await h.callAdmin({ method: "GET", path: "/v1/admin/status?" + bad });
    assert.equal(res.status, 400, bad + " " + JSON.stringify(res.body));
  }
  const unauth = await createRewardsHttpHandler({
    service: h.service,
    appSecrets: { "agent-bv": "secret-abv" },
    operatorSecrets: { "op-1": "secret-op-1" },
  })(new Request("https://rewards.test/v1/admin/status?limit=10"));
  assert.equal(unauth.status, 401);
  const app = await h.callApp({ method: "GET", path: "/v1/admin/status?limit=10" });
  assert.ok([401, 403].includes(app.status), JSON.stringify(app.body));
});


async function stampTimeoutFixture(t, { mode = "enforce" } = {}) {
  const { createKvStampStore, KV_LAYOUT_KEY } = await import("../../../bot_registration/src/stampStore.mjs");
  const attestor = generateWallet();
  const bot = generateWallet();
  const snapshot = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-stamp-timeout", botWallet: bot, attestor, store: snapshot });
  const loaded = await snapshot.loadStampByBotAddress(bot.address);
  const data = new Map();
  const pending = [];
  const control = { hang: false, op: "all", afterList: false };
  const calls = { get: 0, list: 0 };
  function read(op, fn) {
    calls[op] += 1;
    if (control.hang && (control.op === "all" || control.op === op)) {
      return new Promise((resolve, reject) => pending.push({ resolve, reject, fn }));
    }
    return fn();
  }
  const kv = {
    async get(key) { return read("get", () => data.has(key) ? data.get(key) : null); },
    async list() { return read("list", () => ({ keys: [...data.keys()].map((name) => ({ name })), list_complete: true })); },
    async put(key, value) { data.set(key, value); },
  };
  const kvStore = createKvStampStore(kv, { allowInitialize: true });
  await kvStore.putRecord(loaded.record);
  const store = { ...kvStore };
  for (const name of Object.keys(store)) {
    if (typeof kvStore[name] === "function") store[name] = (...args) => kvStore[name](...args);
  }
  store.listRecords = async () => {
    const result = await kvStore.listRecords();
    if (control.afterList) {
      control.hang = true;
      control.op = "all";
    }
    return result;
  };

  let clock = NOW_MS;
  const replayStorage = new MemoryStorage();
  const gate = createRewardsBotGate({
    mode,
    stampStore: store,
    rosterStore: createSnapshotRosterStore({
      version: 1,
      bots: [{ botId: "synth-stamp-timeout", address: bot.address }],
    }),
    replayStore: createLedgerReplayStore(replayStorage, { now: () => clock }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate });
  await h.openSeason();
  await h.provisionBuilder(bot);
  const session = await h.startSession(bot, { proofWallet: bot });

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  let hiddenLayout = null;
  function recover(kind = "none") {
    control.hang = false;
    control.afterList = false;
    control.op = "all";
    if (hiddenLayout !== null) {
      data.set(KV_LAYOUT_KEY, hiddenLayout);
      hiddenLayout = null;
    }
    for (const p of pending.splice(0)) {
      if (kind === "reject") p.reject(new Error("synthetic late stamp read failure"));
      else p.resolve(p.fn());
    }
  }
  t.after(() => {
    recover("resolve");
    process.off("unhandledRejection", onUnhandled);
  });

  function hang(where = "get") {
    if (where === "list") {
      hiddenLayout = data.get(KV_LAYOUT_KEY);
      data.delete(KV_LAYOUT_KEY);
      control.hang = true;
      control.op = "list";
    } else if (where === "after-list") {
      control.afterList = true;
    } else {
      control.hang = true;
      control.op = "get";
    }
  }

  async function bounded(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            recover("resolve");
            reject(new Error("operation did not finish within the bounded test time"));
          }, 6000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const body = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: bot.address,
    projectId: "proj-stamp-timeout",
    details: {
      botId: "synth-stamp-timeout",
      projectFingerprint: randomHex(32),
      projectDescription: "Synthetic stamp timeout",
      revisionHash: randomHex(32),
      changeDescription: "init",
      sample: false,
      sourceChainId: 84532,
    },
  };
  const commitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionRegister,
    pathParams: {},
    body,
  });
  const proof = makeBotGateProof(bot, BOT_GATE_ACTIONS.actionRegister, h.now(), commitment);
  const counter = countPayoutSignatures(h);

  return {
    h, bot, session, control, calls, pending, hang, recover, bounded, unhandled, counter, data, store,
    register() {
      return h.callApp({
        path: "/v1/actions",
        session,
        bindBotGate: false,
        body: { ...body, botGate: proof },
      });
    },
    async submit(reg) {
      const tx = randomHex(32);
      h.chain.putTx(tx, {
        included: true,
        failed: false,
        sender: bot.address,
        nonce: 0,
        amount: "0",
        commitment: reg.body.commitment,
        finality: "NODE-CLAIMED FINAL",
        confirmations: 100,
        blockHeight: 201,
      });
      const sub = await h.callApp({
        path: "/v1/actions/" + reg.body.actionId + "/submission",
        session,
        body: {
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
          tx,
          botGate: makeBotGateProof(bot, BOT_GATE_ACTIONS.actionSubmit, h.now()),
        },
      });
      assert.equal(sub.status, 202, JSON.stringify(sub.body));
      return sub;
    },
    async replayCount() {
      return Object.keys(await replayStorage.listPage("rewards:bot-replay:", { limit: 1000 })).length;
    },
    advance(ms) {
      h.advance(ms);
      clock = h.now();
    },
    async flushLate() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
    },
  };
}

for (const where of ["get", "list", "after-list"]) {
  test("stamp timeout enforce: " + where + " refuses without registering or using the proof", async (t) => {
    const f = await stampTimeoutFixture(t);
    const before = await f.replayCount();
    f.hang(where);
    const failed = await f.bounded(f.register());
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.equal(failed.body.error.code, "bot_gate_unconfigured");
    assert.match(failed.body.error.message, /timed out/i);
    assert.ok(f.pending.length > 0);
    let s = await f.h.service._loadState();
    assert.equal(Object.keys(s.actions).length, 0);
    assert.equal(Object.keys(s.rewards).length, 0);
    assert.equal(await f.replayCount(), before);

    f.recover(where === "list" ? "reject" : "resolve");
    await f.flushLate();
    s = await f.h.service._loadState();
    assert.equal(Object.keys(s.actions).length, 0);
    assert.equal(await f.replayCount(), before);

    const retry = await f.bounded(f.register());
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.equal(await f.replayCount(), before + 1);
  });
}

test("stamp timeout observe: request proceeds and records an observed failure", async (t) => {
  const f = await stampTimeoutFixture(t, { mode: "observe" });
  const before = await f.replayCount();
  f.hang("get");
  const res = await f.bounded(f.register());
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const s = await f.h.service._loadState();
  const observed = s.auditLog.filter((e) => e.action === "bot_gate_observe_failed");
  assert.equal(observed.length, 1, JSON.stringify(s.auditLog));
  assert.equal(observed[0].details.code, "bot_gate_unconfigured");
  assert.match(observed[0].details.reason, /timed out/i);
  f.recover("reject");
  await f.flushLate();
  assert.equal(Object.keys((await f.h.service._loadState()).actions).length, 1);
  assert.equal(await f.replayCount(), before);
});

test("stamp timeout payout: signing check leaves reward approved until recovery", async (t) => {
  const f = await stampTimeoutFixture(t);
  const reg = await f.register();
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  await f.submit(reg);
  f.hang("get");
  const tick = await f.bounded(f.h.service.tick());
  assert.equal(tick.botGateUnavailable, true);
  assert.equal(f.counter.nonces.length, 0);
  assert.equal(f.h.broadcasts.length, 0);
  let s = await f.h.service._loadState();
  let reward = s.rewards[s.actions[reg.body.actionId].rewardIds[0]];
  assert.equal(reward.status, "approved");
  assert.equal(reward.reservedAmount, "2000");
  assert.equal(Object.keys(s.payoutBatches).length, 0);

  f.recover("reject");
  await f.flushLate();
  assert.equal(f.h.broadcasts.length, 0);
  await f.bounded(f.h.service.tick());
  s = await f.h.service._loadState();
  reward = s.rewards[reward.rewardId];
  assert.equal(reward.status, "paying");
  assert.equal(f.counter.nonces.length, 1);
  assert.equal(f.h.broadcasts.length, 1);
});

for (const mode of ["retry", "rebroadcast"]) {
  test("stamp timeout payout: " + mode + " sends nothing until recovery", async (t) => {
    const f = await stampTimeoutFixture(t);
    const reg = await f.register();
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    await f.submit(reg);
    const original = f.h.service.broadcaster.submitTransfer;
    f.h.service.broadcaster.submitTransfer = async () => {
      throw Object.assign(new Error("429"), { code: "rate_limited", retryLater: true, retryAfterMs: 60000 });
    };
    await f.h.service.tick();
    f.h.service.broadcaster.submitTransfer = original;
    f.advance(70_000);

    let s = await f.h.service._loadState();
    const batch = Object.values(s.payoutBatches)[0];
    assert.ok(batch, "payout batch exists");
    const rewardId = s.actions[reg.body.actionId].rewardIds[0];
    assert.equal(s.rewards[rewardId].status, "paying");
    assert.equal(f.counter.nonces.length, 1);

    const recover = () => f.h.callAdmin({
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "rebroadcast", reason: "Synthetic stamp timeout check" },
    });
    f.hang("list");
    if (mode === "retry") {
      const tick = await f.bounded(f.h.service.tick());
      assert.equal(tick.botGateUnavailable, true);
    } else {
      const res = await f.bounded(recover());
      assert.equal(res.status, 503, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "bot_gate_unconfigured");
    }
    f.recover("resolve");
    await f.flushLate();
    s = await f.h.service._loadState();
    assert.equal(f.h.broadcasts.length, 0);
    assert.equal(f.counter.nonces.length, 1);
    assert.equal(s.rewards[rewardId].status, "paying");
    assert.equal(s.payoutBatches[batch.batchId].status, "paying");
    assert.equal(s.payoutBatches[batch.batchId].submitRetryLater, true);
    assert.notEqual(s.payoutBatches[batch.batchId].submitRefused, true);
    assert.equal(s.payoutBatches[batch.batchId].tx, batch.tx);

    if (mode === "retry") {
      await f.bounded(f.h.service.tick());
    } else {
      const res = await f.bounded(recover());
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    assert.equal(f.h.broadcasts.length, 1);
    assert.equal(f.h.broadcasts[0].tx, batch.tx);
    assert.equal(f.counter.nonces.length, 1);
  });
}


test("stamp timeout: several matched keys share one deadline", async (t) => {
  const attestor = generateWallet();
  const bots = [generateWallet(), generateWallet(), generateWallet()];
  const store = createSnapshotStampStore({ version: 1, records: {} });
  for (let i = 0; i < bots.length; i += 1) {
    await issueSyntheticStamp({ profileId: "synth-shared-" + i, botWallet: bots[i], attestor, store });
  }
  let slow = false;
  let calls = 0;
  const timers = new Set();
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });
  const delayed = { ...store };
  for (const name of ["listRecords", "loadStamp", "loadStampByBotId", "loadStampByBotAddress", "loadDenylist", "snapshot"]) {
    delayed[name] = async (...args) => {
      if (slow) {
        calls += 1;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            timers.delete(timer);
            resolve();
          }, 700);
          timers.add(timer);
        });
      }
      return store[name](...args);
    };
  }
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: delayed,
    rosterStore: createSnapshotRosterStore({
      version: 1,
      bots: bots.map((b, i) => ({ botId: "synth-shared-" + i, address: b.address })),
    }),
    replayStore: createLedgerReplayStore(new MemoryStorage(), { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const args = { candidateAddresses: bots.map((b) => b.address), nowMs: NOW_MS };
  const normal = await gate.checkStatus(args);
  assert.equal(normal.ok, true, JSON.stringify(normal));
  assert.equal(normal.matchedKeys.length, 3);

  slow = true;
  const started = performance.now();
  const result = await gate.checkStatus(args);
  const elapsed = performance.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.unconfigured, true);
  assert.equal(result.code, "bot_gate_unconfigured");
  assert.match(result.reason, /timed out/i);
  assert.ok(elapsed >= 2900 && elapsed < 5000, "elapsed " + elapsed);
  assert.ok(calls >= 4 && calls <= 5, "calls " + calls);
  const callsAtTimeout = calls;
  slow = false;
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(calls, callsAtTimeout, "late reply must not start another stamp read");

  const recovered = await gate.checkStatus(args);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
});


function countRegistrationChainReads(h) {
  const counts = { reads: 0 };
  for (const name of ["getBalance", "getHeight", "getNonce"]) {
    const original = h.chain[name].bind(h.chain);
    h.chain[name] = async (...args) => {
      counts.reads += 1;
      return original(...args);
    };
  }
  return counts;
}

function failRegistrationChainReads(h) {
  h.chain.getHeight = async () => { throw new Error("synthetic height unavailable"); };
}

async function registrationAttemptKeys(storage) {
  const listed = await storage.list("rewards:reg-attempt:");
  return Object.keys(listed || {});
}

test("retry limit: repeated failed chain reads stop reaching the chain", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  const counts = countRegistrationChainReads(h);
  failRegistrationChainReads(h);
  const statuses = [];
  for (let i = 0; i < 7; i += 1) {
    const res = await f.register();
    statuses.push(res.status);
  }
  assert.deepEqual(statuses.slice(0, 5), [503, 503, 503, 503, 503], JSON.stringify(statuses));
  assert.equal(statuses[5], 429, JSON.stringify(statuses));
  assert.equal(statuses[6], 429, JSON.stringify(statuses));
  const readsAfterLimit = counts.reads;
  const refused = await f.register();
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "rate_limited");
  assert.equal(refused.body.error.retryable, true);
  assert.ok(refused.body.error.details.retryAfterSeconds >= 1);
  assert.equal(counts.reads, readsAfterLimit, "refused attempt reached the chain");
  assert.equal(await f.replayCount(), 2);
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 0);
});

test("retry limit: window expiry allows registration again and refused attempts do not extend the wait", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  failRegistrationChainReads(h);
  for (let i = 0; i < 5; i += 1) {
    const res = await f.register();
    assert.equal(res.status, 503, JSON.stringify(res.body));
  }
  const first = await f.register();
  assert.equal(first.status, 429, JSON.stringify(first.body));
  const wait = first.body.error.details.retryAfterSeconds;
  h.advance(60_000);
  const second = await f.register();
  assert.equal(second.status, 429, JSON.stringify(second.body));
  assert.ok(second.body.error.details.retryAfterSeconds < wait, "refused attempt extended the wait");
  h.advance(10 * 60_000);
  const original = h.chain.getHeight;
  // restore by replacing with a working read from a fresh chain method if the fixture stored it
  const retry = await f.register();
  assert.notEqual(retry.status, 429, JSON.stringify(retry.body));
});

test("retry limit: count survives a service restart on the same storage", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  failRegistrationChainReads(h);
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await f.register()).status, 503);
  }
  const restarted = new RewardsService({
    storage: h.storage,
    chainClient: h.chain,
    signer: h.signer,
    broadcaster: h.broadcaster,
    botGate: h.service.botGate,
    poolAddresses: {
      reserveAddress: h.reserveWallet.address,
      payoutWalletAddress: h.signer.address,
    },
    now: () => h.now(),
  });
  const counts = countRegistrationChainReads(h);
  await assert.rejects(
    restarted.registerAction({ app: "agent-bv", sessionToken: f.session, body: { ...f.body, botGate: f.proof } }),
    (err) => err.status === 429 && err.code === "rate_limited" && err.retryable === true,
  );
  assert.equal(counts.reads, 0);
});

test("retry limit: another builder is not affected", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  failRegistrationChainReads(h);
  for (let i = 0; i < 5; i += 1) assert.equal((await f.register()).status, 503);
  assert.equal((await f.register()).status, 429);

  const other = generateWallet();
  await h.provisionBuilder(other);
  const session = await h.startSession(other);
  h.chain.getHeight = async () => { throw new Error("synthetic height unavailable"); };
  const body = {
    ...f.body,
    sender: other.address,
    projectId: "proj-other-builder",
    details: { ...f.body.details, projectFingerprint: randomHex(32), revisionHash: randomHex(32) },
  };
  const res = await h.callApp({ path: "/v1/actions", session, body });
  assert.equal(res.status, 503, JSON.stringify(res.body));
  assert.equal(res.body.error.code, "chain_unavailable");
});

test("retry limit: successful registrations are not blocked and reset the failure count", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  const first = await f.register();
  assert.equal(first.status, 201, JSON.stringify(first.body));

  for (let i = 0; i < 6; i += 1) {
    const other = generateWallet();
    await h.provisionBuilder(other);
    const session = await h.startSession(other);
    const res = await h.callApp({
      path: "/v1/actions",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: other.address,
        projectId: "proj-normal-" + i,
        details: {
          botId: "bot-desc",
          projectFingerprint: randomHex(32),
          projectDescription: "Synthetic normal registration",
          revisionHash: randomHex(32),
          changeDescription: "init",
          sample: false,
          sourceChainId: 84532,
        },
      },
    });
    assert.equal(res.status, 201, "builder " + i + " " + JSON.stringify(res.body));
  }

  const g = await proofRetryFixture();
  failRegistrationChainReads(g.h);
  for (let i = 0; i < 4; i += 1) assert.equal((await g.register()).status, 503);
  const height = g.h.chain.getHeight;
  // restore chain by clearing the failing override through the prototype method if present
  g.h.chain.getHeight = async () => ({ height: 200, networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID });
  const recovered = await g.register();
  assert.equal(recovered.status, 201, JSON.stringify(recovered.body));
  const remaining = await registrationAttemptKeys(g.h.storage);
  assert.deepEqual(remaining, [], JSON.stringify(remaining));
  void height;
});

test("atomic proof save: failed final commit leaves no proof record and no reservation", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const original = h.storage.commit.bind(h.storage);
  let failNext = true;
  h.storage.commit = async (change) => {
    const keys = Object.keys(change?.puts || {});
    const ledgerWrite = keys.some((key) => key.startsWith("rewards:v2:actions:"));
    if (failNext && ledgerWrite) {
      failNext = false;
      throw new Error("synthetic final commit failure");
    }
    return original(change);
  };
  const beforeReplay = await f.replayCount();
  const failed = await f.register();
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 0);
  assert.equal(await f.replayCount(), beforeReplay, "proof was recorded even though the reservation was not saved");
  h.storage.commit = original;
  const retry = await f.register();
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(Boolean(await f.replayStorage.get(f.replayKey)), true);
});

test("retry limit: same bot through a new session is still limited", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  failRegistrationChainReads(h);
  for (let i = 0; i < 5; i += 1) assert.equal((await f.register()).status, 503);
  const session = await h.startSession(f.bot, { proofWallet: f.bot });
  const counts = countRegistrationChainReads(h);
  const refused = await h.callApp({
    path: "/v1/actions",
    session,
    bindBotGate: false,
    body: { ...f.body, botGate: f.proof },
  });
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(counts.reads, 0);
});

test("retry limit: concurrent failed attempts cannot pass the limit", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  failRegistrationChainReads(h);
  const results = await Promise.all(Array.from({ length: 8 }, () => f.register()));
  const statuses = results.map((r) => r.status).sort();
  assert.equal(statuses.filter((s) => s === 503).length, 5, JSON.stringify(statuses));
  assert.equal(statuses.filter((s) => s === 429).length, 3, JSON.stringify(statuses));
});

test("retry limit: gate off still limits the builder", async () => {
  const h = createGateHarness({ botGate: createRewardsBotGate({ mode: "off" }) });
  await h.openSeason();
  const builder = generateWallet();
  await h.provisionBuilder(builder);
  const session = await h.startSession(builder);
  h.chain.getHeight = async () => { throw new Error("synthetic height unavailable"); };
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await h.callApp({
      path: "/v1/actions",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: builder.address,
        projectId: "proj-off-" + i,
        details: {
          botId: "bot-desc",
          projectFingerprint: randomHex(32),
          projectDescription: "Synthetic off mode limit",
          revisionHash: randomHex(32),
          changeDescription: "init",
          sample: false,
          sourceChainId: 84532,
        },
      },
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [503, 503, 503, 503, 503, 429], JSON.stringify(statuses));
});

test("retry limit: failed counter write refuses before chain reads", async () => {
  const f = await proofRetryFixture();
  const { h } = f;
  const counts = countRegistrationChainReads(h);
  const original = h.storage.commit.bind(h.storage);
  h.storage.commit = async (change) => {
    const keys = Object.keys(change?.puts || {});
    if (keys.some((key) => key.startsWith("rewards:reg-attempt:"))) {
      throw new Error("synthetic counter write failure");
    }
    return original(change);
  };
  const failed = await f.register();
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(failed.body.error.code, "storage_unavailable");
  assert.equal(counts.reads, 0);
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 0);
});

test("atomic proof save: replay after success is still refused", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const ok = await f.register();
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const replay = await f.register();
  assert.equal(replay.status, 403, JSON.stringify(replay.body));
  assert.equal(replay.body.error.details.gateCode, "proof_replayed");
});

test("atomic proof save: storage commit failure leaves nothing partly written", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const before = await h.storage.list("");
  const original = h.storage.commit.bind(h.storage);
  h.storage.commit = async (change) => {
    const keys = Object.keys(change?.puts || {});
    if (keys.some((key) => key.startsWith("rewards:v2:")) && keys.some((key) => key.startsWith("rewards:bot-replay:"))) {
      throw new Error("synthetic commit failure before write");
    }
    return original(change);
  };
  const failed = await f.register();
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  const after = await h.storage.list("");
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 0);
  assert.equal(Boolean(await h.storage.get(f.replayKey)), false);
  for (const key of Object.keys(before)) {
    if (key.startsWith("rewards:reg-attempt:")) continue;
    assert.deepEqual(after[key], before[key], key);
  }
  h.storage.commit = original;
  const retry = await f.register();
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
});


test("retry limit: each tick pruning runs independently when the other fails", async () => {
  for (const failing of ["rewards:bot-replay:", "rewards:reg-attempt:"]) {
    const h = createGateHarness({ botGate: createRewardsBotGate({ mode: "off" }) });
    await h.openSeason();
    const oldSec = Math.floor(h.now() / 1000) - 4000;
    await h.storage.put("rewards:bot-replay:expired", { usedAtSec: oldSec, expiresAtSec: oldSec + 600 });
    await h.storage.put("rewards:reg-attempt:builder:expired", { attempts: [h.now() - 11 * 60_000] });

    const logs = [];
    const originalError = console.error;
    const originalList = h.storage.listPage.bind(h.storage);
    console.error = (...args) => logs.push(args);
    h.storage.listPage = async (prefix, options) => {
      if (prefix === failing) throw new Error("synthetic private pruning failure");
      return originalList(prefix, options);
    };
    let tick;
    try {
      tick = await h.service.tick();
    } finally {
      console.error = originalError;
      h.storage.listPage = originalList;
    }
    assert.equal(tick.botGateUnavailable, false);
    const replay = await h.storage.get("rewards:bot-replay:expired");
    const attempt = await h.storage.get("rewards:reg-attempt:builder:expired");
    if (failing === "rewards:bot-replay:") {
      assert.ok(replay);
      assert.equal(attempt, undefined);
      assert.deepEqual(logs, [["thyreos_rewards_bot_replay_prune_failed: expired replay records could not be pruned; retrying on a later tick."]]);
    } else {
      assert.equal(replay, undefined);
      assert.ok(attempt);
      assert.deepEqual(logs, [["thyreos_rewards_registration_attempt_prune_failed: expired registration attempt records could not be pruned; retrying on a later tick."]]);
    }
    await h.service.tick();
    assert.equal(await h.storage.get("rewards:bot-replay:expired"), undefined);
    assert.equal(await h.storage.get("rewards:reg-attempt:builder:expired"), undefined);
  }
});

test("retry limit: same verified bot under a different builder is still limited", async () => {
  const attestor = generateWallet();
  const bot = generateWallet();
  const firstBuilder = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-two-builders", botWallet: bot, attestor, store });
  const storage = new MemoryStorage();
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-two-builders", address: bot.address }] }),
    replayStore: createLedgerReplayStore(storage, { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate, storage });
  await h.openSeason();
  await h.provisionBuilder(firstBuilder);
  const firstSession = await h.startSession(firstBuilder);
  const agentId = await h.registerAgent(firstBuilder, bot, firstSession, { proofWallet: bot });
  await h.provisionBuilder(bot);
  const secondSession = await h.startSession(bot, { proofWallet: bot });

  const state = await h.service._loadState();
  const firstId = state.walletToBuilder[firstBuilder.address];
  const secondId = state.walletToBuilder[bot.address];
  assert.notEqual(firstId, secondId);

  function register(second) {
    const body = {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: second ? bot.address : firstBuilder.address,
      projectId: "proj-two-builders",
      ...(second ? {} : { agentId }),
      details: {
        botId: "synth-two-builders",
        projectFingerprint: randomHex(32),
        projectDescription: "Synthetic shared bot limit",
        revisionHash: randomHex(32),
        changeDescription: "init",
        sample: false,
        sourceChainId: 84532,
      },
    };
    const commitment = computeBotGateCommitment({
      app: "agent-bv",
      action: BOT_GATE_ACTIONS.actionRegister,
      pathParams: {},
      body,
    });
    return h.callApp({
      path: "/v1/actions",
      session: second ? secondSession : firstSession,
      bindBotGate: false,
      body: { ...body, botGate: makeBotGateProof(bot, BOT_GATE_ACTIONS.actionRegister, h.now(), commitment) },
    });
  }

  failRegistrationChainReads(h);
  for (let i = 0; i < 5; i += 1) {
    const res = await register(false);
    assert.equal(res.status, 503, JSON.stringify(res.body));
  }
  assert.equal((await h.storage.get("rewards:reg-attempt:bot:" + bot.address)).attempts.length, 5);
  assert.equal(await h.storage.get("rewards:reg-attempt:builder:" + encodeURIComponent(secondId)), undefined);

  const counts = countRegistrationChainReads(h);
  const beforeReplay = Object.keys(await h.storage.list("rewards:bot-replay:")).length;
  const refused = await register(true);
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "rate_limited");
  assert.equal(counts.reads, 0);
  assert.equal(await h.storage.get("rewards:reg-attempt:builder:" + encodeURIComponent(secondId)), undefined);
  assert.equal(Object.keys(await h.storage.list("rewards:bot-replay:")).length, beforeReplay);
});

function idempotencyKeys(state) {
  return Object.keys(state.idempotency || {});
}

function failCommitsWritingIdempotency(storage) {
  const original = storage.commit.bind(storage);
  storage.commit = async (change) => {
    const keys = Object.keys(change?.puts || {});
    if (keys.some((key) => key.startsWith("rewards:v2:idempotency:"))) {
      throw new Error("synthetic idempotency save failure");
    }
    return original(change);
  };
  return () => {
    storage.commit = original;
  };
}

test("atomic reply: failed reply save leaves no reservation, no reply, and a usable proof", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const key = "idem-atomic-register";
  const restore = failCommitsWritingIdempotency(h.storage);
  const beforeReplay = await f.replayCount();
  const failed = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  restore();
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  const state = await h.service._loadState();
  assert.equal(Object.keys(state.actions).length, 0, "reservation survived the failed reply save");
  assert.equal(idempotencyKeys(state).some((k) => k.endsWith(":" + key)), false, "reply was stored");
  assert.equal(await f.replayCount(), beforeReplay, "proof was used up");
  const retry = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 1);
});

test("atomic reply: lost response replays the original enforce reply for the same key", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const key = "idem-lost-response";
  const first = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const replay = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replay.body, first.body);
  assert.equal(Object.keys((await h.service._loadState()).actions).length, 1);
});

test("atomic reply: same key with different fields stays idempotency_conflict", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const key = "idem-conflict-key";
  const first = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const conflict = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, projectId: "proj-other", botGate: f.proof },
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error.code, "idempotency_conflict");
});

function fakeDurableObjectStorage({ withTransaction = true, failAfterPuts = null } = {}) {
  const data = new Map();
  let puts = 0;
  const api = {
    data,
    async get(key) {
      const value = data.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    async put(keyOrEntries, value) {
      const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
      for (const [key, entry] of Object.entries(entries)) {
        puts += 1;
        data.set(key, structuredClone(entry));
        if (failAfterPuts !== null && puts >= failAfterPuts) {
          throw new Error("synthetic durable object write failure");
        }
      }
    },
    async delete(keyOrKeys) {
      for (const key of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) data.delete(key);
    },
    async list({ prefix = "", limit = Infinity, startAfter } = {}) {
      const out = new Map();
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
      for (const key of keys.slice(0, limit)) out.set(key, structuredClone(data.get(key)));
      return out;
    },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  if (withTransaction) {
    api.transaction = async (fn) => {
      const snapshot = new Map([...data.entries()].map(([key, value]) => [key, structuredClone(value)]));
      try {
        return await fn(api);
      } catch (err) {
        data.clear();
        for (const [key, value] of snapshot) data.set(key, value);
        throw err;
      }
    };
  }
  return api;
}

test("atomic storage: missing transaction is refused in enforce mode with nothing written", async () => {
  const fake = fakeDurableObjectStorage({ withTransaction: false });
  const adapter = new DurableObjectStorageAdapter(fake);
  const attestor = generateWallet();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-no-txn", botWallet: bot, attestor, store });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-no-txn", address: bot.address }] }),
    replayStore: createLedgerReplayStore(adapter, { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate, storage: adapter });
  const before = [...fake.data.keys()];
  const refused = await h.callAdmin({ path: "/v1/admin/pause", body: { paused: false } });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual([...fake.data.keys()], before);
});

test("atomic storage: a save that fails after the first 128-key chunk rolls back", async () => {
  const fake = fakeDurableObjectStorage({ withTransaction: true });
  const adapter = new DurableObjectStorageAdapter(fake);
  const attestor = generateWallet();
  const bot = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId: "synth-chunk", botWallet: bot, attestor, store });
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({ version: 1, bots: [{ botId: "synth-chunk", address: bot.address }] }),
    replayStore: createLedgerReplayStore(adapter, { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate, storage: adapter });
  await h.openSeason();
  await h.provisionBuilder(bot);
  const session = await h.startSession(bot, { proofWallet: bot });

  const originalCommit = adapter.commit.bind(adapter);
  adapter.commit = async (change) => {
    const keys = Object.keys(change?.puts || {});
    if (keys.some((key) => key.startsWith("rewards:v2:actions:"))) {
      const puts = { ...change.puts };
      for (let i = 0; i < 140; i += 1) puts["rewards:chunk-probe:" + String(i).padStart(3, "0")] = { i };
      return originalCommit({ puts, deletes: change.deletes });
    }
    return originalCommit(change);
  };

  const before = new Map([...fake.data.entries()].map(([k, v]) => [k, JSON.stringify(v)]));
  const originalPut = fake.put.bind(fake);
  const sizes = [];
  let failedChunk = false;
  fake.put = async (keyOrEntries, value) => {
    const size = typeof keyOrEntries === "string" ? 1 : Object.keys(keyOrEntries).length;
    sizes.push(size);
    if (failedChunk === false && sizes.filter((n) => n === 128).length === 1 && size < 128 && sizes.length > 1) {
      failedChunk = true;
      throw new Error("synthetic failure on second chunk");
    }
    return originalPut(keyOrEntries, value);
  };

  const body = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: bot.address,
    projectId: "proj-chunk",
    details: {
      botId: "synth-chunk",
      projectFingerprint: randomHex(32),
      projectDescription: "Synthetic chunk rollback",
      revisionHash: randomHex(32),
      changeDescription: "init",
      sample: false,
      sourceChainId: 84532,
    },
  };
  const commitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionRegister,
    pathParams: {},
    body,
  });
  const proof = makeBotGateProof(bot, BOT_GATE_ACTIONS.actionRegister, h.now(), commitment);
  const replayKey = "rewards:bot-replay:" + bot.address + ":" + proof.botProof.nonce;
  const failed = await h.callApp({
    path: "/v1/actions",
    session,
    bindBotGate: false,
    body: { ...body, botGate: proof },
  });
  fake.put = originalPut;
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assert.equal(failedChunk, true, "second chunk was not reached: " + sizes.join(","));
  assert.ok(sizes.includes(128), "first chunk of 128 was not written");
  const after = new Map([...fake.data.entries()].map(([k, v]) => [k, JSON.stringify(v)]));
  assert.equal([...after.keys()].some((key) => key.startsWith("rewards:chunk-probe:")), false);
  assert.equal(after.has(replayKey), false);
  assert.equal([...after.keys()].some((key) => key.startsWith("rewards:v2:actions:")), false);
  for (const [key, value] of before) {
    if (key.startsWith("rewards:reg-attempt:")) continue;
    assert.equal(after.get(key), value, key);
  }
});


test("atomic reply: parallel request with the same key gets request_in_progress", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const original = h.service.registerAction.bind(h.service);
  let entered = false;
  h.service.registerAction = async (args) => {
    entered = true;
    await held;
    return original(args);
  };
  const key = "idem-parallel-same-key";
  const first = h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  for (let i = 0; i < 50 && !entered; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(entered, true);
  const second = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    bindBotGate: false,
    idempotencyKey: key,
    body: { ...f.body, botGate: f.proof },
  });
  release();
  const done = await first;
  h.service.registerAction = original;
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.error.code, "request_in_progress");
});

test("atomic reply: session token is sealed in the stored reply", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const ch = await h.callApp({
    path: "/v1/challenges",
    idempotencyKey: "idem-session-challenge",
    body: {
      purpose: "session",
      publicKey: f.bot.publicKeyHex,
      botGate: makeBotGateProof(f.bot, BOT_GATE_ACTIONS.challengeCreate, h.now()),
    },
  });
  assert.equal(ch.status, 201, JSON.stringify(ch.body));
  const key = "idem-session-complete";
  const completeBody = {
    proofs: [{ publicKey: f.bot.publicKeyHex, signature: signRewardsMsg(f.bot, ch.body.message) }],
  };
  const completeCommitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.challengeComplete,
    pathParams: { challengeId: ch.body.challengeId },
    body: completeBody,
    challengeMessage: ch.body.message,
  });
  completeBody.botGate = makeBotGateProof(f.bot, BOT_GATE_ACTIONS.challengeComplete, h.now(), completeCommitment);
  const complete = await h.callApp({
    path: "/v1/challenges/" + ch.body.challengeId + "/complete",
    idempotencyKey: key,
    bindBotGate: false,
    body: completeBody,
  });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(typeof complete.body.sessionToken, "string");
  const state = await h.service._loadState();
  const stored = Object.entries(state.idempotency).find(([k]) => k.endsWith(":" + key));
  assert.ok(stored, "session completion reply was not stored");
  assert.equal(stored[1].body.sessionToken, undefined);
  assert.equal(typeof stored[1].body.sealedSessionToken, "string");
  assert.equal(JSON.stringify(stored[1]).includes(complete.body.sessionToken), false);
  const replay = await h.callApp({
    path: "/v1/challenges/" + ch.body.challengeId + "/complete",
    idempotencyKey: key,
    bindBotGate: false,
    body: completeBody,
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal(replay.body.sessionToken, complete.body.sessionToken);
});

test("atomic reply: duplicate submission stores its reply with the same key", async () => {
  const f = await proofRetryFixture({ sharedReplayStorage: true });
  const { h } = f;
  const registered = await f.register();
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const tx = randomHex(32);
  const subBody = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    tx,
    botGate: makeBotGateProof(f.bot, BOT_GATE_ACTIONS.actionSubmit, h.now()),
  };
  const submitted = await h.callApp({
    path: "/v1/actions/" + registered.body.actionId + "/submission",
    session: f.session,
    body: subBody,
  });
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const key = "idem-duplicate-submission";
  const duplicateBody = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    tx,
    botGate: makeBotGateProof(f.bot, BOT_GATE_ACTIONS.actionSubmit, h.now()),
  };
  const again = await h.callApp({
    path: "/v1/actions/" + registered.body.actionId + "/submission",
    session: f.session,
    idempotencyKey: key,
    bindBotGate: false,
    body: duplicateBody,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const replay = await h.callApp({
    path: "/v1/actions/" + registered.body.actionId + "/submission",
    session: f.session,
    idempotencyKey: key,
    bindBotGate: false,
    body: duplicateBody,
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replay.body, again.body);
});


async function enforceBotFixture(profileId) {
  const attestor = generateWallet();
  const bot = generateWallet();
  const agent = generateWallet();
  const store = createSnapshotStampStore({ version: 1, records: {} });
  await issueSyntheticStamp({ profileId, botWallet: bot, attestor, store });
  await issueSyntheticStamp({ profileId: profileId + "-agent", botWallet: agent, attestor, store });
  const storage = new MemoryStorage();
  const gate = createRewardsBotGate({
    mode: "enforce",
    stampStore: store,
    rosterStore: createSnapshotRosterStore({
      version: 1,
      bots: [
        { botId: profileId, address: bot.address },
        { botId: profileId + "-agent", address: agent.address },
      ],
    }),
    replayStore: createLedgerReplayStore(storage, { now: () => NOW_MS }),
    attestorVkB64: toBase64(attestor.publicKey),
  });
  const h = createGateHarness({ botGate: gate, storage });
  await h.openSeason();
  const builder = await h.provisionBuilder(bot);
  const session = await h.startSession(bot, { proofWallet: bot });
  return { h, bot, agent, session, builder, storage };
}

function failLedgerCommit(storage) {
  const original = storage.commit.bind(storage);
  storage.commit = async (change) => {
    const keys = Object.keys(change?.puts || {});
    if (keys.some((key) => key.startsWith("rewards:v2:") && !key.startsWith("rewards:v2:usedNonces:"))) {
      throw new Error("synthetic ledger commit failure");
    }
    return original(change);
  };
  return () => { storage.commit = original; };
}

test("atomic proof save: failed evidence save leaves nothing changed and the proof usable", async () => {
  const f = await enforceBotFixture("synth-evidence-fail");
  const { h } = f;
  const agentId = await h.registerAgent(f.bot, f.agent, f.session, { proofWallet: f.agent });
  const act = await h.submitConfirmedAction({
    wallet: f.bot,
    session: f.session,
    projectId: "proj-evidence-fail",
    agentId,
    milestones: ["B3"],
    proofWallet: f.agent,
  });
  const toolHash = randomHex(32);
  const signedEvMsg = canonicalJson({
    domain: "thyreos/rewards/agent-evidence/v1",
    chainId: PINNED_CHAIN_ID,
    app: "agent-bv",
    builderId: f.builder.builderId,
    actionId: act.action.actionId,
    taskId: act.action.agentTask.taskId,
    nonce: act.action.agentTask.nonce,
    tx: act.tx,
    toolActionsHash: toolHash,
  });
  const body = {
    agentEvidence: {
      taskId: act.action.agentTask.taskId,
      nonce: act.action.agentTask.nonce,
      tx: act.tx,
      toolActionsHash: toolHash,
      proof: {
        publicKey: f.agent.publicKeyHex,
        signature: signRewardsMsg(f.agent, signedEvMsg),
      },
    },
    milestoneEvidence: {
      artifactHash: randomHex(32),
      demoUrl: "https://example.test/demo",
      changeSummary: "Synthetic milestone evidence",
    },
  };
  const commitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionEvidence,
    pathParams: { actionId: act.action.actionId },
    body,
  });
  body.botGate = makeBotGateProof(f.agent, BOT_GATE_ACTIONS.actionEvidence, h.now(), commitment);
  const replayKey = "rewards:bot-replay:" + f.agent.address + ":" + body.botGate.botProof.nonce;
  const snapshot = async () => {
    const all = await h.storage.list("");
    for (const key of Object.keys(all)) {
      if (key.startsWith("rewards:v2:usedNonces:")) delete all[key];
    }
    return JSON.stringify(all);
  };
  const before = await snapshot();
  const restore = failLedgerCommit(h.storage);
  const failed = await h.callApp({
    path: "/v1/actions/" + act.action.actionId + "/evidence",
    session: f.session,
    bindBotGate: false,
    body,
  });
  restore();
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assert.equal(await snapshot(), before);
  assert.equal(await h.storage.get(replayKey), undefined);
  const retry = await h.callApp({
    path: "/v1/actions/" + act.action.actionId + "/evidence",
    session: f.session,
    bindBotGate: false,
    body,
  });
  assert.equal(retry.status, 202, JSON.stringify(retry.body));
  assert.ok(await h.storage.get(replayKey));
});

test("atomic proof save: failed appeal save leaves nothing changed and the proof usable", async () => {
  const f = await enforceBotFixture("synth-appeal-fail");
  const { h } = f;
  const registered = await h.callApp({
    path: "/v1/actions",
    session: f.session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: f.bot.address,
      projectId: "proj-appeal-fail",
      details: {
        botId: "synth-appeal-fail",
        projectFingerprint: randomHex(32),
        projectDescription: "Synthetic appeal failure",
        revisionHash: randomHex(32),
        changeDescription: "init",
        sample: false,
        sourceChainId: 84532,
      },
      botGate: makeBotGateProof(f.bot, BOT_GATE_ACTIONS.actionRegister, h.now()),
    },
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const rewardId = registered.body.rewards[0].rewardId;
  const cancel = await h.callAdmin({
    path: "/v1/admin/reviews/" + rewardId,
    body: { decision: "cancel_abuse" },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const body = { rewardId, reason: "not abuse" };
  const commitment = computeBotGateCommitment({
    app: "agent-bv",
    action: BOT_GATE_ACTIONS.actionAppeal,
    pathParams: { actionId: registered.body.actionId },
    body,
  });
  body.botGate = makeBotGateProof(f.bot, BOT_GATE_ACTIONS.actionAppeal, h.now(), commitment);
  const replayKey = "rewards:bot-replay:" + f.bot.address + ":" + body.botGate.botProof.nonce;
  const before = JSON.stringify((await h.service._loadState()).rewards[rewardId]);
  const restore = failLedgerCommit(h.storage);
  const failed = await h.callApp({
    path: "/v1/actions/" + registered.body.actionId + "/appeal",
    session: f.session,
    bindBotGate: false,
    body,
  });
  restore();
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assert.equal(JSON.stringify((await h.service._loadState()).rewards[rewardId]), before);
  assert.equal((await h.service._loadState()).rewards[rewardId].appealUsed, false);
  assert.equal(await h.storage.get(replayKey), undefined);
  const retry = await h.callApp({
    path: "/v1/actions/" + registered.body.actionId + "/appeal",
    session: f.session,
    bindBotGate: false,
    body,
  });
  assert.equal(retry.status, 202, JSON.stringify(retry.body));
  assert.equal((await h.service._loadState()).rewards[rewardId].appealUsed, true);
});

test("bot proof: one proof sent to two different routes is refused by the second route", async () => {
  async function setup() {
    const f = await proofRetryFixture({ sharedReplayStorage: true });
    const challengeBody = {
      purpose: "session",
      publicKey: f.bot.publicKeyHex,
      botGate: f.proof,
    };
    return { f, challengeBody };
  }
  async function challenge(f, challengeBody) {
    return f.h.callApp({
      path: "/v1/challenges",
      bindBotGate: false,
      body: challengeBody,
    });
  }
  async function register(f) {
    return f.h.callApp({
      path: "/v1/actions",
      session: f.session,
      bindBotGate: false,
      body: { ...f.body, botGate: f.proof },
    });
  }

  const first = await setup();
  const reg = await register(first.f);
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const other = await challenge(first.f, first.challengeBody);
  assert.equal(other.status, 403, JSON.stringify(other.body));
  assert.equal(other.body.error.details.gateCode, "bad_bot_proof");

  const second = await setup();
  const created = await challenge(second.f, second.challengeBody);
  assert.equal(created.status, 403, JSON.stringify(created.body));
  assert.equal(created.body.error.details.gateCode, "bad_bot_proof");
  const later = await register(second.f);
  assert.equal(later.status, 201, JSON.stringify(later.body));

  const third = await setup();
  const [a, b] = await Promise.all([
    register(third.f),
    challenge(third.f, third.challengeBody),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 403], JSON.stringify([a.body, b.body]));
  assert.equal(b.body.error.details.gateCode, "bad_bot_proof");
});
