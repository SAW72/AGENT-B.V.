import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_BV_SAMPLE_FINGERPRINT,
  AGENT_EVIDENCE_WAIT_MS,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  RESERVATION_TTL_MS,
  REVIEW_HOLD_MS,
  REWARDS_SIGN_CONTEXT,
} from "../src/constants.mjs";
import { signAdminRequest, signAppRequest } from "../src/auth.mjs";
import {
  bytesToHex,
  canonicalJson,
  computeTransferTxId,
  generateTestnetKeypair,
  hexToBytes,
  randomHex,
  signMlDsa87,
} from "../src/crypto.mjs";
import { createRewardsHttpHandler } from "../src/http.mjs";
import { RewardsService } from "../src/ledger.mjs";
import { createDisabledLiveBroadcaster, createTestnetSigner } from "../src/signer.mjs";
import { MemoryStorage } from "../src/storage.mjs";

const APP_SECRETS = {
  "agent-bv": "test-secret-agent-bv-only",
  pos: "test-secret-pos-only",
  migration: "test-secret-migration-only",
};
const OPERATOR_SECRET = "test-secret-operator-only";

function createMockChain() {
  const txs = new Map();
  const nonces = new Map();
  const balances = new Map();
  let height = 3200000;
  let unavailable = false;
  let balanceFail = false;

  return {
    setHeight(h) {
      height = h;
    },
    setNonce(addr, next) {
      nonces.set(addr, next);
    },
    setBalance(addr, amount) {
      balances.set(addr, BigInt(amount));
    },
    debitBalance(addr, amount) {
      const cur = balances.get(addr) ?? 0n;
      const d = BigInt(amount);
      balances.set(addr, cur >= d ? cur - d : 0n);
    },
    setUnavailable(flag) {
      unavailable = flag;
    },
    setBalanceFail(flag) {
      balanceFail = flag;
    },
    putTx(tx, info) {
      txs.set(tx, info);
    },
    async getHeight() {
      if (unavailable) throw new Error("chain down");
      return { chainId: PINNED_CHAIN_ID, networkId: PINNED_NETWORK_ID, height };
    },
    async getBalance(addr) {
      if (unavailable || balanceFail) throw new Error("balance read failed");
      return { address: addr, amount: balances.get(addr) ?? 0n, height };
    },
    async getNonce(addr) {
      if (unavailable) throw new Error("chain down");
      const n = nonces.get(addr) ?? 0;
      return { address: addr, confirmed: n, pending: n, next: n };
    },
    async getTransaction(tx) {
      if (unavailable) throw new Error("chain down");
      const found = txs.get(tx);
      if (!found) return { tx, reportedTx: tx, included: false, includedExplicit: true, finality: "pending", confirmations: 0 };
      return {
        tx,
        reportedTx: found.reportedTx ?? tx,
        includedExplicit: typeof found.included === "boolean",
        blockHeight: found.blockHeight ?? (found.included ? 100 : null),
        height: found.height ?? 104,
        ...found,
      };
    },
    async getFinality(tx) {
      if (unavailable) throw new Error("chain down");
      const found = txs.get(tx);
      if (!found || !found.included) {
        return { tx, reportedTx: found?.reportedFinalityTx ?? tx, included: false, includedExplicit: true, confirmations: 0, height: 104, label: "pending" };
      }
      const confirmations = found.finalityConfirmations ?? found.confirmations ?? 4;
      return {
        tx,
        reportedTx: found.reportedFinalityTx ?? tx,
        included: found.finalityIncluded ?? true,
        includedExplicit: true,
        confirmations,
        height: found.finalityHeight ?? (100 + confirmations),
        label: found.finalityLabel ?? found.finality ?? "NODE-CLAIMED FINAL",
        failed: found.finalityFailed === true,
      };
    },
  };
}


function replacementPayload({ sender, to, nonce, chainId = PINNED_CHAIN_ID, amount = 1n }) {
  const payload = new Uint8Array(120);
  payload.set(hexToBytes(chainId), 0);
  payload.set(hexToBytes(sender), 32);
  payload.set(hexToBytes(to), 64);
  let amt = BigInt(amount);
  for (let i = 0; i < 16; i += 1) {
    payload[96 + i] = Number(amt & 0xffn);
    amt >>= 8n;
  }
  let n = BigInt(nonce);
  for (let i = 0; i < 8; i += 1) {
    payload[112 + i] = Number(n & 0xffn);
    n >>= 8n;
  }
  const payloadHex = bytesToHex(payload);
  return { payloadHex, tx: computeTransferTxId(payload) };
}

function putReplacement(h, batch, { to, sender = h.signer.address, nonce = batch.nonce, ...extra } = {}) {
  const built = replacementPayload({ sender, to, nonce });
  h.chain.putTx(built.tx, {
    included: true,
    failed: false,
    payload: built.payloadHex,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
    ...extra,
  });
  return built.tx;
}

function createHarness({ broadcasterMode = "mock" } = {}) {
  let clock = Date.parse("2026-12-29T21:00:00Z");
  const now = () => clock;
  const advance = (ms) => {
    clock += ms;
  };

  const storage = new MemoryStorage();
  const chain = createMockChain();
  const reserveWallet = generateTestnetKeypair();
  const signerKeys = generateTestnetKeypair();
  const signer = createTestnetSigner({
    publicKey: signerKeys.publicKey,
    secretKey: signerKeys.secretKey,
  });

  const broadcasts = [];
  let failNextBroadcastUncertain = false;
  const mockBroadcaster = {
    liveEnabled: true,
    async submitTransfer(signed) {
      broadcasts.push(signed);
      if (failNextBroadcastUncertain) {
        failNextBroadcastUncertain = false;
        throw Object.assign(new Error("socket reset"), { code: "network_uncertain" });
      }
      return { ok: true, tx: signed.tx };
    },
  };

  const broadcaster =
    broadcasterMode === "disabled" ? createDisabledLiveBroadcaster() : mockBroadcaster;

  const service = new RewardsService({
    storage,
    chainClient: chain,
    signer,
    broadcaster,
    now,
  });

  const handler = createRewardsHttpHandler({
    service,
    appSecrets: APP_SECRETS,
    operatorSecrets: {
      "op-spencer": OPERATOR_SECRET,
      "reviewer-alice": "test-secret-reviewer-alice-only",
    },
  });

  async function callApp({
    app = "agent-bv",
    method = "GET",
    path,
    body = undefined,
    session = "",
    idempotencyKey = undefined,
    timestamp = undefined,
    nonce = undefined,
    overrideSig = undefined,
    contentType = "application/json",
  }) {
    const rawBody = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const ts = String(timestamp ?? Math.floor(clock / 1000));
    const n = nonce ?? randomHex(16);
    const idem = idempotencyKey !== undefined ? idempotencyKey : method === "POST" ? `idem-${randomHex(12)}` : "";
    const sig =
      overrideSig ??
      signAppRequest(APP_SECRETS[app], {
        app,
        method,
        pathAndQuery: path,
        timestamp: ts,
        nonce: n,
        idempotencyKey: idem,
        builderSession: session,
        rawBody,
      });
    const headers = {
      "x-rewards-app": app,
      "x-rewards-timestamp": ts,
      "x-rewards-nonce": n,
      "x-rewards-signature": sig,
    };
    if (idem) headers["idempotency-key"] = idem;
    if (session) headers["x-builder-session"] = session;
    if (method === "POST" && contentType) headers["content-type"] = contentType;
    const req = new Request(`https://rewards.example${path}`, {
      method,
      headers,
      body: method === "POST" ? rawBody : undefined,
    });
    const res = await handler(req);
    const json = await res.json();
    return { status: res.status, headers: res.headers, body: json };
  }

  async function callAdmin({
    operatorId = "op-spencer",
    method = "GET",
    path,
    body = undefined,
    secret = undefined,
  }) {
    const rawBody = body === undefined ? "" : JSON.stringify(body);
    const ts = String(Math.floor(clock / 1000));
    const n = randomHex(16);
    const signingSecret = secret ?? (operatorId === "reviewer-alice" ? "test-secret-reviewer-alice-only" : OPERATOR_SECRET);
    const sig = signAdminRequest(signingSecret, {
      operatorId,
      method,
      pathAndQuery: path,
      timestamp: ts,
      nonce: n,
      rawBody,
    });
    const headers = {
      "x-rewards-operator": operatorId,
      "x-rewards-timestamp": ts,
      "x-rewards-nonce": n,
      "x-rewards-signature": sig,
    };
    if (method === "POST") headers["content-type"] = "application/json";
    const req = new Request(`https://rewards.example${path}`, {
      method,
      headers,
      body: method === "POST" ? rawBody : undefined,
    });
    const res = await handler(req);
    const json = await res.json();
    return { status: res.status, headers: res.headers, body: json };
  }

  async function openFundedSeason(reserve = "800000", hot = "200000") {
    chain.setBalance(reserveWallet.address, reserve);
    chain.setBalance(signer.address, hot);
    const s = await callAdmin({
      method: "POST",
      path: "/v1/admin/season",
      body: {
        seasonId: "season_01",
        status: "open",
        reserveAddress: reserveWallet.address,
        payoutWalletAddress: signer.address,
        maxFeePerPayout: "0",
      },
    });
    assert.equal(s.status, 200);
    const p = await callAdmin({
      method: "POST",
      path: "/v1/admin/pause",
      body: { paused: false, reason: "open_for_testing" },
    });
    assert.equal(p.status, 200);
  }

  async function signInExisting(payout, app = "agent-bv") {
    const ch = await callApp({
      app,
      method: "POST",
      path: "/v1/challenges",
      body: { purpose: "session", publicKey: payout.publicKeyHex },
    });
    assert.equal(ch.status, 201);
    const sig = bytesToHex(signMlDsa87(payout.secretKey, payout.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT));
    const done = await callApp({
      app,
      method: "POST",
      path: `/v1/challenges/${ch.body.challengeId}/complete`,
      body: { proofs: [{ publicKey: payout.publicKeyHex, signature: sig }] },
    });
    assert.equal(done.status, 200);
    return done.body.sessionToken;
  }

  async function provisionAndSignIn(app = "agent-bv") {
    const payout = generateTestnetKeypair();
    const prov = await callAdmin({
      method: "POST",
      path: "/v1/admin/builders",
      body: { payoutWallet: payout.address, humanCheckPassed: true },
    });
    assert.equal(prov.status, 200);
    const builderId = prov.body.builderId;
    const session = await signInExisting(payout, app);
    return { builderId, payout, session };
  }

  return {
    service,
    chain,
    reserveWallet,
    signer,
    broadcasts,
    setFailNextBroadcastUncertain: (v) => {
      failNextBroadcastUncertain = v;
    },
    now,
    advance,
    callApp,
    callAdmin,
    openFundedSeason,
    signInExisting,
    provisionAndSignIn,
  };
}

test("Auth, replay, headers, body limits, unknown fields, and default paused/disabled state", async () => {
  const h = createHarness();

  const rules = await h.callApp({ method: "GET", path: "/v1/rules" });
  assert.equal(rules.status, 200);
  assert.equal(rules.headers.get("cache-control"), "no-store");
  assert.equal(rules.headers.get("access-control-allow-origin"), null);
  assert.equal(rules.body.paused, true);
  assert.equal(rules.body.season.status, "closed");
  assert.deepEqual(rules.body.apps, [
    { app: "agent-bv", enabled: true },
    { app: "pos", enabled: false },
    { app: "migration", enabled: false },
  ]);

  // Operator-typed reserveBalance / payoutWalletBalance / withdrawAmount are rejected
  const badSeason = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { reserveBalance: "9999999", payoutWalletBalance: "1000" },
  });
  assert.equal(badSeason.status, 400);

  const fixedNonce = randomHex(16);
  const r1 = await h.callApp({ method: "GET", path: "/v1/rules", nonce: fixedNonce });
  assert.equal(r1.status, 200);
  const r2 = await h.callApp({ method: "GET", path: "/v1/rules", nonce: fixedNonce });
  assert.equal(r2.status, 401);
  assert.equal(r2.body.error.code, "request_replayed");

  const rSkew = await h.callApp({
    method: "GET",
    path: "/v1/rules",
    timestamp: Math.floor(h.now() / 1000) - 400,
  });
  assert.equal(rSkew.status, 401);
  assert.equal(rSkew.body.error.code, "timestamp_out_of_range");

  const badAdmin = await h.callAdmin({
    method: "GET",
    path: "/v1/admin/status",
    secret: APP_SECRETS["agent-bv"],
  });
  assert.equal(badAdmin.status, 401);

  const badCt = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    body: "{}",
    contentType: "text/plain",
  });
  assert.equal(badCt.status, 415);

  const huge = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    body: JSON.stringify({ pad: "a".repeat(65 * 1024) }),
  });
  assert.equal(huge.status, 413);

  const unk = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    body: { purpose: "session", publicKey: "11".repeat(2592), amount: "999999" },
  });
  assert.equal(unk.status, 400);
});

test("End-to-end Agent BV A1 flow with live on-chain balance reads, in-flight debit accounting, and uncertain broadcast reconciliation", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");

  const throwaway = generateTestnetKeypair();
  const ch = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    session,
    body: { purpose: "link_wallet", publicKey: throwaway.publicKeyHex },
  });
  const linked = await h.callApp({
    method: "POST",
    path: `/v1/challenges/${ch.body.challengeId}/complete`,
    session,
    body: {
      proofs: [
        { publicKey: payout.publicKeyHex, signature: bytesToHex(signMlDsa87(payout.secretKey, payout.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
        { publicKey: throwaway.publicKeyHex, signature: bytesToHex(signMlDsa87(throwaway.secretKey, throwaway.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
      ],
    },
  });
  assert.equal(linked.status, 200);

  const idemKey = "idem-register-a1-0001";
  const regPayload = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: throwaway.address,
    projectId: "proj-alpha",
    details: {
      botId: "bot-alpha",
      projectFingerprint: "11".repeat(32),
      projectDescription: "My Thyreos project",
      revisionHash: "33".repeat(32),
      changeDescription: null,
      sample: false,
      sourceChainId: 84532,
      reusedProject: null,
    },
  };
  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    idempotencyKey: idemKey,
    body: regPayload,
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.payoutWallet, payout.address);

  // Idempotent replay + conflict
  const replay = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    idempotencyKey: idemKey,
    body: regPayload,
  });
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  const conflict = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    idempotencyKey: idemKey,
    body: { ...regPayload, projectId: "proj-other" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "idempotency_conflict");

  // Anchor lands on chain
  const anchorTx = randomHex(32);
  h.chain.setHeight(3200005);
  h.chain.putTx(anchorTx, {
    included: true,
    sender: throwaway.address,
    amount: "0",
    blockHeight: 3200005,
    confirmations: 3,
    finality: "NODE-CLAIMED FINAL",
    commitment: reg.body.commitment,
    failed: false,
  });
  const sub = await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx: anchorTx },
  });
  assert.equal(sub.body.rewards[0].status, "approved");

  // Uncertain broadcast: stays paying, does NOT double-broadcast
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  assert.equal(h.broadcasts.length, 1);

  const stPaying = await h.callApp({ method: "GET", path: `/v1/actions/${reg.body.actionId}`, session });
  const payoutTx = stPaying.body.rewards[0].payoutTx;

  // Case A: not yet included on-chain -> hot balance is still 20000, effectiveOutstanding is 2000 -> available = 98000
  const stBeforeInc = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(stBeforeInc.body.pool.fundedTotal, "100000");
  assert.equal(stBeforeInc.body.pool.effectiveOutstandingRewards, "2000");
  assert.equal(stBeforeInc.body.pool.available, "98000");

  // Case B: included on-chain (so hot balance dropped 20000 -> 18000) BEFORE NODE-CLAIMED FINAL:
  // must NOT double-count (available must stay 98000, NOT 96000!)
  h.chain.debitBalance(h.signer.address, 2000);
  h.chain.putTx(payoutTx, {
    included: true,
    sender: h.signer.address,
    to: payout.address,
    amount: "2000",
    blockHeight: 3200009,
    confirmations: 1,
    finality: "probabilistic pending",
    failed: false,
  });
  const stAfterDebitBeforeFinal = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(stAfterDebitBeforeFinal.body.pool.fundedTotal, "98000");
  assert.equal(stAfterDebitBeforeFinal.body.pool.effectiveOutstandingRewards, "0");
  assert.equal(stAfterDebitBeforeFinal.body.pool.available, "98000");
  assert.equal(h.broadcasts.length, 1);

  // Case C: reaches NODE-CLAIMED FINAL -> reconciles to paid, available stays 98000
  h.chain.putTx(payoutTx, {
    included: true,
    sender: h.signer.address,
    to: payout.address,
    amount: "2000",
    blockHeight: 3200009,
    confirmations: 3,
    finality: "NODE-CLAIMED FINAL",
    failed: false,
  });
  const t3 = await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  assert.equal(t3.body.reconciledPaid, 1);

  const stPaid = await h.callApp({ method: "GET", path: `/v1/actions/${reg.body.actionId}`, session });
  assert.equal(stPaid.body.status, "paid");
  const adminSt = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(adminSt.body.pool.payoutWalletBalance, "18000");
  assert.equal(adminSt.body.pool.available, "98000");
});

test("On-chain /v1/balance fail-closed, 70/30 split enforcement, 20% lowPoolAlert, and withdrawal accounting check", async () => {
  const h = createHarness();
  // Fund 10,000 on chain: priority70 cap = 7,000, other30 cap = 3,000
  await h.openFundedSeason("6000", "4000");
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/apps",
    body: { app: "pos", enabled: true, verifiedNote: "Verified POS Thyreos anchor tx" },
  });
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/apps",
    body: { app: "migration", enabled: true, verifiedNote: "Verified migration Thyreos anchor tx" },
  });

  // 1. Fail closed when /v1/balance fails
  const b1 = await h.provisionAndSignIn("pos");
  h.chain.setBalanceFail(true);
  const failRes = await h.callApp({
    app: "pos",
    method: "POST",
    path: "/v1/actions",
    session: b1.session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "sale",
      sender: b1.payout.address,
      projectId: "pos-fail",
      details: {
        saleId: "sale-fail",
        merchantHash: "aa".repeat(32),
        customerHash: "bb".repeat(32),
        projectFingerprint: "11".repeat(32),
        projectDescription: "POS",
        revisionHash: "22".repeat(32),
      },
    },
  });
  assert.equal(failRes.status, 503);
  assert.equal(failRes.body.error.code, "chain_unavailable");
  h.chain.setBalanceFail(false);

  // 2. Fill the 30% bucket (3,000) with two manual M1 registrations (2 x 1,500 = 3,000)
  for (let i = 0; i < 2; i += 1) {
    const bm = await h.provisionAndSignIn("migration");
    const mRes = await h.callApp({
      app: "migration",
      method: "POST",
      path: "/v1/actions",
      session: bm.session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "migration",
        sender: bm.payout.address,
        projectId: `mig-${i}`,
        details: {
          migrationId: `mig-id-${i}`,
          sourceNetwork: "base-sepolia",
          assetId: "asset-1",
          sourceTx: null,
          reversalOf: null,
          projectFingerprint: "11".repeat(32),
          projectDescription: "Mig",
          revisionHash: `0${i}`.repeat(32),
        },
      },
    });
    assert.equal(mRes.status, 201);
  }

  // Third manual POS (1,000) must be rejected because 30% bucket (3,000) is full, even though 7,000 remains in pool!
  const posBlocked = await h.callApp({
    app: "pos",
    method: "POST",
    path: "/v1/actions",
    session: b1.session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "sale",
      sender: b1.payout.address,
      projectId: "pos-over-30",
      details: {
        saleId: "sale-over-30",
        merchantHash: "aa".repeat(32),
        customerHash: "bb".repeat(32),
        projectFingerprint: "11".repeat(32),
        projectDescription: "POS",
        revisionHash: "22".repeat(32),
      },
    },
  });
  assert.equal(posBlocked.status, 503);
  assert.equal(posBlocked.body.error.code, "pool_insufficient");
  assert.equal(posBlocked.body.error.details.bucket, "other30");

  // Meanwhile Agent BV (priority70 bucket) STILL succeeds (3 x 2,000 = 6,000 -> total reserved 9,000, available = 1,000 < 20%!)
  for (let i = 0; i < 3; i += 1) {
    const ba = await h.provisionAndSignIn("agent-bv");
    const aRes = await h.callApp({
      app: "agent-bv",
      method: "POST",
      path: "/v1/actions",
      session: ba.session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: ba.payout.address,
        projectId: `abv-${i}`,
        details: {
          botId: `bot-${i}`,
          projectFingerprint: "33".repeat(32),
          projectDescription: "ABV",
          revisionHash: `1${i}`.repeat(32),
          changeDescription: null,
          sample: false,
          sourceChainId: 84532,
          reusedProject: null,
        },
      },
    });
    assert.equal(aRes.status, 201);
  }

  // 3. lowPoolAlert is true (available 1,000 < 20% of 10,000)
  const st = await h.callAdmin({ method: "GET", path: "/v1/admin/status" });
  assert.equal(st.body.pool.available, "1000");
  assert.equal(st.body.pool.lowPoolAlert, true);

  // 4. Withdrawal accounting check: 2000 -> allowed: false, 1000 -> allowed: true, balances unchanged
  const wNo = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/pool/withdrawal-check",
    body: { amount: "2000" },
  });
  assert.equal(wNo.status, 200);
  assert.equal(wNo.body.allowed, false);
  assert.equal(wNo.body.maxSafeWithdrawal, "1000");

  const wYes = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/pool/withdrawal-check",
    body: { amount: "1000" },
  });
  assert.equal(wYes.status, 200);
  assert.equal(wYes.body.allowed, true);
});

test("Agent evidence fallback, expiration sweep, and disabled live broadcaster", async () => {
  const h = createHarness({ broadcasterMode: "disabled" });
  // 70% of 10000 = 7000 for priority70
  await h.openFundedSeason("0", "10000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");

  const agent = generateTestnetKeypair();
  const ch = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    session,
    body: { purpose: "register_agent", publicKey: agent.publicKeyHex },
  });
  const done = await h.callApp({
    method: "POST",
    path: `/v1/challenges/${ch.body.challengeId}/complete`,
    session,
    body: {
      proofs: [
        { publicKey: payout.publicKeyHex, signature: bytesToHex(signMlDsa87(payout.secretKey, payout.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
        { publicKey: agent.publicKeyHex, signature: bytesToHex(signMlDsa87(agent.secretKey, agent.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
      ],
    },
  });
  const agentId = done.body.agentId;

  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-ag",
      agentId,
      details: {
        botId: "ag-bot",
        projectFingerprint: "44".repeat(32),
        projectDescription: "Agent built project",
        revisionHash: "55".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.rewards[0].amount, "4000");

  const tx = randomHex(32);
  h.chain.putTx(tx, {
    included: true,
    sender: payout.address,
    amount: "0",
    blockHeight: 3200002,
    confirmations: 2,
    finality: "NODE-CLAIMED FINAL",
    commitment: reg.body.commitment,
    failed: false,
  });
  await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
  });

  h.advance(AGENT_EVIDENCE_WAIT_MS + 1000);
  const tickRes = await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  assert.equal(tickRes.body.livePayoutDisabled, true);

  const st = await h.callApp({ method: "GET", path: `/v1/actions/${reg.body.actionId}`, session });
  assert.equal(st.body.rewards[0].tier, "manual");
  assert.equal(st.body.rewards[0].amount, "2000");

  const b2 = await h.provisionAndSignIn("agent-bv");
  const b2Reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session: b2.session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: b2.payout.address,
      projectId: "proj-b2",
      details: {
        botId: "b2",
        projectFingerprint: AGENT_BV_SAMPLE_FINGERPRINT,
        projectDescription: "Sample test",
        revisionHash: "66".repeat(32),
        changeDescription: null,
        sample: true,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(b2Reg.status, 201);

  h.advance(RESERVATION_TTL_MS + 1000);
  const expTick = await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  assert.equal(expTick.body.expired, 1);
  const freshSess = await h.signInExisting(b2.payout, "agent-bv");
  const b2St = await h.callApp({ method: "GET", path: `/v1/actions/${b2Reg.body.actionId}`, session: freshSess });
  assert.equal(b2St.body.status, "expired");
});

test("Top-tier milestone B3/B4 human review queue, 100 confirmations, 24h hold, 2 independent users, and pause", async () => {
  const h = createHarness();
  await h.openFundedSeason("500000", "500000");
  const { builderId, payout, session } = await h.provisionAndSignIn("agent-bv");

  const agent = generateTestnetKeypair();
  const ch = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    session,
    body: { purpose: "register_agent", publicKey: agent.publicKeyHex },
  });
  const agDone = await h.callApp({
    method: "POST",
    path: `/v1/challenges/${ch.body.challengeId}/complete`,
    session,
    body: {
      proofs: [
        { publicKey: payout.publicKeyHex, signature: bytesToHex(signMlDsa87(payout.secretKey, payout.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
        { publicKey: agent.publicKeyHex, signature: bytesToHex(signMlDsa87(agent.secretKey, agent.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
      ],
    },
  });
  const agentId = agDone.body.agentId;
  const projectFp = "77".repeat(32);

  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-top",
      agentId,
      milestones: ["B3", "B4"],
      details: {
        botId: "top-bot",
        projectFingerprint: projectFp,
        projectDescription: "Top milestone project",
        revisionHash: "88".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  const b3Id = reg.body.rewards.find((r) => r.rule === "B3").rewardId;
  const b4Id = reg.body.rewards.find((r) => r.rule === "B4").rewardId;

  const tx = randomHex(32);
  h.chain.putTx(tx, {
    included: true,
    sender: payout.address,
    amount: "0",
    blockHeight: 3200010,
    confirmations: 105,
    finality: "NODE-CLAIMED FINAL",
    commitment: reg.body.commitment,
    failed: false,
  });
  await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
  });

  const toolActionsHash = "ab".repeat(32);
  const evMsg = canonicalJson({
    domain: "thyreos/rewards/agent-evidence/v1",
    chainId: PINNED_CHAIN_ID,
    app: "agent-bv",
    builderId,
    actionId: reg.body.actionId,
    taskId: reg.body.agentTask.taskId,
    nonce: reg.body.agentTask.nonce,
    tx,
    toolActionsHash,
  });
  const evSig = bytesToHex(signMlDsa87(agent.secretKey, agent.publicKey, evMsg, REWARDS_SIGN_CONTEXT));
  const evRes = await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/evidence`,
    session,
    body: {
      agentEvidence: {
        taskId: reg.body.agentTask.taskId,
        nonce: reg.body.agentTask.nonce,
        tx,
        toolActionsHash,
        proof: { publicKey: agent.publicKeyHex, signature: evSig },
      },
      milestoneEvidence: {
        artifactHash: "88".repeat(32),
        demoUrl: "https://example.com/demo",
        changeSummary: "Built working Thyreos Agent BV project.",
        attestationId: null,
      },
    },
  });
  assert.equal(evRes.body.rewards.find((r) => r.rule === "B3").status, "review");

  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: {
      builderId,
      agentId,
      projectFingerprint: projectFp,
      expiresAt: "2027-01-15T00:00:00Z",
      denied: false,
      revoked: false,
    },
  });
  h.advance(REVIEW_HOLD_MS + 1000);

  const b3Ok = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "POST",
    path: `/v1/admin/reviews/${b3Id}`,
    body: { decision: "approve" },
  });
  assert.equal(b3Ok.body.status, "approved");

  for (let i = 0; i < 2; i += 1) {
    const u = await h.provisionAndSignIn("agent-bv");
    const uReg = await h.callApp({
      method: "POST",
      path: "/v1/actions",
      session: u.session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: u.payout.address,
        projectId: `reuse-${i}`,
        details: {
          botId: `reuse-bot-${i}`,
          projectFingerprint: "99".repeat(32),
          projectDescription: "Independent reuse",
          revisionHash: `0${i}`.repeat(32),
          changeDescription: null,
          sample: false,
          sourceChainId: 84532,
          reusedProject: { ownerBuilderId: builderId, projectId: "proj-top" },
        },
      },
    });
    const uTx = randomHex(32);
    h.chain.putTx(uTx, {
      included: true,
      sender: u.payout.address,
      amount: "0",
      blockHeight: 3200020 + i,
      confirmations: 2,
      finality: "NODE-CLAIMED FINAL",
      commitment: uReg.body.commitment,
      failed: false,
    });
    await h.callApp({
      method: "POST",
      path: `/v1/actions/${uReg.body.actionId}/submission`,
      session: u.session,
      body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx: uTx },
    });
  }

  const b4Ok = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "POST",
    path: `/v1/admin/reviews/${b4Id}`,
    body: { decision: "approve" },
  });
  assert.equal(b4Ok.body.status, "approved");

  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const ownerBatch = h.broadcasts.find((b) => b.to === payout.address);
  assert.equal(ownerBatch.amount, "74000");

  await h.callAdmin({ method: "POST", path: "/v1/admin/pause", body: { paused: true, reason: "maintenance" } });
  const freshOwnerSess = await h.signInExisting(payout, "agent-bv");
  const blocked = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session: freshOwnerSess,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-paused",
      details: {
        botId: "p",
        projectFingerprint: "12".repeat(32),
        projectDescription: "Blocked",
        revisionHash: "34".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.body.error.code, "service_paused");
});

test("POS and migration stay disabled until operator enables them, and completing all 3 apps awards B5", async () => {
  const h = createHarness();
  await h.openFundedSeason("500000", "500000");
  const { payout, session: abvSess } = await h.provisionAndSignIn("agent-bv");
  const posSess = await h.signInExisting(payout, "pos");
  const migSess = await h.signInExisting(payout, "migration");

  const posBlocked = await h.callApp({
    app: "pos",
    method: "POST",
    path: "/v1/actions",
    session: posSess,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "sale",
      sender: payout.address,
      projectId: "pos-1",
      details: {
        saleId: "sale-1",
        merchantHash: "aa".repeat(32),
        customerHash: "bb".repeat(32),
        projectFingerprint: "11".repeat(32),
        projectDescription: "POS test",
        revisionHash: "22".repeat(32),
      },
    },
  });
  assert.equal(posBlocked.status, 403);
  assert.equal(posBlocked.body.error.code, "app_disabled");

  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/apps",
    body: { app: "pos", enabled: true, verifiedNote: "Verified POS Thyreos anchor tx" },
  });
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/apps",
    body: { app: "migration", enabled: true, verifiedNote: "Verified migration Thyreos anchor tx" },
  });

  const completeFirst = async (app, sess, actionType, details) => {
    const r = await h.callApp({
      app,
      method: "POST",
      path: "/v1/actions",
      session: sess,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType,
        sender: payout.address,
        projectId: `proj-${app}`,
        details,
      },
    });
    assert.equal(r.status, 201);
    const tx = randomHex(32);
    h.chain.putTx(tx, {
      included: true,
      sender: payout.address,
      amount: "0",
      blockHeight: 3200030,
      confirmations: 2,
      finality: "NODE-CLAIMED FINAL",
      commitment: r.body.commitment,
      failed: false,
    });
    await h.callApp({
      app,
      method: "POST",
      path: `/v1/actions/${r.body.actionId}/submission`,
      session: sess,
      body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
    });
    return r.body;
  };

  await completeFirst("agent-bv", abvSess, "stamp", {
    botId: "b1",
    projectFingerprint: "11".repeat(32),
    projectDescription: "ABV",
    revisionHash: "11".repeat(32),
    changeDescription: null,
    sample: false,
    sourceChainId: 84532,
    reusedProject: null,
  });
  await completeFirst("pos", posSess, "sale", {
    saleId: "sale-1",
    merchantHash: "aa".repeat(32),
    customerHash: "bb".repeat(32),
    projectFingerprint: "11".repeat(32),
    projectDescription: "POS",
    revisionHash: "22".repeat(32),
  });
  const third = await completeFirst("migration", migSess, "migration", {
    migrationId: "mig-1",
    sourceNetwork: "base-sepolia",
    assetId: "asset-1",
    sourceTx: "0x" + "cc".repeat(32),
    reversalOf: null,
    projectFingerprint: "11".repeat(32),
    projectDescription: "MIG",
    revisionHash: "33".repeat(32),
  });
  assert.deepEqual(
    third.rewards.map((r) => [r.rule, r.amount]),
    [
      ["M1", "1500"],
      ["B5", "5000"],
    ],
  );
});

test("Concurrent duplicate registration race, partial routine cap (acceptPartial), uncertain expiry, and single appeal", async () => {
  const h = createHarness();
  await h.openFundedSeason("500000", "500000");
  const { builderId, payout, session } = await h.provisionAndSignIn("agent-bv");

  const reqBody = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: payout.address,
    projectId: "race-proj",
    details: {
      botId: "race-bot",
      projectFingerprint: "aa".repeat(32),
      projectDescription: "Race test",
      revisionHash: "bb".repeat(32),
      changeDescription: null,
      sample: false,
      sourceChainId: 84532,
      reusedProject: null,
    },
  };
  const [c1, c2] = await Promise.all([
    h.callApp({ method: "POST", path: "/v1/actions", session, body: reqBody }),
    h.callApp({ method: "POST", path: "/v1/actions", session, body: reqBody }),
  ]);
  assert.deepEqual([c1.status, c2.status].sort(), [201, 409]);
  const winner = c1.status === 201 ? c1.body : c2.body;

  const rwdId = winner.rewards[0].rewardId;
  await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rwdId}`,
    body: { decision: "hold", reason: "suspicious_pattern" },
  });
  const ap1 = await h.callApp({
    method: "POST",
    path: `/v1/actions/${winner.actionId}/appeal`,
    session,
    body: { rewardId: rwdId, reason: "Legitimate test run." },
  });
  assert.equal(ap1.status, 202);
  const ap2 = await h.callApp({
    method: "POST",
    path: `/v1/actions/${winner.actionId}/appeal`,
    session,
    body: { rewardId: rwdId, reason: "Trying second appeal." },
  });
  assert.equal(ap2.status, 409);
  assert.equal(ap2.body.error.code, "appeal_already_used");

  await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rwdId}`,
    body: { decision: "uphold_appeal" },
  });

  const winTx = randomHex(32);
  h.chain.putTx(winTx, {
    included: true,
    sender: payout.address,
    amount: "0",
    blockHeight: 3200050,
    confirmations: 2,
    finality: "NODE-CLAIMED FINAL",
    commitment: winner.commitment,
    failed: false,
  });
  await h.callApp({
    method: "POST",
    path: `/v1/actions/${winner.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx: winTx },
  });
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const ptx = h.broadcasts.at(-1).tx;
  h.chain.debitBalance(h.signer.address, 2000);
  h.chain.putTx(ptx, {
    included: true,
    sender: h.signer.address,
    to: payout.address,
    amount: "2000",
    blockHeight: 3200055,
    confirmations: 2,
    finality: "NODE-CLAIMED FINAL",
    failed: false,
  });
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });

  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/builders",
    body: {
      builderId,
      payoutWallet: payout.address,
      teamAllowance: { routinePer24h: "2500", seasonTotal: "300000", note: "partial cap test" },
    },
  });

  const a2Body = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: payout.address,
    projectId: "proj-second",
    details: {
      botId: "b2",
      projectFingerprint: "cc".repeat(32),
      projectDescription: "Second project",
      revisionHash: "dd".repeat(32),
      changeDescription: null,
      sample: false,
      sourceChainId: 84532,
      reusedProject: null,
    },
  };
  const partialOffer = await h.callApp({ method: "POST", path: "/v1/actions", session, body: a2Body });
  assert.equal(partialOffer.status, 409);
  assert.equal(partialOffer.body.error.details.availableAmount, "500");

  const partialAccepted = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: { ...a2Body, acceptPartial: "500" },
  });
  assert.equal(partialAccepted.status, 201);
  assert.equal(partialAccepted.body.rewards[0].amount, "500");

  h.chain.setNonce(payout.address, 5);
  h.advance(RESERVATION_TTL_MS + 1000);
  const uncTick = await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  assert.equal(uncTick.body.flaggedUncertainExpiry, 1);
  assert.equal(uncTick.body.expired, 1);
});

async function registerAgent(h, session, payout) {
  const agent = generateTestnetKeypair();
  const ch = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    session,
    body: { purpose: "register_agent", publicKey: agent.publicKeyHex },
  });
  const done = await h.callApp({
    method: "POST",
    path: `/v1/challenges/${ch.body.challengeId}/complete`,
    session,
    body: {
      proofs: [
        { publicKey: payout.publicKeyHex, signature: bytesToHex(signMlDsa87(payout.secretKey, payout.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
        { publicKey: agent.publicKeyHex, signature: bytesToHex(signMlDsa87(agent.secretKey, agent.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)) },
      ],
    },
  });
  assert.equal(done.status, 200);
  return { agent, agentId: done.body.agentId, agentAddress: agent.address };
}

async function submitAnchor(h, session, sender, reg, confirmations = 3) {
  const tx = randomHex(32);
  h.chain.putTx(tx, {
    included: true,
    sender,
    amount: "0",
    blockHeight: 3200010,
    confirmations,
    finality: "NODE-CLAIMED FINAL",
    commitment: reg.body.commitment,
    failed: false,
  });
  return h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
  });
}

test("operator attestation override still holds a milestone when a party is denylisted before payment", async () => {
  const targets = ["agentId", "agentAddress", "builderId", "payoutWallet", "sender"];
  for (const target of targets) {
    const h = createHarness();
    await h.openFundedSeason("500000", "500000");
    const { builderId, payout, session } = await h.provisionAndSignIn("agent-bv");
    const { agent, agentId } = await registerAgent(h, session, payout);
    const projectFp = "77".repeat(32);
    const reg = await h.callApp({
      method: "POST",
      path: "/v1/actions",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: payout.address,
        projectId: `proj-deny-${target}`,
        agentId,
        milestones: ["B3"],
        details: {
          botId: "deny-bot",
          projectFingerprint: projectFp,
          projectDescription: "Denylist milestone project",
          revisionHash: "88".repeat(32),
          changeDescription: null,
          sample: false,
          sourceChainId: 84532,
          reusedProject: null,
        },
      },
    });
    assert.equal(reg.status, 201, target);
    const b3Id = reg.body.rewards.find((r) => r.rule === "B3").rewardId;
    const tx = randomHex(32);
    h.chain.putTx(tx, {
      included: true,
      sender: payout.address,
      amount: "0",
      blockHeight: 3200010,
      confirmations: 105,
      finality: "NODE-CLAIMED FINAL",
      commitment: reg.body.commitment,
      failed: false,
    });
    await h.callApp({
      method: "POST",
      path: `/v1/actions/${reg.body.actionId}/submission`,
      session,
      body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
    });
    const toolActionsHash = "ab".repeat(32);
    const evMsg = canonicalJson({
      domain: "thyreos/rewards/agent-evidence/v1",
      chainId: PINNED_CHAIN_ID,
      app: "agent-bv",
      builderId,
      actionId: reg.body.actionId,
      taskId: reg.body.agentTask.taskId,
      nonce: reg.body.agentTask.nonce,
      tx,
      toolActionsHash,
    });
    const evSig = bytesToHex(signMlDsa87(agent.secretKey, agent.publicKey, evMsg, REWARDS_SIGN_CONTEXT));
    const evRes = await h.callApp({
      method: "POST",
      path: `/v1/actions/${reg.body.actionId}/evidence`,
      session,
      body: {
        agentEvidence: {
          taskId: reg.body.agentTask.taskId,
          nonce: reg.body.agentTask.nonce,
          tx,
          toolActionsHash,
          proof: { publicKey: agent.publicKeyHex, signature: evSig },
        },
        milestoneEvidence: {
          artifactHash: "88".repeat(32),
          demoUrl: "https://example.com/demo",
          changeSummary: "Built working Thyreos Agent BV project.",
          attestationId: null,
        },
      },
    });
    assert.equal(evRes.body.rewards.find((r) => r.rule === "B3").status, "review", target);
    h.advance(REVIEW_HOLD_MS + 1000);
    const approved = await h.callAdmin({
      operatorId: "reviewer-alice",
      method: "POST",
      path: `/v1/admin/reviews/${b3Id}`,
      body: { decision: "approve", operatorAttestationOverride: true, reason: "attestation integration not available" },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "approved", target);

    const denylistTarget = {
      agentId,
      agentAddress: agent.address,
      builderId,
      payoutWallet: payout.address,
      sender: payout.address,
    }[target];
    const denied = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/attestations",
      body: { denylistTarget, denied: true },
    });
    assert.equal(denied.status, 200, JSON.stringify(denied.body));

    const before = h.broadcasts.length;
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const milestoneBroadcasts = h.broadcasts.slice(before).filter((b) => b.to === payout.address && b.amount === "20000");
    assert.equal(milestoneBroadcasts.length, 0, target);
    const status = await h.callAdmin({ method: "GET", path: "/v1/admin/reviews" });
    const held = (status.body.reviews || status.body.rewards || []).find((r) => r.rewardId === b3Id);
    const fresh = await h.signInExisting(payout, "agent-bv");
    const action = await h.callApp({ method: "GET", path: `/v1/actions/${reg.body.actionId}`, session: fresh });
    const reward = action.body.rewards.find((r) => r.rewardId === b3Id);
    assert.equal(reward.status, "held", `${target} ${JSON.stringify(reward)} ${JSON.stringify(held || status.body)}`);
    assert.equal(reward.reason, "attestation_or_denylist_failed", target);
  }
});

test("routine approved rewards are held before payment when builder, payout wallet, or sender is denylisted", async () => {
  for (const target of ["builderId", "payoutWallet", "sender"]) {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    const { builderId, payout, session } = await h.provisionAndSignIn("agent-bv");
    const reg = await h.callApp({
      method: "POST",
      path: "/v1/actions",
      session,
      body: {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        actionType: "stamp",
        sender: payout.address,
        projectId: `proj-routine-${target}`,
        details: {
          botId: "routine-bot",
          projectFingerprint: "11".repeat(32),
          projectDescription: "Routine denylist project",
          revisionHash: "33".repeat(32),
          changeDescription: null,
          sample: false,
          sourceChainId: 84532,
          reusedProject: null,
        },
      },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const sub = await submitAnchor(h, session, payout.address, reg, 3);
    assert.equal(sub.body.rewards[0].status, "approved", JSON.stringify(sub.body));
    const denylistTarget = { builderId, payoutWallet: payout.address, sender: payout.address }[target];
    await h.callAdmin({
      method: "POST",
      path: "/v1/admin/attestations",
      body: { denylistTarget, denied: true },
    });
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    assert.equal(h.broadcasts.length, 0, target);
    const fresh = await h.signInExisting(payout, "agent-bv");
    const action = await h.callApp({ method: "GET", path: `/v1/actions/${reg.body.actionId}`, session: fresh });
    assert.equal(action.body.rewards[0].status, "held", `${target} ${JSON.stringify(action.body.rewards[0])}`);
  }
});

async function milestoneInReview(h, projectId) {
  const { builderId, payout, session } = await h.provisionAndSignIn("agent-bv");
  const { agent, agentId } = await registerAgent(h, session, payout);
  const projectFp = "77".repeat(32);
  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId,
      agentId,
      milestones: ["B3"],
      details: {
        botId: "sec-bot",
        projectFingerprint: projectFp,
        projectDescription: "Security milestone",
        revisionHash: "88".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const b3Id = reg.body.rewards.find((r) => r.rule === "B3").rewardId;
  const tx = randomHex(32);
  h.chain.putTx(tx, {
    included: true,
    sender: payout.address,
    amount: "0",
    blockHeight: 3200010,
    confirmations: 105,
    finality: "NODE-CLAIMED FINAL",
    commitment: reg.body.commitment,
    failed: false,
  });
  await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
  });
  const toolActionsHash = "ab".repeat(32);
  const evMsg = canonicalJson({
    domain: "thyreos/rewards/agent-evidence/v1",
    chainId: PINNED_CHAIN_ID,
    app: "agent-bv",
    builderId,
    actionId: reg.body.actionId,
    taskId: reg.body.agentTask.taskId,
    nonce: reg.body.agentTask.nonce,
    tx,
    toolActionsHash,
  });
  const evSig = bytesToHex(signMlDsa87(agent.secretKey, agent.publicKey, evMsg, REWARDS_SIGN_CONTEXT));
  const evRes = await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/evidence`,
    session,
    body: {
      agentEvidence: {
        taskId: reg.body.agentTask.taskId,
        nonce: reg.body.agentTask.nonce,
        tx,
        toolActionsHash,
        proof: { publicKey: agent.publicKeyHex, signature: evSig },
      },
      milestoneEvidence: {
        artifactHash: "88".repeat(32),
        demoUrl: "https://example.com/demo",
        changeSummary: "Built working Thyreos Agent BV project.",
        attestationId: null,
      },
    },
  });
  assert.equal(evRes.body.rewards.find((r) => r.rule === "B3").status, "review", JSON.stringify(evRes.body));
  h.advance(REVIEW_HOLD_MS + 1000);
  return { builderId, payout, session, agent, agentId, projectFp, reg, b3Id };
}

test("override covers only a missing attestation and records reason plus attestation state", async () => {
  for (const att of [
    { denied: true, revoked: false, expiresAt: "2027-01-15T00:00:00Z" },
    { denied: false, revoked: true, expiresAt: "2027-01-15T00:00:00Z" },
    { denied: false, revoked: false, expiresAt: "2026-12-01T00:00:00Z" },
  ]) {
    const h = createHarness();
    await h.openFundedSeason("500000", "500000");
    const m = await milestoneInReview(h, "proj-att");
    const set = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/attestations",
      body: {
        builderId: m.builderId,
        agentId: m.agentId,
        projectFingerprint: m.projectFp,
        expiresAt: att.expiresAt,
        denied: att.denied,
        revoked: att.revoked,
      },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const approved = await h.callAdmin({
      operatorId: "reviewer-alice",
      method: "POST",
      path: `/v1/admin/reviews/${m.b3Id}`,
      body: { decision: "approve", operatorAttestationOverride: true, reason: "manual check" },
    });
    assert.equal(approved.status, 409, JSON.stringify(approved.body));
  }

  const h = createHarness();
  await h.openFundedSeason("500000", "500000");
  const m = await milestoneInReview(h, "proj-missing-att");
  const noReason = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "POST",
    path: `/v1/admin/reviews/${m.b3Id}`,
    body: { decision: "approve", operatorAttestationOverride: true },
  });
  assert.equal(noReason.status, 400);
  const approved = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "POST",
    path: `/v1/admin/reviews/${m.b3Id}`,
    body: { decision: "approve", operatorAttestationOverride: true, reason: "attestation service unavailable" },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const state = await h.service._loadState();
  const entry = state.auditLog.find((e) => e.action === "review_decision" && e.details.rewardId === m.b3Id && e.details.operatorAttestationOverride === true);
  assert.ok(entry);
  assert.equal(entry.retain, true);
  assert.equal(entry.details.reason, "attestation service unavailable");
  assert.equal(entry.details.attestationState, "missing");
  for (let i = 0; i < 520; i += 1) {
    h.service._audit(state, "system", "noise", { i });
  }
  assert.equal(state.auditLog.some((e) => e === entry || (e.retain === true && e.details.rewardId === m.b3Id)), true);
});

test("approval is refused up front when the party is denylisted or excluded", async () => {
  const h = createHarness();
  await h.openFundedSeason("500000", "500000");
  const m = await milestoneInReview(h, "proj-deny-approve");
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: m.agentId, denied: true },
  });
  const denied = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "POST",
    path: `/v1/admin/reviews/${m.b3Id}`,
    body: { decision: "approve", operatorAttestationOverride: true, reason: "override attempt" },
  });
  assert.equal(denied.status, 409, JSON.stringify(denied.body));

  const h2 = createHarness();
  await h2.openFundedSeason("500000", "500000");
  const m2 = await milestoneInReview(h2, "proj-excluded");
  const excluded = await h2.callAdmin({
    method: "POST",
    path: "/v1/admin/builders",
    body: { builderId: m2.builderId, payoutWallet: m2.payout.address, excluded: true },
  });
  assert.equal(excluded.status, 200, JSON.stringify(excluded.body));
  const refused = await h2.callAdmin({
    operatorId: "reviewer-alice",
    method: "POST",
    path: `/v1/admin/reviews/${m2.b3Id}`,
    body: { decision: "approve", operatorAttestationOverride: true, reason: "override attempt" },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
});

test("session tokens are stored only as hashes and operator credentials are bound to one operator id", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { session } = await h.provisionAndSignIn("agent-bv");
  const listed = await h.service.storage.list("");
  const blob = JSON.stringify(listed);
  assert.equal(blob.includes(session), false);
  const sessionKeys = Object.keys(listed).filter((k) => k.includes(":sessions:"));
  assert.equal(sessionKeys.length, 1);
  assert.match(sessionKeys[0], /sessions:[0-9a-f]{64}$/);

  const wrong = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "GET",
    path: "/v1/admin/status",
    secret: OPERATOR_SECRET,
  });
  assert.equal(wrong.status, 401);
  const unknown = await h.callAdmin({
    operatorId: "someone-else",
    method: "GET",
    path: "/v1/admin/status",
    secret: OPERATOR_SECRET,
  });
  assert.equal(unknown.status, 401);
  const ok = await h.callAdmin({
    operatorId: "reviewer-alice",
    method: "GET",
    path: "/v1/admin/status",
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

async function approvedRoutine(h, projectId) {
  const { payout, session } = await h.provisionAndSignIn("agent-bv");
  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId,
      details: {
        botId: "stall-bot",
        projectFingerprint: "11".repeat(32),
        projectDescription: "Stalled payout",
        revisionHash: "33".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const tx = randomHex(32);
  h.chain.putTx(tx, {
    included: true,
    sender: payout.address,
    amount: "0",
    blockHeight: 3200005,
    confirmations: 3,
    finality: "NODE-CLAIMED FINAL",
    commitment: reg.body.commitment,
    failed: false,
  });
  const sub = await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/submission`,
    session,
    body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx },
  });
  assert.equal(sub.body.rewards[0].status, "approved", JSON.stringify(sub.body));
  return { payout, session, reg, rewardId: reg.body.rewards[0].rewardId };
}

test("stalled paying batches rebroadcast the same tx and release only after a different nonce consumer", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-stall");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  assert.equal(h.broadcasts.length, 1);
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  assert.ok(batch);
  assert.ok(batch.signedTx?.signatureHex);

  const releaseTooSoon = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "stalled" },
  });
  assert.equal(releaseTooSoon.status, 409, JSON.stringify(releaseTooSoon.body));

  h.advance(10_000);
  const rebroadcast = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "rebroadcast", reason: "retry same tx" },
  });
  assert.equal(rebroadcast.status, 200, JSON.stringify(rebroadcast.body));
  assert.equal(h.broadcasts.length, 2);
  assert.equal(h.broadcasts[1].tx, h.broadcasts[0].tx);
  assert.equal(h.broadcasts[1].signatureHex, h.broadcasts[0].signatureHex);

  h.chain.setNonce(h.signer.address, batch.nonce + 1);
  const absentOnly = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "nonce consumed by another tx" },
  });
  assert.equal(absentOnly.status, 409, JSON.stringify(absentOnly.body));

  const otherRecipient = generateTestnetKeypair();
  const otherSigner = createTestnetSigner({ publicKey: otherRecipient.publicKey, secretKey: otherRecipient.secretKey });
  const replacementTx = putReplacement(h, batch, { to: otherSigner.address });
  const released = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "verified replacement", replacementTx },
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const after = await h.service._loadState();
  assert.equal(after.payoutBatches[batch.batchId].status, "released");
  assert.equal(after.rewards[routine.rewardId].status, "approved");
});

test("upheld appeal cannot pay again while an earlier payout tx could still land", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-appeal-pay");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  h.chain.putTx(batch.tx, {
    included: true,
    sender: h.signer.address,
    amount: batch.amount,
    nonce: batch.nonce,
    failed: true,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 5,
  });
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const heldState = await h.service._loadState();
  assert.equal(heldState.rewards[routine.rewardId].status, "held");

  const appeal = await h.callApp({
    method: "POST",
    path: `/v1/actions/${routine.reg.body.actionId}/appeal`,
    session: routine.session,
    body: { rewardId: routine.rewardId, reason: "payout failed" },
  });
  assert.equal(appeal.status, 202, JSON.stringify(appeal.body));
  const uphold = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${routine.rewardId}`,
    body: { decision: "uphold_appeal" },
  });
  assert.equal(uphold.status, 409, JSON.stringify(uphold.body));
});

test("stalled payout classification reads nonce before tx and requires explicit absence", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-race");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  assert.equal(batch.signerAddress, h.signer.address);

  const order = [];
  const origNonce = h.chain.getNonce.bind(h.chain);
  const origTx = h.chain.getTransaction.bind(h.chain);
  h.chain.getNonce = async (addr) => {
    order.push("nonce");
    const info = await origNonce(addr);
    // Payout lands after the nonce read and before the transaction read.
    h.chain.putTx(batch.tx, {
      included: true,
      failed: false,
      finality: "NODE-CLAIMED FINAL",
      confirmations: 4,
    });
    h.chain.setNonce(h.signer.address, batch.nonce + 1);
    return info;
  };
  h.chain.getTransaction = async (tx) => {
    order.push("tx");
    return origTx(tx);
  };
  const release = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "race" },
  });
  assert.deepEqual(order.slice(0, 2), ["nonce", "tx"]);
  assert.equal(release.status, 409, JSON.stringify(release.body));
  const after = await h.service._loadState();
  assert.equal(after.payoutBatches[batch.batchId].status, "paying");
  assert.equal(after.rewards[routine.rewardId].status, "paying");

  h.chain.getNonce = origNonce;
  h.chain.putTx(batch.tx, { included: false, finality: "pending", confirmations: 0 });
  h.chain.getTransaction = async (tx) => {
    const info = await origTx(tx);
    const copy = { ...info, included: false };
    delete copy.includedExplicit;
    return copy;
  };
  h.chain.setNonce(h.signer.address, batch.nonce + 1);
  const missing = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "missing included" },
  });
  assert.equal(missing.status, 409, JSON.stringify(missing.body));

  h.chain.getTransaction = origTx;
  const stored = await h.service._loadState();
  stored.payoutBatches[batch.batchId].signerAddress = "11".repeat(32);
  await h.service._saveState(stored);
  const mismatch = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "signer changed" },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.body));
});

test("rebroadcast refuses pause, denylist, exclusion, and bad attestation", async () => {
  async function stalled() {
    const h = createHarness();
    await h.openFundedSeason("500000", "500000");
    return h;
  }

  {
    const h = await stalled();
    await approvedRoutine(h, "proj-rebroadcast-pause");
    h.setFailNextBroadcastUncertain(true);
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const batch = Object.values((await h.service._loadState()).payoutBatches).find((b) => b.status === "paying");
    await h.callAdmin({ method: "POST", path: "/v1/admin/pause", body: { paused: true, reason: "hold" } });
    const before = h.broadcasts.length;
    const res = await h.callAdmin({
      method: "POST",
      path: `/v1/admin/batches/${batch.batchId}/recover`,
      body: { mode: "rebroadcast", reason: "paused" },
    });
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(h.broadcasts.length, before);
  }

  {
    const h = await stalled();
    const routine = await approvedRoutine(h, "proj-rebroadcast-deny");
    h.setFailNextBroadcastUncertain(true);
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const state = await h.service._loadState();
    const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
    const action = state.actions[routine.reg.body.actionId];
    await h.callAdmin({
      method: "POST",
      path: "/v1/admin/attestations",
      body: { denylistTarget: action.builderId, denied: true },
    });
    const before = h.broadcasts.length;
    const res = await h.callAdmin({
      method: "POST",
      path: `/v1/admin/batches/${batch.batchId}/recover`,
      body: { mode: "rebroadcast", reason: "denylisted" },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(h.broadcasts.length, before);
  }
});

test("operator credential config rejects duplicates, app-secret reuse, and short secrets", async () => {
  const { parseOperatorCredentials } = await import("../src/auth.mjs");
  const a = "a".repeat(32);
  const b = "b".repeat(32);
  const app = "c".repeat(32);
  assert.deepEqual(parseOperatorCredentials(JSON.stringify({ alice: a, bob: b }), { "agent-bv": app }), {
    alice: a,
    bob: b,
  });
  assert.deepEqual(parseOperatorCredentials(JSON.stringify({ alice: a, bob: a })), {});
  assert.deepEqual(parseOperatorCredentials(JSON.stringify({ alice: app }), { "agent-bv": app }), {});
  assert.deepEqual(parseOperatorCredentials(JSON.stringify({ alice: "short" })), {});
  assert.deepEqual(parseOperatorCredentials("{not json"), {});
});

test("rebroadcast refuses an excluded builder and a denied milestone attestation", async () => {
  {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    const routine = await approvedRoutine(h, "proj-rebroadcast-excluded");
    h.setFailNextBroadcastUncertain(true);
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const state = await h.service._loadState();
    const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
    const builderId = state.actions[routine.reg.body.actionId].builderId;
    const excluded = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/builders",
      body: { builderId, payoutWallet: routine.payout.address, excluded: true },
    });
    assert.equal(excluded.status, 200, JSON.stringify(excluded.body));
    const before = h.broadcasts.length;
    const res = await h.callAdmin({
      method: "POST",
      path: `/v1/admin/batches/${batch.batchId}/recover`,
      body: { mode: "rebroadcast", reason: "excluded" },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(h.broadcasts.length, before);
  }

  {
    const h = createHarness();
    await h.openFundedSeason("500000", "500000");
    const m = await milestoneInReview(h, "proj-rebroadcast-att");
    const approved = await h.callAdmin({
      operatorId: "reviewer-alice",
      method: "POST",
      path: `/v1/admin/reviews/${m.b3Id}`,
      body: { decision: "approve", operatorAttestationOverride: true, reason: "missing attestation" },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    h.setFailNextBroadcastUncertain(true);
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const state = await h.service._loadState();
    const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying" && b.rewardIds.includes(m.b3Id));
    assert.ok(batch, JSON.stringify(state.rewards[m.b3Id]));
    await h.callAdmin({
      method: "POST",
      path: "/v1/admin/attestations",
      body: {
        builderId: m.builderId,
        agentId: m.agentId,
        projectFingerprint: m.projectFp,
        expiresAt: "2027-01-15T00:00:00Z",
        denied: true,
        revoked: false,
      },
    });
    const before = h.broadcasts.length;
    const res = await h.callAdmin({
      method: "POST",
      path: `/v1/admin/batches/${batch.batchId}/recover`,
      body: { mode: "rebroadcast", reason: "attestation denied" },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(h.broadcasts.length, before);
  }
});

test("stored session hash is rejected on every session-authenticated path and for idempotency replay", async () => {
  const { sha256Hex } = await import("../src/crypto.mjs");
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");
  const registerKey = "idem-session-hash-register-0001";
  const regBody = {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: payout.address,
    projectId: "proj-session-hash",
    details: {
      botId: "session-bot",
      projectFingerprint: "11".repeat(32),
      projectDescription: "Session hash project",
      revisionHash: "33".repeat(32),
      changeDescription: null,
      sample: false,
      sourceChainId: 84532,
      reusedProject: null,
    },
  };
  const reg = await h.callApp({ method: "POST", path: "/v1/actions", session, body: regBody, idempotencyKey: registerKey });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const actionPath = `/v1/actions/${reg.body.actionId}`;
  const wallet = generateTestnetKeypair();
  const ch = await h.callApp({
    method: "POST",
    path: "/v1/challenges",
    session,
    body: { purpose: "link_wallet", publicKey: wallet.publicKeyHex },
  });
  assert.equal(ch.status, 201, JSON.stringify(ch.body));
  const proofs = [payout, wallet].map((k) => ({
    publicKey: k.publicKeyHex,
    signature: bytesToHex(signMlDsa87(k.secretKey, k.publicKey, ch.body.message, REWARDS_SIGN_CONTEXT)),
  }));

  const listed = await h.service.storage.list("rewards:v2:sessions:");
  const storedKeys = Object.keys(listed);
  assert.equal(storedKeys.length, 1);
  const storedHash = decodeURIComponent(storedKeys[0].slice("rewards:v2:sessions:".length));
  assert.equal(storedHash, sha256Hex(session));

  const requests = [
    { method: "GET", path: "/v1/builder" },
    { method: "GET", path: actionPath },
    { method: "POST", path: "/v1/challenges", body: { purpose: "link_wallet", publicKey: wallet.publicKeyHex } },
    { method: "POST", path: "/v1/challenges", body: { purpose: "register_agent", publicKey: wallet.publicKeyHex } },
    { method: "POST", path: `/v1/challenges/${ch.body.challengeId}/complete`, body: { proofs } },
    { method: "POST", path: "/v1/actions", body: { ...regBody, projectId: "proj-session-hash-2" } },
    {
      method: "POST",
      path: `${actionPath}/submission`,
      body: { networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, tx: randomHex(32) },
    },
    { method: "POST", path: `${actionPath}/evidence`, body: { milestoneEvidence: {} } },
    {
      method: "POST",
      path: `${actionPath}/appeal`,
      body: { rewardId: reg.body.rewards[0].rewardId, reason: "Trying a stored hash." },
    },
  ];
  for (const req of requests) {
    const res = await h.callApp({ ...req, session: storedHash });
    assert.equal(res.status, 401, `${req.method} ${req.path}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, "invalid_session", `${req.method} ${req.path}`);
  }

  const replay = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session: storedHash,
    body: regBody,
    idempotencyKey: registerKey,
  });
  assert.equal(replay.status, 401, JSON.stringify(replay.body));
  assert.equal(replay.body.error.code, "invalid_session");

  // The original token still works, including idempotent replay.
  assert.equal((await h.callApp({ method: "GET", path: "/v1/builder", session })).status, 200);
  assert.equal((await h.callApp({ method: "GET", path: actionPath, session })).status, 200);
  const goodReplay = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: regBody,
    idempotencyKey: registerKey,
  });
  assert.equal(goodReplay.status, 201);
  assert.equal(goodReplay.headers.get("idempotency-replayed"), "true");

  // A legacy plaintext session is migrated on restart and only the original token works.
  const legacy = await h.service._loadState();
  const record = legacy.sessions[storedHash];
  delete legacy.sessions[storedHash];
  legacy.sessions[session] = { ...record, token: session };
  await h.service._saveState(legacy);
  const restarted = new RewardsService({
    storage: h.service.storage,
    chainClient: h.chain,
    signer: h.signer,
    now: h.now,
  });
  const handler = createRewardsHttpHandler({ service: restarted, appSecrets: APP_SECRETS, operatorSecrets: {} });
  async function viaRestart(token) {
    const path = "/v1/builder";
    const ts = String(Math.floor(h.now() / 1000));
    const nonce = randomHex(16);
    const sig = signAppRequest(APP_SECRETS["agent-bv"], {
      app: "agent-bv",
      method: "GET",
      pathAndQuery: path,
      timestamp: ts,
      nonce,
      idempotencyKey: "",
      builderSession: token,
      rawBody: "",
    });
    return handler(new Request(`https://rewards.example${path}`, {
      method: "GET",
      headers: {
        "x-rewards-app": "agent-bv",
        "x-rewards-timestamp": ts,
        "x-rewards-nonce": nonce,
        "x-rewards-signature": sig,
        "x-builder-session": token,
      },
    }));
  }
  assert.equal((await viaRestart(storedHash)).status, 401);
  assert.equal((await viaRestart(session)).status, 200);
});

test("reject, cancel_abuse, and hold refuse a reward whose payout is in flight", async () => {
  for (const decision of ["reject", "cancel_abuse", "hold"]) {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    const routine = await approvedRoutine(h, `proj-inflight-${decision}`);
    h.setFailNextBroadcastUncertain(true);
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const before = await h.service._loadState();
    assert.equal(before.rewards[routine.rewardId].status, "paying", decision);
    const reserved = before.rewards[routine.rewardId].reservedAmount;
    const body = decision === "hold" ? { decision, reason: "hold while paying" } : { decision };
    const res = await h.callAdmin({
      method: "POST",
      path: `/v1/admin/reviews/${routine.rewardId}`,
      body,
    });
    assert.equal(res.status, 409, `${decision} ${JSON.stringify(res.body)}`);
    const after = await h.service._loadState();
    assert.equal(after.rewards[routine.rewardId].status, "paying", decision);
    assert.equal(after.rewards[routine.rewardId].reservedAmount, reserved, decision);
  }
});

test("a landed payout is marked paid and counts even if the reward left paying", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-landed-count");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  state.rewards[routine.rewardId].status = "rejected";
  state.rewards[routine.rewardId].reservedAmount = "0";
  state.rewards[routine.rewardId].reservedMaxFee = "0";
  await h.service._saveState(state);
  h.chain.putTx(batch.tx, {
    included: true,
    failed: false,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
  });
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const after = await h.service._loadState();
  assert.equal(after.rewards[routine.rewardId].status, "paid");
  assert.equal(after.payoutBatches[batch.batchId].status, "paid");
  assert.equal(h.service._countsTowardLimit(after.rewards[routine.rewardId]), true);
});

test("upholding an appeal refuses a restored reward that duplicates a replacement", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");
  const details = {
    botId: "appeal-dup",
    projectFingerprint: "44".repeat(32),
    projectDescription: "Appeal duplicate",
    revisionHash: "55".repeat(32),
    changeDescription: null,
    sample: false,
    sourceChainId: 84532,
    reusedProject: null,
  };
  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-appeal-dup",
      details,
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const rewardId = reg.body.rewards[0].rewardId;
  const cancel = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardId}`,
    body: { decision: "cancel_abuse" },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const appeal = await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/appeal`,
    session,
    body: { rewardId, reason: "not abuse" },
  });
  assert.equal(appeal.status, 202, JSON.stringify(appeal.body));
  const replacement = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-appeal-dup",
      details,
    },
  });
  assert.equal(replacement.status, 201, JSON.stringify(replacement.body));
  const uphold = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardId}`,
    body: { decision: "uphold_appeal" },
  });
  assert.equal(uphold.status, 409, JSON.stringify(uphold.body));
  assert.equal(uphold.body.error?.code || uphold.body.code, "duplicate_action");
  const after = await h.service._loadState();
  assert.equal(after.rewards[rewardId].status, "rejected");
  assert.equal(after.rewards[rewardId].appeal.decision, null);
});

test("raising maxFeePerPayout refuses when the pool cannot cover existing reservations", async () => {
  const h = createHarness();
  await h.openFundedSeason("8000", "2000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");
  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-fee-raise",
      details: {
        botId: "fee-bot",
        projectFingerprint: "66".repeat(32),
        projectDescription: "Fee raise",
        revisionHash: "77".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const raise = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { maxFeePerPayout: "100000" },
  });
  assert.equal(raise.status, 503, JSON.stringify(raise.body));
  const after = await h.service._loadState();
  assert.equal(after.pool.maxFeePerPayout, "0");
});

test("withdrawal check says operators withdraw only while the service is paused", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const open = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/pool/withdrawal-check",
    body: { amount: "1" },
  });
  assert.equal(open.status, 200);
  assert.equal(open.body.servicePaused, false);
  assert.equal(open.body.withdrawOnlyWhilePaused, true);
  assert.match(open.body.note, /only while the service is paused/);
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/pause",
    body: { paused: true, reason: "withdraw" },
  });
  const paused = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/pool/withdrawal-check",
    body: { amount: "1" },
  });
  assert.equal(paused.body.servicePaused, true);
  assert.equal(paused.body.withdrawOnlyWhilePaused, true);
});

test("upholding an appeal refuses a restored reward that would exceed the builder season cap", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { builderId, payout, session } = await h.provisionAndSignIn("agent-bv");
  const reg = await h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId: "proj-appeal-cap",
      details: {
        botId: "appeal-cap",
        projectFingerprint: "12".repeat(32),
        projectDescription: "Appeal cap",
        revisionHash: "34".repeat(32),
        changeDescription: null,
        sample: false,
        sourceChainId: 84532,
        reusedProject: null,
      },
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const rewardId = reg.body.rewards[0].rewardId;
  const cancel = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardId}`,
    body: { decision: "cancel_abuse" },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const appeal = await h.callApp({
    method: "POST",
    path: `/v1/actions/${reg.body.actionId}/appeal`,
    session,
    body: { rewardId, reason: "not abuse" },
  });
  assert.equal(appeal.status, 202, JSON.stringify(appeal.body));
  const lowered = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/builders",
    body: {
      builderId,
      payoutWallet: payout.address,
      teamAllowance: { routinePer24h: "1", seasonTotal: "1", note: "cap" },
    },
  });
  assert.equal(lowered.status, 200, JSON.stringify(lowered.body));
  const uphold = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardId}`,
    body: { decision: "uphold_appeal" },
  });
  assert.equal(uphold.status, 409, JSON.stringify(uphold.body));
  const after = await h.service._loadState();
  assert.equal(after.rewards[rewardId].status, "rejected");
  assert.equal(after.rewards[rewardId].reservedAmount, "0");
});

async function storedMeta(h) {
  const listed = await h.service.storage.list("rewards:v2:");
  return listed["rewards:v2:meta"] || listed[Object.keys(listed).find((k) => k.endsWith(":meta"))];
}

test("failed season updates leave no partial fee, address, or season changes", async () => {
  const h = createHarness();
  await h.openFundedSeason("8000", "2000");
  const routine = await approvedRoutine(h, "proj-fee-partial");
  const before = await h.service._loadState();
  const reserveBefore = before.pool.reserveAddress;
  const seasonBefore = before.season.id;
  const reservedFeeBefore = before.rewards[routine.rewardId].reservedMaxFee;

  h.chain.setBalanceFail(true);
  const failedRead = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { maxFeePerPayout: "100000" },
  });
  assert.equal(failedRead.status, 503, JSON.stringify(failedRead.body));
  const afterFailedRead = await h.service._loadState();
  assert.equal(afterFailedRead.pool.maxFeePerPayout, "0");
  h.chain.setBalanceFail(false);

  const retry = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { maxFeePerPayout: "100000" },
  });
  assert.equal(retry.status, 503, JSON.stringify(retry.body));
  const afterRetry = await h.service._loadState();
  assert.equal(afterRetry.pool.maxFeePerPayout, "0");
  assert.equal(afterRetry.rewards[routine.rewardId].reservedMaxFee, reservedFeeBefore);

  const invalidStatus = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { maxFeePerPayout: "100", status: "invalid" },
  });
  assert.equal(invalidStatus.status, 400, JSON.stringify(invalidStatus.body));
  const afterInvalid = await h.service._loadState();
  assert.equal(afterInvalid.pool.maxFeePerPayout, "0");
  assert.equal(afterInvalid.rewards[routine.rewardId].reservedMaxFee, reservedFeeBefore);

  const otherReserve = "ab".repeat(32);
  const withReserve = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { maxFeePerPayout: "100000", reserveAddress: otherReserve, seasonId: "season_leaked" },
  });
  assert.equal(withReserve.status, 503, JSON.stringify(withReserve.body));
  const afterReserve = await h.service._loadState();
  assert.equal(afterReserve.pool.maxFeePerPayout, "0");
  assert.equal(afterReserve.pool.reserveAddress, reserveBefore);
  assert.equal(afterReserve.season.id, seasonBefore);

  const mismatched = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { maxFeePerPayout: "100000", payoutWalletAddress: otherReserve },
  });
  assert.equal(mismatched.status, 503, JSON.stringify(mismatched.body));
  const afterMismatch = await h.service._loadState();
  assert.equal(afterMismatch.pool.maxFeePerPayout, "0");
  assert.equal(afterMismatch.pool.payoutWalletAddress, before.pool.payoutWalletAddress);
});

test("failed attestation update does not keep a denylist change", async () => {
  const h = createHarness();
  await h.openFundedSeason();
  const res = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: {
      denylistTarget: "builder-partial",
      denied: true,
      builderId: "bld_x",
      agentId: "agt_x",
      projectFingerprint: "not-hex",
      expiresAt: "2026-12-30T00:00:00Z",
    },
  });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  const state = await h.service._loadState();
  assert.equal(state.denylist["builder-partial"], undefined);
});

test("failed rebroadcast keeps its saved audit entry", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-rebroadcast-audit");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  assert.ok(batch);
  const original = h.service.broadcaster.submitTransfer.bind(h.service.broadcaster);
  h.service.broadcaster.submitTransfer = async () => {
    throw Object.assign(new Error("rebroadcast failed"), { code: "broadcast_error" });
  };
  h.advance(10_000);
  const res = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "rebroadcast", reason: "retry" },
  });
  h.service.broadcaster.submitTransfer = original;
  assert.equal(res.status, 503, JSON.stringify(res.body));
  const after = await h.service._loadState();
  assert.ok(after.auditLog.some((e) => e.action === "payout_batch_rebroadcast_failed"));
  const listed = await h.service.storage.list("rewards:v2:");
  const audit = listed["rewards:v2:auditLog"] || Object.values(listed).find((v) => Array.isArray(v) && v.some?.((e) => e.action === "payout_batch_rebroadcast_failed"));
  assert.ok(JSON.stringify(listed).includes("payout_batch_rebroadcast_failed"));
  assert.equal(after.payoutBatches[batch.batchId].status, "paying");
});

test("write-ahead payout record survives a later failure in the same tick", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-writeahead");
  const originalSave = h.service._saveState.bind(h.service);
  let saves = 0;
  h.service._saveState = async (state) => {
    saves += 1;
    const paying = Object.values(state.payoutBatches || {}).some((b) => b.status === "paying");
    if (paying && saves > 1) throw new Error("later save failed");
    return originalSave(state);
  };
  await assert.rejects(() => h.service.tick());
  h.service._saveState = originalSave;
  const after = await h.service._loadState();
  const batch = Object.values(after.payoutBatches).find((b) => b.status === "paying");
  assert.ok(batch, "write-ahead paying batch should remain");
  assert.equal(after.rewards[routine.rewardId].status, "paying");
});

function agentDetails(tag) {
  return {
    botId: tag,
    projectFingerprint: "91".repeat(32),
    projectDescription: "Underlying uniqueness",
    revisionHash: "92".repeat(32),
    changeDescription: "revision",
    sample: false,
    sourceChainId: 84532,
    reusedProject: null,
  };
}

async function registerUnderlying(h, session, payout, projectId, tag) {
  return h.callApp({
    method: "POST",
    path: "/v1/actions",
    session,
    body: {
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      actionType: "stamp",
      sender: payout.address,
      projectId,
      details: agentDetails(tag),
    },
  });
}

test("restored appeal keeps the underlying action unique after a replacement expires or is rejected", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");
  const a = await registerUnderlying(h, session, payout, "proj-abc", "abc");
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const rewardA = a.body.rewards[0].rewardId;
  const cancel = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardA}`,
    body: { decision: "cancel_abuse" },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const appeal = await h.callApp({
    method: "POST",
    path: `/v1/actions/${a.body.actionId}/appeal`,
    session,
    body: { rewardId: rewardA, reason: "not abuse" },
  });
  assert.equal(appeal.status, 202, JSON.stringify(appeal.body));

  const b = await registerUnderlying(h, session, payout, "proj-abc", "abc");
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const rewardB = b.body.rewards[0].rewardId;
  const rejectB = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardB}`,
    body: { decision: "reject", reason: "replacement rejected" },
  });
  assert.equal(rejectB.status, 200, JSON.stringify(rejectB.body));

  const uphold = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardA}`,
    body: { decision: "uphold_appeal" },
  });
  assert.equal(uphold.status, 200, JSON.stringify(uphold.body));
  const restored = await h.service._loadState();
  const key = restored.actions[a.body.actionId].underlyingKey;
  assert.equal(restored.underlyingKeys[key], a.body.actionId);

  const c = await registerUnderlying(h, session, payout, "proj-abc", "abc");
  assert.equal(c.status, 409, JSON.stringify(c.body));
  assert.ok(["duplicate_action", "first_action_in_progress"].includes(c.body.error?.code || c.body.code), JSON.stringify(c.body));

  const stale = await h.service._loadState();
  stale.underlyingKeys[key] = b.body.actionId;
  await h.service._saveState(stale);
  const cAgain = await registerUnderlying(h, session, payout, "proj-abc", "abc");
  assert.equal(cAgain.status, 409, JSON.stringify(cAgain.body));
  const counted = Object.values((await h.service._loadState()).rewards).filter((r) => r.projectId === "proj-abc" && h.service._countsTowardLimit(r));
  assert.equal(counted.length, 1);
});

test("a landed payout rebinds uniqueness indexes to the paid action", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-landed-index");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const action = state.actions[routine.reg.body.actionId];
  state.underlyingKeys[action.underlyingKey] = "act_stale";
  if (action.tx) state.txToAction[`${PINNED_CHAIN_ID}:${action.tx}`] = "act_stale";
  await h.service._saveState(state);
  h.chain.putTx(batch.tx, {
    included: true,
    failed: false,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
  });
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const after = await h.service._loadState();
  assert.equal(after.rewards[routine.rewardId].status, "paid");
  assert.equal(after.underlyingKeys[action.underlyingKey], action.actionId);
  assert.equal(after.txToAction[`${PINNED_CHAIN_ID}:${action.tx}`], action.actionId);
});

test("releasing a stalled batch rebinds uniqueness indexes to the restored action", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-release-index");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const action = state.actions[routine.reg.body.actionId];
  state.underlyingKeys[action.underlyingKey] = "act_stale";
  await h.service._saveState(state);
  h.chain.setNonce(h.signer.address, batch.nonce + 1);
  const otherRecipient = generateTestnetKeypair();
  const otherSigner = createTestnetSigner({ publicKey: otherRecipient.publicKey, secretKey: otherRecipient.secretKey });
  const replacementTx = putReplacement(h, batch, { to: otherSigner.address });
  const released = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/batches/${batch.batchId}/recover`,
    body: { mode: "release", reason: "verified replacement", replacementTx },
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const after = await h.service._loadState();
  assert.equal(after.rewards[routine.rewardId].status, "approved");
  assert.equal(after.underlyingKeys[action.underlyingKey], action.actionId);
});

test("restored repeat reward blocks the same underlying action with duplicate_action", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { payout, session } = await h.provisionAndSignIn("agent-bv");
  const first = await registerUnderlying(h, session, payout, "proj-first-paid", "first");
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const state = await h.service._loadState();
  for (const reward of Object.values(state.rewards)) {
    if (reward.actionId === first.body.actionId) {
      reward.status = "paid";
      reward.reservedAmount = "0";
      reward.reservedMaxFee = "0";
    }
  }
  await h.service._saveState(state);

  const a = await registerUnderlying(h, session, payout, "proj-repeat-abc", "repeat");
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(a.body.rewards[0].rule, "A2", JSON.stringify(a.body.rewards));
  const rewardA = a.body.rewards[0].rewardId;
  assert.equal((await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardA}`,
    body: { decision: "cancel_abuse" },
  })).status, 200);
  assert.equal((await h.callApp({
    method: "POST",
    path: `/v1/actions/${a.body.actionId}/appeal`,
    session,
    body: { rewardId: rewardA, reason: "not abuse" },
  })).status, 202);

  const b = await registerUnderlying(h, session, payout, "proj-repeat-abc", "repeat");
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.equal((await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${b.body.rewards[0].rewardId}`,
    body: { decision: "reject", reason: "replacement rejected" },
  })).status, 200);

  const uphold = await h.callAdmin({
    method: "POST",
    path: `/v1/admin/reviews/${rewardA}`,
    body: { decision: "uphold_appeal" },
  });
  assert.equal(uphold.status, 200, JSON.stringify(uphold.body));
  const c = await registerUnderlying(h, session, payout, "proj-repeat-abc", "repeat");
  assert.equal(c.status, 409, JSON.stringify(c.body));
  assert.equal(c.body.error?.code || c.body.code, "duplicate_action");
});

test("HTTPS rebroadcast sends stored, legacy, and rebuilt stalled payouts unchanged", async () => {
  const { createHttpsSubmitBroadcaster, PINNED_SUBMIT_URL } = await import("../src/broadcaster.mjs");
  for (const mode of ["stored", "legacy", "rebuilt"]) {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    const routine = await approvedRoutine(h, "proj-https-" + mode);
    h.setFailNextBroadcastUncertain(true);
    await h.service.tick();
    let state = await h.service._loadState();
    let batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
    assert.ok(batch);
    const originalTx = batch.tx;
    const originalSig = batch.signedTx.signatureHex;
    if (mode === "legacy") {
      delete batch.signedTx.networkId;
      delete batch.signedTx.chainId;
    } else if (mode === "rebuilt") {
      batch.signedTx = null;
    }
    await h.service._saveState(state);
    h.service._state = null;

    const posts = [];
    h.service.broadcaster = createHttpsSubmitBroadcaster({
      signer: h.signer,
      liveEnabled: true,
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith("/v1/height")) {
          return new Response(JSON.stringify({ networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID, height: 9 }), { status: 200 });
        }
        assert.equal(String(url), PINNED_SUBMIT_URL);
        assert.equal(init.redirect, "manual");
        posts.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ admitted: true, tx: originalTx }), { status: 200 });
      },
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      h.advance(10_000);
      const res = await h.callAdmin({
        method: "POST",
        path: "/v1/admin/batches/" + batch.batchId + "/recover",
        body: { mode: "rebroadcast", reason: "retry stalled payout" },
      });
      assert.equal(res.status, 200, mode + " " + JSON.stringify(res.body));
      assert.equal(res.body.tx, originalTx);
      h.service._state = null;
    }
    assert.equal(posts.length, 2);
    state = await h.service._loadState();
    batch = state.payoutBatches[batch.batchId];
    assert.equal(batch.signedTx.networkId, PINNED_NETWORK_ID);
    assert.equal(batch.signedTx.chainId, PINNED_CHAIN_ID);
    assert.equal(posts[0].to, batch.signedTx.to);
    assert.equal(posts[0].amount, String(batch.signedTx.amount));
    assert.equal(posts[0].nonce, batch.signedTx.nonce);
    assert.equal(posts[0].signature, batch.signedTx.signatureHex);
    assert.equal(posts[0].verifyingKey, batch.signedTx.verifyingKeyHex);
    if (mode !== "rebuilt") assert.equal(posts[0].signature, originalSig);
    assert.deepEqual(posts[1], posts[0]);
    assert.equal(Object.keys(state.payoutBatches).length, 1);
    assert.equal(state.rewards[routine.rewardId].status, "paying");
  }
});

test("rebroadcast refuses stored payouts whose payload or transaction id do not match", async () => {
  const { createHttpsSubmitBroadcaster } = await import("../src/broadcaster.mjs");
  const { computeTransferTxId, hexToBytes } = await import("../src/crypto.mjs");
  const cases = [
    ["other chain", "wrong_network", (b) => {
      b.signedTx.payloadHex = "11".repeat(32) + b.signedTx.payloadHex.slice(64);
      const id = computeTransferTxId(hexToBytes(b.signedTx.payloadHex));
      b.tx = id;
      b.signedTx.tx = id;
    }],
    ["batch tx id", "tx_mismatch", (b) => { b.tx = "22".repeat(32); }],
    ["signed tx id", "tx_mismatch", (b) => { b.signedTx.tx = "33".repeat(32); }],
    ["altered payload", "tx_mismatch", (b) => {
      b.signedTx.payloadHex = b.signedTx.payloadHex.slice(0, 238) +
        (b.signedTx.payloadHex.endsWith("01") ? "02" : "01");
    }],
    ["missing payload", "invalid_state", (b) => { delete b.signedTx.payloadHex; }],
    ["other network id", "wrong_network", (b) => { b.signedTx.networkId = 1; }],
    ["other chain id", "wrong_network", (b) => { b.signedTx.chainId = "44".repeat(32); }],
    ["altered recipient", "tx_mismatch", (b) => { b.signedTx.to = "55".repeat(32); }],
  ];
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-https-refuse");
  h.setFailNextBroadcastUncertain(true);
  await h.service.tick();
  const initial = await h.service._loadState();
  const original = structuredClone(Object.values(initial.payoutBatches).find((b) => b.status === "paying"));
  let connections = 0;
  h.service.broadcaster = createHttpsSubmitBroadcaster({
    liveEnabled: true,
    fetchImpl: async () => {
      connections += 1;
      throw new Error("must not fetch");
    },
  });
  for (const [name, code, mutate] of cases) {
    const state = await h.service._loadState();
    const batch = structuredClone(original);
    delete batch.signedTx.networkId;
    delete batch.signedTx.chainId;
    mutate(batch);
    state.payoutBatches[batch.batchId] = batch;
    await h.service._saveState(state);
    h.advance(10_000);
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "rebroadcast", reason: "retry stalled payout" },
    });
    assert.equal(res.status, 409, name + " " + JSON.stringify(res.body));
    assert.equal(res.body.error?.code, code, name);
    const after = await h.service._loadState();
    assert.deepEqual(after.payoutBatches[batch.batchId].signedTx, batch.signedTx, name);
    assert.equal(after.rewards[routine.rewardId].status, "paying", name);
  }
  assert.equal(connections, 0);
});

test("throttled payout stays paying and retries the same signed transfer later", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-throttle");
  const original = h.service.broadcaster.submitTransfer.bind(h.service.broadcaster);
  let mode = "429";
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    if (mode === "429") {
      throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
    }
    if (mode === "cap") {
      throw Object.assign(new Error("cap"), { code: "submit_capped", retryLater: true, retryAfterMs: 60_000 });
    }
    return { ok: true, tx: signed.tx };
  };
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  let state = await h.service._loadState();
  let batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  assert.ok(batch);
  assert.equal(batch.submitRetryLater, true);
  assert.equal(state.rewards[routine.rewardId].status, "paying");
  const nonceAfter = state.signerNextNonce;
  const sig = batch.signedTx.signatureHex;

  mode = "ok";
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  state = await h.service._loadState();
  assert.equal(state.payoutBatches[batch.batchId].status, "paying");
  assert.equal(h.broadcasts.length, 1);

  h.advance(60_000);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  state = await h.service._loadState();
  assert.equal(h.broadcasts.length, 2);
  assert.equal(h.broadcasts[1].tx, h.broadcasts[0].tx);
  assert.equal(h.broadcasts[1].signatureHex, sig);
  assert.equal(h.broadcasts[1].nonce, h.broadcasts[0].nonce);
  assert.equal(state.signerNextNonce, nonceAfter);
  assert.equal(state.payoutBatches[batch.batchId].submitRetryLater, false);
  h.service.broadcaster.submitTransfer = original;
});

test("release refuses a replacement that is not a confirmed different nonce consumer", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-bad-replacement");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  h.chain.setNonce(h.signer.address, batch.nonce + 1);

  const same = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "same tx", replacementTx: batch.tx },
  });
  assert.equal(same.status, 409, JSON.stringify(same.body));

  const other = "aa".repeat(32);
  h.chain.putTx(other, {
    included: false,
    sender: h.signer.address,
    nonce: batch.nonce,
    finality: "pending",
  });
  const absent = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "absent replacement", replacementTx: other },
  });
  assert.equal(absent.status, 409, JSON.stringify(absent.body));

  h.chain.putTx(other, {
    included: true,
    failed: false,
    sender: "11".repeat(32),
    nonce: batch.nonce,
    finality: "NODE-CLAIMED FINAL",
  });
  const wrongSender = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "wrong sender", replacementTx: other },
  });
  assert.equal(wrongSender.status, 409, JSON.stringify(wrongSender.body));
  const after = await h.service._loadState();
  assert.equal(after.payoutBatches[batch.batchId].status, "paying");
});

test("automatic retry refuses a denylisted party and a stored network mismatch", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-auto-deny");
  const original = h.service.broadcaster.submitTransfer.bind(h.service.broadcaster);
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
  };
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  let state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  assert.equal(batch.submitRetryLater, true);
  const action = state.actions[routine.reg.body.actionId];
  const denied = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: true },
  });
  assert.equal(denied.status, 200, JSON.stringify(denied.body));
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  h.advance(60_000);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  state = await h.service._loadState();
  assert.equal(h.broadcasts.length, 1);
  assert.equal(state.payoutBatches[batch.batchId].status, "paying");
  assert.ok(state.auditLog.some((e) => e.action === "payout_batch_retry_refused"));

  const h2 = createHarness();
  await h2.openFundedSeason("80000", "20000");
  await approvedRoutine(h2, "proj-auto-network");
  h2.service.broadcaster.submitTransfer = async (signed) => {
    h2.broadcasts.push(signed);
    throw Object.assign(new Error("cap"), { code: "submit_capped", retryLater: true, retryAfterMs: 60_000 });
  };
  await h2.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  state = await h2.service._loadState();
  const batch2 = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  batch2.signedTx.chainId = "44".repeat(32);
  await h2.service._saveState(state);
  h2.service.broadcaster.submitTransfer = async (signed) => {
    h2.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  h2.advance(60_000);
  await h2.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  state = await h2.service._loadState();
  assert.equal(h2.broadcasts.length, 1);
  assert.equal(state.payoutBatches[batch2.batchId].signedTx.chainId, "44".repeat(32));
  assert.equal(state.payoutBatches[batch2.batchId].status, "paying");
  h.service.broadcaster.submitTransfer = original;
});

test("replacement proof is bound to payload, block agreement, inclusion, and recipient", async () => {
  async function stalled() {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    await approvedRoutine(h, "proj-proof-" + randomHex(4));
    h.setFailNextBroadcastUncertain(true);
    await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
    const state = await h.service._loadState();
    const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
    return { h, batch };
  }
  const otherKeys = generateTestnetKeypair();
  const other = createTestnetSigner({ publicKey: otherKeys.publicKey, secretKey: otherKeys.secretKey });

  {
    const { h, batch } = await stalled();
    const replacementTx = "cd".repeat(32);
    h.chain.putTx(replacementTx, {
      included: true,
      sender: h.signer.address,
      nonce: batch.nonce,
      finality: "NODE-CLAIMED FINAL",
    });
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "no payload", replacementTx },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  }

  {
    const { h, batch } = await stalled();
    const built = replacementPayload({ sender: h.signer.address, to: other.address, nonce: batch.nonce });
    const wrongId = "ab".repeat(32);
    h.chain.putTx(wrongId, {
      included: true,
      payload: built.payloadHex,
      finality: "NODE-CLAIMED FINAL",
      sender: h.signer.address,
      nonce: batch.nonce,
    });
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "payload id mismatch", replacementTx: wrongId },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  }

  {
    const { h, batch } = await stalled();
    const replacementTx = putReplacement(h, batch, { to: batch.recipient });
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "same recipient", replacementTx },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  }

  {
    const { h, batch } = await stalled();
    const replacementTx = putReplacement(h, batch, { to: other.address, finalityHeight: 200 });
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "block mismatch", replacementTx },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  }

  {
    const { h, batch } = await stalled();
    h.chain.putTx(batch.tx, {
      included: true,
      failed: false,
      finality: "pending",
      confirmations: 1,
    });
    const replacementTx = putReplacement(h, batch, { to: other.address });
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "original included", replacementTx },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    const after = await h.service._loadState();
    assert.equal(after.payoutBatches[batch.batchId].status, "paying");
  }

  {
    const { h, batch } = await stalled();
    const replacementTx = putReplacement(h, batch, { to: other.address });
    const res = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "verified other recipient", replacementTx },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = await h.service._loadState();
    assert.ok(after.auditLog.some((e) => e.action === "payout_batch_released" && e.details?.replacementTx === replacementTx));
  }
});

test("failed on-chain payout stays unrepayable through appeal even with a replacement", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-failed-appeal");
  h.setFailNextBroadcastUncertain(true);
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  h.chain.putTx(batch.tx, {
    included: true,
    sender: h.signer.address,
    amount: batch.amount,
    nonce: batch.nonce,
    failed: true,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 5,
  });
  await h.callAdmin({ method: "POST", path: "/v1/admin/tick", body: {} });
  const held = await h.service._loadState();
  assert.equal(held.rewards[routine.rewardId].status, "held");
  const appeal = await h.callApp({
    method: "POST",
    path: "/v1/actions/" + routine.reg.body.actionId + "/appeal",
    session: routine.session,
    body: { rewardId: routine.rewardId, reason: "payout failed" },
  });
  assert.equal(appeal.status, 202, JSON.stringify(appeal.body));
  const otherKeys = generateTestnetKeypair();
  const other = createTestnetSigner({ publicKey: otherKeys.publicKey, secretKey: otherKeys.secretKey });
  const replacementTx = putReplacement(h, batch, { to: other.address });
  const uphold = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/reviews/" + routine.rewardId,
    body: { decision: "uphold_appeal", replacementTx },
  });
  assert.equal(uphold.status, 409, JSON.stringify(uphold.body));
});

test("several recipients are paid by 10-second follow-up alarms within one regular cycle", async () => {
  const { chooseNextAlarm } = await import("../worker.mjs");
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-pace-a");
  await approvedRoutine(h, "proj-pace-b");
  await approvedRoutine(h, "proj-pace-c");
  const start = h.now();
  const regular = start + 10 * 60 * 1000;
  let tick = await h.service.tick();
  assert.equal(h.broadcasts.length, 1);
  assert.equal(tick.payoutFollowUpAtMs, start + 10_000);
  let schedule = chooseNextAlarm({ nowMs: start, regularAlarmAt: regular, followUpAtMs: tick.payoutFollowUpAtMs });
  assert.equal(schedule.nextAlarmAt, start + 10_000);
  assert.equal(schedule.regularAlarmAt, regular);

  h.advance(10_000);
  tick = await h.service.tick();
  assert.equal(h.broadcasts.length, 2);
  schedule = chooseNextAlarm({ nowMs: h.now(), regularAlarmAt: schedule.regularAlarmAt, followUpAtMs: tick.payoutFollowUpAtMs });
  assert.equal(schedule.nextAlarmAt, start + 20_000);
  assert.equal(schedule.regularAlarmAt, regular);

  h.advance(10_000);
  tick = await h.service.tick();
  assert.equal(h.broadcasts.length, 3);
  assert.equal(tick.payoutFollowUpAtMs, null);
  schedule = chooseNextAlarm({ nowMs: h.now(), regularAlarmAt: schedule.regularAlarmAt, followUpAtMs: tick.payoutFollowUpAtMs });
  assert.equal(schedule.nextAlarmAt, regular);
  assert.ok(h.now() - start < 60_000);
});

test("follow-up alarms are not scheduled for paused, disabled, backoff-only, held, or refused payouts", async () => {
  const paused = createHarness();
  await paused.openFundedSeason("80000", "20000");
  await approvedRoutine(paused, "proj-follow-paused");
  await approvedRoutine(paused, "proj-follow-paused-2");
  await paused.callAdmin({ method: "POST", path: "/v1/admin/pause", body: { paused: true, reason: "hold" } });
  let tick = await paused.service.tick();
  assert.equal(tick.payoutFollowUpAtMs, null);
  assert.equal(paused.broadcasts.length, 0);

  const disabled = createHarness({ broadcasterMode: "disabled" });
  await disabled.openFundedSeason("80000", "20000");
  await approvedRoutine(disabled, "proj-follow-disabled");
  await approvedRoutine(disabled, "proj-follow-disabled-2");
  tick = await disabled.service.tick();
  assert.equal(tick.livePayoutDisabled, true);
  assert.equal(tick.payoutFollowUpAtMs, null);

  const refused = createHarness();
  await refused.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(refused, "proj-follow-refused");
  refused.service.broadcaster.submitTransfer = async (signed) => {
    refused.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
  };
  await refused.service.tick();
  let state = await refused.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const action = state.actions[routine.reg.body.actionId];
  await refused.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: true },
  });
  refused.advance(60_000);
  tick = await refused.service.tick();
  assert.equal(refused.broadcasts.length, 1);
  assert.equal(tick.payoutFollowUpAtMs, null);
  state = await refused.service._loadState();
  assert.equal(state.payoutBatches[batch.batchId].status, "paying");

  const held = createHarness();
  await held.openFundedSeason("80000", "20000");
  tick = await held.service.tick();
  assert.equal(tick.payoutFollowUpAtMs, null);
});

test("refused automatic retry writes one audit entry per refusal state", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-refusal-once");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
  };
  await h.service.tick();
  const state = await h.service._loadState();
  const action = state.actions[routine.reg.body.actionId];
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: true },
  });
  h.advance(60_000);
  await h.service.tick();
  h.advance(10 * 60 * 1000);
  await h.service.tick();
  const after = await h.service._loadState();
  const refusals = after.auditLog.filter((e) => e.action === "payout_batch_retry_refused");
  assert.equal(refusals.length, 1);
});

test("uncertain retry after 429 stops automatic retry and holds later payouts", async () => {
  for (const code of ["submit_uncertain", "submit_timeout"]) {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    await approvedRoutine(h, "proj-uncertain-a-" + code);
    await approvedRoutine(h, "proj-uncertain-b-" + code);
    await approvedRoutine(h, "proj-uncertain-c-" + code);
    let calls = 0;
    h.service.broadcaster.submitTransfer = async (signed) => {
      h.broadcasts.push(signed);
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
      }
      throw Object.assign(new Error("uncertain"), { code });
    };
    let tick = await h.service.tick();
    assert.equal(h.broadcasts.length, 1);
    h.advance(60_000);
    tick = await h.service.tick();
    assert.equal(h.broadcasts.length, 2);
    assert.equal(tick.payoutFollowUpAtMs, null, code);
    const state = await h.service._loadState();
    const batch = Object.values(state.payoutBatches).find((b) => b.nonce === h.broadcasts[0].nonce);
    assert.equal(batch.status, "paying");
    assert.equal(batch.submitRetryLater, false);
    assert.equal(batch.submitUncertain, true);
    h.advance(10_000);
    tick = await h.service.tick();
    assert.equal(h.broadcasts.length, 2, code);
    assert.equal(tick.payoutFollowUpAtMs, null, code);
    const after = await h.service._loadState();
    assert.equal(Object.values(after.rewards).filter((r) => r.status === "approved").length, 2, code);
    assert.equal(Object.values(after.payoutBatches).length, 1, code);
  }
});

test("repeated throttles use growing backoff and stop after the retry cap", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-cap-a");
  await approvedRoutine(h, "proj-cap-b");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
  };
  const start = h.now();
  let tick = await h.service.tick();
  assert.equal(tick.payoutFollowUpAtMs, start + 60_000);
  const waits = [];
  for (let i = 0; i < 5; i += 1) {
    h.advance(tick.payoutFollowUpAtMs - h.now());
    const before = h.now();
    tick = await h.service.tick();
    waits.push(tick.payoutFollowUpAtMs == null ? null : tick.payoutFollowUpAtMs - before);
  }
  assert.deepEqual(waits, [120_000, 240_000, 480_000, 900_000, null]);
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  assert.equal(batch.submitRetryLater, false);
  assert.equal(batch.submitRetryExhausted, true);
  assert.equal(batch.status, "paying");
  assert.equal(Object.values(state.rewards).filter((r) => r.status === "approved").length, 1);
  const failures = state.auditLog.filter((e) => e.action === "payout_batch_retry_failed");
  assert.equal(failures.length, 1);
  h.advance(10 * 60 * 1000);
  tick = await h.service.tick();
  assert.equal(tick.payoutFollowUpAtMs, null);
  assert.equal(h.broadcasts.length, 6);
});

test("refused or unadmitted lower nonce blocks later payouts and higher nonce retries", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const first = await approvedRoutine(h, "proj-order-a");
  await approvedRoutine(h, "proj-order-b");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
  };
  await h.service.tick();
  let state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const action = state.actions[first.reg.body.actionId];
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: true },
  });
  h.advance(60_000);
  let tick = await h.service.tick();
  state = await h.service._loadState();
  assert.equal(h.broadcasts.length, 1);
  assert.equal(Object.values(state.payoutBatches).length, 1);
  assert.equal(Object.values(state.rewards).filter((r) => r.status === "approved").length, 1);
  assert.equal(tick.payoutFollowUpAtMs, null);
  assert.equal(state.payoutBatches[batch.batchId].submitRefused, true);

  h.advance(10_000);
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  const rebroadcast = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "rebroadcast", reason: "retry same tx" },
  });
  assert.equal(rebroadcast.status, 409, JSON.stringify(rebroadcast.body));

  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: false },
  });
  h.advance(10_000);
  const ok = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "rebroadcast", reason: "retry same tx" },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  state = await h.service._loadState();
  assert.equal(state.payoutBatches[batch.batchId].submitAdmitted, true);
  h.advance(10_000);
  await h.service.tick();
  assert.equal(h.broadcasts.length, 3);
});

test("uncertain first submit stops later payouts in the same loop", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-first-uncertain-a");
  await approvedRoutine(h, "proj-first-uncertain-b");
  h.setFailNextBroadcastUncertain(true);
  const tick = await h.service.tick();
  assert.equal(h.broadcasts.length, 1);
  assert.equal(tick.payoutFollowUpAtMs, null);
  const state = await h.service._loadState();
  assert.equal(Object.values(state.payoutBatches).length, 1);
  assert.equal(Object.values(state.rewards).filter((r) => r.status === "approved").length, 1);
});

test("legacy paying batches without admission tracking do not block later payouts", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-legacy-a");
  h.setFailNextBroadcastUncertain(true);
  await h.service.tick();
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  delete batch.admissionTracked;
  delete batch.submitAdmitted;
  delete batch.submitUncertain;
  await h.service._saveState(state);
  await approvedRoutine(h, "proj-legacy-b");
  h.advance(10_000);
  await h.service.tick();
  assert.equal(h.broadcasts.length, 2);
});

test("short Retry-After still waits the 60-second backoff floor", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  await approvedRoutine(h, "proj-backoff-floor");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 1_000 });
  };
  const start = h.now();
  const tick = await h.service.tick();
  assert.equal(tick.payoutFollowUpAtMs, start + 60_000);
});

test("zero-amount anchor id can prove a replacement nonce consumer", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-anchor-proof");
  h.setFailNextBroadcastUncertain(true);
  await h.service.tick();
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const payload = new Uint8Array(120);
  payload.set(hexToBytes(PINNED_CHAIN_ID), 0);
  payload.set(hexToBytes(h.signer.address), 32);
  payload.set(hexToBytes("ab".repeat(32)), 64);
  let n = BigInt(batch.nonce);
  for (let i = 0; i < 8; i += 1) {
    payload[112 + i] = Number(n & 0xffn);
    n >>= 8n;
  }
  const message = new Uint8Array(104);
  message.set(payload.subarray(0, 96), 0);
  message.set(payload.subarray(112, 120), 96);
  const { taggedSha3, bytesToHex: toHex } = await import("../src/crypto.mjs");
  const anchorId = toHex(taggedSha3("l1f/tx-id/v1", message));
  h.chain.putTx(anchorId, {
    included: true,
    failed: false,
    payload: bytesToHex(payload),
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
  });
  const released = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "anchor consumed nonce", replacementTx: anchorId },
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const after = await h.service._loadState();
  assert.equal(after.rewards[routine.rewardId].status, "approved");
});

test("operator consume_nonce signs a reserve transfer once and keeps a denylisted reward held", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const routine = await approvedRoutine(h, "proj-consume");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 60_000 });
  };
  await h.service.tick();
  let state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const action = state.actions[routine.reg.body.actionId];
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: true },
  });

  h.advance(60_000);
  h.service.broadcaster.liveEnabled = false;
  const refusedDisabled = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  assert.equal(refusedDisabled.status, 503, JSON.stringify(refusedDisabled.body));

  h.service.broadcaster.liveEnabled = true;
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  const first = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(h.broadcasts.at(-1).to, h.reserveWallet.address);
  assert.equal(h.broadcasts.at(-1).nonce, batch.nonce);
  const replacementTx = first.body.replacementTx;
  h.advance(10_000);
  const second = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "retry replacement" },
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.replacementTx, replacementTx);
  assert.equal(h.broadcasts.filter((b) => b.tx === replacementTx).length, 1);

  h.advance(10_000);
  const originalRetry = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "rebroadcast", reason: "original" },
  });
  assert.equal(originalRetry.status, 409, JSON.stringify(originalRetry.body));

  const built = replacementPayload({ sender: h.signer.address, to: h.reserveWallet.address, nonce: batch.nonce });
  h.chain.putTx(built.tx, {
    included: true,
    failed: false,
    payload: built.payloadHex,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
  });
  const released = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "replacement landed", replacementTx: built.tx },
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const after = await h.service._loadState();
  assert.equal(after.rewards[routine.rewardId].status, "held");
});

async function stalledDenylistedBatch(h, projectId) {
  const routine = await approvedRoutine(h, projectId);
  h.setFailNextBroadcastUncertain(true);
  await h.service.tick();
  const state = await h.service._loadState();
  const batch = Object.values(state.payoutBatches).find((b) => b.status === "paying");
  const action = state.actions[routine.reg.body.actionId];
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: true },
  });
  h.advance(10_000);
  return { routine, batch, action };
}

test("consume_nonce is refused while paused and when the batch signer differs", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch } = await stalledDenylistedBatch(h, "proj-consume-paused");
  await h.callAdmin({ method: "POST", path: "/v1/admin/pause", body: { paused: true, reason: "hold" } });
  const paused = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "paused" },
  });
  assert.equal(paused.status, 503, JSON.stringify(paused.body));
  assert.equal(paused.body.error.code, "service_paused");
  let state = await h.service._loadState();
  assert.equal(state.payoutBatches[batch.batchId].nonceReplacement, undefined);

  await h.callAdmin({ method: "POST", path: "/v1/admin/pause", body: { paused: false, reason: "resume" } });
  state = await h.service._loadState();
  state.payoutBatches[batch.batchId].signerAddress = "11".repeat(32);
  await h.service._saveState(state);
  const mismatch = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "wrong signer" },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.body));
});

test("consume_nonce retry reuses a stored replacement after the denylist is lifted and rejects a tampered one", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch, action } = await stalledDenylistedBatch(h, "proj-consume-lifted");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("slow"), { code: "rate_limited", retryLater: true, retryAfterMs: 1000 });
  };
  const failed = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  let state = await h.service._loadState();
  const issued = state.payoutBatches[batch.batchId].nonceReplacement;
  assert.equal(issued.admitted, false);
  assert.ok(state.payoutSubmit.backoffUntilMs >= h.now() + 60000);

  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: action.builderId, denied: false },
  });
  h.advance(60000);
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  const retry = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "retry stored replacement" },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.replacementTx, issued.tx);
  assert.equal(h.broadcasts.at(-1).signatureHex, issued.signedTx.signatureHex);

  const before = h.broadcasts.length;
  h.advance(10000);
  const admitted = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "already admitted" },
  });
  assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
  assert.equal(admitted.body.replacementTx, issued.tx);
  assert.equal(h.broadcasts.length, before);

  state = await h.service._loadState();
  state.payoutBatches[batch.batchId].nonceReplacement.admitted = false;
  state.payoutBatches[batch.batchId].nonceReplacement.signedTx.amount = "2";
  await h.service._saveState(state);
  h.advance(10000);
  const tampered = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "tampered" },
  });
  assert.equal(tampered.status, 409, JSON.stringify(tampered.body));
  assert.equal(h.broadcasts.length, before);
});

test("a legacy paying batch with a nonce replacement blocks later nonces until release", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch } = await stalledDenylistedBatch(h, "proj-legacy-consume-a");
  let state = await h.service._loadState();
  const makeLegacy = (stored) => {
    delete stored.admissionTracked;
    delete stored.submitAdmitted;
    delete stored.submitUncertain;
    delete stored.submitRetryLater;
    delete stored.submitRetryExhausted;
    delete stored.submitRefused;
  };
  makeLegacy(state.payoutBatches[batch.batchId]);
  await h.service._saveState(state);

  const beforeRefusal = h.broadcasts.length;
  const refused = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted legacy" },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /legacy original payout/);
  assert.equal(h.broadcasts.length, beforeRefusal);

  state = await h.service._loadState();
  state.payoutBatches[batch.batchId].submitUncertain = true;
  await h.service._saveState(state);
  const consumed = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted legacy unadmitted" },
  });
  assert.equal(consumed.status, 200, JSON.stringify(consumed.body));
  state = await h.service._loadState();
  makeLegacy(state.payoutBatches[batch.batchId]);
  await h.service._saveState(state);
  const before = h.broadcasts.length;
  await approvedRoutine(h, "proj-legacy-consume-b");
  h.advance(10000);
  await h.service.tick();
  assert.equal(h.broadcasts.length, before);

  const built = replacementPayload({ sender: h.signer.address, to: h.reserveWallet.address, nonce: batch.nonce });
  h.chain.putTx(built.tx, {
    included: true,
    failed: false,
    payload: built.payloadHex,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
  });
  const released = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "replacement landed", replacementTx: built.tx },
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  h.advance(10000);
  await h.service.tick();
  assert.equal(h.broadcasts.length, before + 1);
});

test("consume_nonce refuses a missing, invalid, equal, or denylisted operator reserve address", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch } = await stalledDenylistedBatch(h, "proj-reserve-refuse");
  const before = h.broadcasts.length;
  const consume = () => h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  const setReserve = async (value) => {
    const state = await h.service._loadState();
    state.pool.reserveAddress = value;
    await h.service._saveState(state);
  };
  for (const value of [null, "", "not-an-address", "0".repeat(64), h.signer.address, batch.recipient]) {
    await setReserve(value);
    const res = await consume();
    assert.equal(res.status, 409, JSON.stringify({ value, body: res.body }));
    const state = await h.service._loadState();
    assert.equal(state.payoutBatches[batch.batchId].nonceReplacement, undefined);
  }

  await setReserve(h.reserveWallet.address);
  const denied = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: h.reserveWallet.address, denied: true },
  });
  assert.equal(denied.status, 200, JSON.stringify(denied.body));
  const res = await consume();
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(h.broadcasts.length, before);
  assert.equal((await h.service._loadState()).payoutBatches[batch.batchId].nonceReplacement, undefined);

  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: h.reserveWallet.address, denied: false },
  });
  const ok = await consume();
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(h.broadcasts.at(-1).to, h.reserveWallet.address);
  assert.equal(String(h.broadcasts.at(-1).amount), "1");
});

test("consume_nonce refuses retry when the operator reserve changes or is denylisted after issuance", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch, routine } = await stalledDenylistedBatch(h, "proj-reserve-changed");
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("socket reset"), { code: "network_uncertain" });
  };
  const consume = () => h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  const first = await consume();
  assert.equal(first.status, 503, JSON.stringify(first.body));
  let state = await h.service._loadState();
  const issued = structuredClone(state.payoutBatches[batch.batchId].nonceReplacement);
  assert.equal(issued.reserveAddress, h.reserveWallet.address);
  const count = h.broadcasts.length;

  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  const other = generateTestnetKeypair().address;
  const blockedBefore = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { reserveAddress: other },
  });
  assert.equal(blockedBefore.status, 409, JSON.stringify(blockedBefore.body));
  assert.match(blockedBefore.body.error.message, /reserve address cannot change/);

  // Simulate an inconsistent reserve persisted before reserve changes were blocked.
  const stored = await h.service.storage.list("rewards:v2:");
  const writes = {};
  for (const [key, value] of Object.entries(stored)) {
    if (value?.pool && value.pool.reserveAddress === h.reserveWallet.address) {
      value.pool.reserveAddress = other;
      writes[key] = value;
    }
  }
  assert.ok(Object.keys(writes).length > 0);
  await h.service.storage.commit({ puts: writes, deletes: [] });
  h.service._discardCachedState();
  h.advance(10000);
  const changed = await consume();
  assert.equal(changed.status, 409, JSON.stringify(changed.body));
  assert.match(changed.body.error.message, /reserve address (changed|cannot change)/);
  assert.equal(h.broadcasts.length, count);
  state = await h.service._loadState();
  assert.equal(state.payoutBatches[batch.batchId].nonceReplacement.tx, issued.tx);

  state.pool.reserveAddress = h.reserveWallet.address;
  await h.service._saveState(state);
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: h.reserveWallet.address, denied: true },
  });
  const denied = await consume();
  assert.equal(denied.status, 409, JSON.stringify(denied.body));
  assert.equal(h.broadcasts.length, count);
  await h.callAdmin({
    method: "POST",
    path: "/v1/admin/attestations",
    body: { denylistTarget: h.reserveWallet.address, denied: false },
  });

  // A consistently signed transfer to another address is still refused if it differs from the recorded reserve.
  state = await h.service._loadState();
  const wrong = replacementPayload({ sender: h.signer.address, to: other, nonce: batch.nonce });
  const tampered = state.payoutBatches[batch.batchId].nonceReplacement;
  tampered.tx = wrong.tx;
  tampered.signedTx.tx = wrong.tx;
  tampered.signedTx.to = other;
  tampered.signedTx.payloadHex = wrong.payloadHex;
  await h.service._saveState(state);
  const mismatch = await consume();
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.body));
  assert.equal(h.broadcasts.length, count);

  state = await h.service._loadState();
  state.payoutBatches[batch.batchId].nonceReplacement = structuredClone(issued);
  await h.service._saveState(state);
  const retry = await consume();
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.replacementTx, issued.tx);
  assert.equal(h.broadcasts.at(-1).signatureHex, issued.signedTx.signatureHex);

  // Changing the reserve stays blocked after the issued transfer landed, until release.
  h.chain.putTx(issued.tx, {
    included: true,
    failed: false,
    payload: issued.signedTx.payloadHex,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
  });
  h.chain.setBalance(h.signer.address, 19999);
  h.chain.setBalance(h.reserveWallet.address, 80001);
  h.chain.setBalance(other, 80001);
  const blockedChange = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { reserveAddress: other },
  });
  assert.equal(blockedChange.status, 409, JSON.stringify(blockedChange.body));
  state = await h.service._loadState();
  assert.equal(state.pool.reserveAddress, h.reserveWallet.address);

  state.pool.reserveAddress = other;
  await assert.rejects(() => h.service._saveState(state), /reserve address cannot change/);
  h.service._discardCachedState();

  // A missing persisted reserve is restored from the unresolved transfer, not from new environment config.
  state = await h.service._loadState();
  const saved = await h.service.storage.list("rewards:v2:");
  const metaKey = "rewards:v2:meta";
  assert.ok(saved[metaKey]);
  const meta = structuredClone(saved[metaKey]);
  meta.pool.reserveAddress = null;
  await h.service.storage.commit({ puts: { [metaKey]: meta }, deletes: [] });
  h.service.poolAddresses.reserveAddress = other;
  h.service._discardCachedState();
  state = await h.service._loadState();
  assert.equal(state.pool.reserveAddress, h.reserveWallet.address);

  const released = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "replacement landed", replacementTx: issued.tx },
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  state = await h.service._loadState();
  assert.equal(state.rewards[routine.rewardId].status, "held");
  assert.equal(h.service._poolMetrics(state).funded, 100000n);

  const changedAfter = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { reserveAddress: other },
  });
  assert.equal(changedAfter.status, 200, JSON.stringify(changedAfter.body));
  assert.equal((await h.service._loadState()).pool.reserveAddress, other);
});

test("reserve transfer release proof keeps the held reward reserved and counts the moved token once", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch, routine } = await stalledDenylistedBatch(h, "proj-reserve-accounting");
  let state = await h.service._loadState();
  const before = h.service._poolMetrics(state);
  const reserved = state.rewards[routine.rewardId].reservedAmount;

  const consumed = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  assert.equal(consumed.status, 200, JSON.stringify(consumed.body));
  state = await h.service._loadState();
  const issued = state.payoutBatches[batch.batchId].nonceReplacement;
  await h.service._refreshPoolBalancesLocked(state, h.now());
  let metrics = h.service._poolMetrics(state);
  assert.equal(metrics.funded, before.funded);
  assert.equal(metrics.available, before.available);
  assert.equal(metrics.availableHot, before.availableHot - 1n);
  await h.service._saveState(state);

  const prior = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "release", reason: "not yet included", replacementTx: issued.tx },
  });
  assert.equal(prior.status, 409, JSON.stringify(prior.body));

  h.chain.putTx(issued.tx, {
    included: true,
    failed: false,
    payload: issued.signedTx.payloadHex,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
  });
  h.chain.setBalance(h.signer.address, 19999);
  h.chain.setBalance(h.reserveWallet.address, 80001);
  state = await h.service._loadState();
  await h.service._refreshPoolBalancesLocked(state, h.now());
  metrics = h.service._poolMetrics(state);
  assert.equal(metrics.hot, 19999n);
  assert.equal(metrics.reserve, 80001n);
  assert.equal(metrics.funded, before.funded);
  assert.equal(metrics.available, before.available);
  assert.equal(metrics.availableHot, before.availableHot - 1n);
  assert.equal(metrics.seasonFunding, before.seasonFunding);
  await h.service._saveState(state);

  for (let i = 0; i < 2; i += 1) {
    const released = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "release", reason: "replacement landed", replacementTx: issued.tx },
    });
    assert.equal(released.status, i === 0 ? 200 : 409, JSON.stringify(released.body));
    state = await h.service._loadState();
    await h.service._refreshPoolBalancesLocked(state, h.now());
    metrics = h.service._poolMetrics(state);
    assert.equal(metrics.hot, 19999n);
    assert.equal(metrics.reserve, 80001n);
    assert.equal(metrics.funded, before.funded);
    assert.equal(metrics.available, before.available);
    assert.equal(metrics.seasonFunding, before.seasonFunding);
    assert.equal(state.rewards[routine.rewardId].status, "held");
    assert.equal(state.rewards[routine.rewardId].reservedAmount, reserved);
    await h.service._saveState(state);
  }
  const audits = state.auditLog.filter((entry) => JSON.stringify(entry).includes('"payout_batch_released"'));
  assert.equal(audits.length, 1);
  assert.deepEqual(state.payoutBatches[batch.batchId].nonceReplacement.releaseAccounting, {
    replacementTx: issued.tx,
    amount: "1",
    reserveAddress: h.reserveWallet.address,
    destinationIsCurrentReserve: true,
  });
});

test("original payout landing after a reserve transfer is issued is still marked paid", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch, routine } = await stalledDenylistedBatch(h, "proj-reserve-original");
  const consumed = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "denylisted" },
  });
  assert.equal(consumed.status, 200, JSON.stringify(consumed.body));
  h.chain.putTx(batch.tx, {
    included: true,
    failed: false,
    payload: batch.signedTx.payloadHex,
    finality: "NODE-CLAIMED FINAL",
    confirmations: 4,
    blockHeight: 100,
  });
  h.chain.setBalance(h.signer.address, 20000n - BigInt(batch.amount));
  const state = await h.service._loadState();
  await h.service._refreshPoolBalancesLocked(state, h.now());
  assert.equal(state.rewards[routine.rewardId].status, "paid");
  const metrics = h.service._poolMetrics(state);
  assert.equal(metrics.reserve, 80000n);
  assert.equal(metrics.funded, 100000n - BigInt(batch.amount));
  assert.equal(metrics.availableHot, 20000n - BigInt(batch.amount));
});

test("consume_nonce reserves its fee and settles or releases it when the batch resolves", async () => {
  for (const resolution of ["replacement", "original paid", "original failed"]) {
    const h = createHarness();
    await h.openFundedSeason("80000", "20000");
    const { batch, routine } = await stalledDenylistedBatch(h, "proj-consume-fee");
    let state = await h.service._loadState();
    state.pool.maxFeePerPayout = "5";
    for (const r of Object.values(state.rewards)) {
      if (["paying", "approved", "held", "reserved", "pending", "review"].includes(r.status)) r.reservedMaxFee = "5";
    }
    await h.service._saveState(state);
    state = await h.service._loadState();
    await h.service._refreshPoolBalancesLocked(state, h.now());
    const committed = h.service._poolMetrics(state).effectiveTotalOutstanding;
    const reserved = state.rewards[routine.rewardId].reservedAmount;
    assert.ok(committed > 0n);

    // Fully committed pool: the extra consume fee cannot be covered.
    h.chain.setBalance(h.reserveWallet.address, 1);
    h.chain.setBalance(h.signer.address, committed - 1n);
    let signs = 0;
    const signer = h.service.signer;
    h.service.signer = Object.freeze({
      ...signer,
      signTransfer(args) {
        signs += 1;
        return signer.signTransfer(args);
      },
    });
    const consume = () => h.callAdmin({
      method: "POST",
      path: "/v1/admin/batches/" + batch.batchId + "/recover",
      body: { mode: "consume_nonce", reason: "fee test" },
    });
    const before = h.broadcasts.length;
    const refused = await consume();
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "pool_insufficient");
    assert.equal(signs, 0);
    assert.equal(h.broadcasts.length, before);
    assert.equal((await h.service._loadState()).payoutBatches[batch.batchId].nonceReplacement, undefined);

    // Exactly enough for every existing commitment plus the consume fee.
    h.chain.setBalance(h.reserveWallet.address, 1);
    h.chain.setBalance(h.signer.address, committed + 4n);
    const firstSubmit = h.service.broadcaster.submitTransfer.bind(h.service.broadcaster);
    h.service.broadcaster.submitTransfer = async (signed) => {
      h.broadcasts.push(signed);
      throw Object.assign(new Error("socket reset"), { code: "network_uncertain" });
    };
    const uncertain = await consume();
    assert.equal(uncertain.status, 503, JSON.stringify(uncertain.body));
    state = await h.service._loadState();
    const issued = state.payoutBatches[batch.batchId].nonceReplacement;
    assert.equal(issued.reservedFee, "5");
    let metrics = h.service._poolMetrics(state);
    assert.equal(metrics.available, 0n);
    assert.equal(metrics.effectiveTotalOutstanding, committed + 5n);
    const hotBefore = metrics.hot;

    h.service.broadcaster.submitTransfer = firstSubmit;
    h.advance(10000);
    const retry = await consume();
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.replacementTx, issued.tx);
    assert.equal(signs, 1);
    state = await h.service._loadState();
    assert.equal(h.service._poolMetrics(state).effectiveTotalOutstanding, committed + 5n);

    if (resolution === "replacement") {
      h.chain.putTx(issued.tx, {
        included: true,
        failed: false,
        payload: issued.signedTx.payloadHex,
        finality: "pending",
        confirmations: 1,
        blockHeight: 100,
      });
      h.chain.setBalance(h.signer.address, hotBefore - 6n);
      h.chain.setBalance(h.reserveWallet.address, 2);
      state = await h.service._loadState();
      await h.service._refreshPoolBalancesLocked(state, h.now());
      await h.service._saveState(state);
      assert.equal(state.payoutBatches[batch.batchId].nonceReplacement.reservedFee, "5");
      assert.equal(h.service._poolMetrics(state).available, 0n);

      h.chain.putTx(issued.tx, {
        included: true,
        failed: false,
        payload: issued.signedTx.payloadHex,
        finality: "NODE-CLAIMED FINAL",
        confirmations: 4,
        blockHeight: 100,
      });
      const released = await h.callAdmin({
        method: "POST",
        path: "/v1/admin/batches/" + batch.batchId + "/recover",
        body: { mode: "release", reason: "replacement landed", replacementTx: issued.tx },
      });
      assert.equal(released.status, 200, JSON.stringify(released.body));
      state = await h.service._loadState();
      assert.deepEqual(state.payoutBatches[batch.batchId].nonceReplacement.feeSettlement, {
        status: "settled",
        reservedFee: "5",
      });
      assert.equal(state.rewards[routine.rewardId].status, "held");
      assert.equal(state.rewards[routine.rewardId].reservedAmount, reserved);
      metrics = h.service._poolMetrics(state);
      assert.equal(metrics.funded, committed);
      assert.equal(metrics.effectiveTotalOutstanding, committed);
      assert.equal(metrics.available, 0n);
    } else {
      const failed = resolution === "original failed";
      h.chain.putTx(batch.tx, {
        included: true,
        failed,
        payload: batch.signedTx.payloadHex,
        finality: "NODE-CLAIMED FINAL",
        confirmations: 4,
        blockHeight: 100,
      });
      h.chain.setBalance(h.signer.address, hotBefore - (failed ? 5n : BigInt(batch.amount) + 5n));
      state = await h.service._loadState();
      await h.service._refreshPoolBalancesLocked(state, h.now());
      await h.service._saveState(state);
      const feesAfter = h.service._poolMetrics(state).totalOutstandingFees;
      assert.deepEqual(state.payoutBatches[batch.batchId].nonceReplacement.feeSettlement, {
        status: "released",
        reservedFee: "5",
      });
      assert.equal(state.payoutBatches[batch.batchId].status, failed ? "failed" : "paid");
      const expectedFees = Object.values(state.rewards)
        .filter((r) => ["paying", "approved", "held", "reserved", "pending", "review"].includes(r.status))
        .reduce((sum, r) => sum + BigInt(r.reservedMaxFee || "0"), 0n);
      assert.equal(feesAfter, expectedFees);
    }
    assert.equal((await h.service._loadState()).payoutBatches[batch.batchId].nonceReplacement.reservedFee, "0");
    const other = generateTestnetKeypair().address;
    const changed = await h.callAdmin({
      method: "POST",
      path: "/v1/admin/season",
      body: { reserveAddress: other },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
});

test("consume_nonce refuses an admitted original payout but retries an already issued replacement", async () => {
  const h = createHarness();
  await h.openFundedSeason("80000", "20000");
  const { batch } = await stalledDenylistedBatch(h, "proj-consume-admitted");
  const consume = () => h.callAdmin({
    method: "POST",
    path: "/v1/admin/batches/" + batch.batchId + "/recover",
    body: { mode: "consume_nonce", reason: "admitted original" },
  });
  let state = await h.service._loadState();
  state.payoutBatches[batch.batchId].submitAdmitted = true;
  await h.service._saveState(state);
  const before = h.broadcasts.length;
  const refused = await consume();
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /already admitted/);
  assert.equal(h.broadcasts.length, before);
  assert.equal((await h.service._loadState()).payoutBatches[batch.batchId].nonceReplacement, undefined);

  state = await h.service._loadState();
  state.payoutBatches[batch.batchId].submitAdmitted = false;
  await h.service._saveState(state);
  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    throw Object.assign(new Error("socket reset"), { code: "network_uncertain" });
  };
  const issuedAttempt = await consume();
  assert.equal(issuedAttempt.status, 503, JSON.stringify(issuedAttempt.body));
  state = await h.service._loadState();
  const issued = state.payoutBatches[batch.batchId].nonceReplacement;
  state.payoutBatches[batch.batchId].submitAdmitted = true;
  await h.service._saveState(state);

  const same = await h.callAdmin({
    method: "POST",
    path: "/v1/admin/season",
    body: { reserveAddress: h.reserveWallet.address },
  });
  assert.equal(same.status, 200, JSON.stringify(same.body));

  h.service.broadcaster.submitTransfer = async (signed) => {
    h.broadcasts.push(signed);
    return { ok: true, tx: signed.tx };
  };
  h.advance(10000);
  const retry = await consume();
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.replacementTx, issued.tx);
  assert.equal(h.broadcasts.at(-1).signatureHex, issued.signedTx.signatureHex);
});
