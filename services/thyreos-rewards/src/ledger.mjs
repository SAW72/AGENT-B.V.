/**
 * Durable Thyreos testnet rewards ledger and payout state machine.
 * All mutations run inside a single serialized queue so concurrent requests cannot double-reserve,
 * double-pay, or race on nonces. Pool solvency is always read live from /v1/balance on the pinned
 * Thyreos testnet. Fails closed on storage corruption, chain errors, or pause.
 */

import {
  AGENT_BV_SAMPLE_FINGERPRINT,
  AGENT_EVIDENCE_WAIT_MS,
  ALLOWED_AGENT_BV_SOURCE_CHAINS,
  ALLOWED_APPS,
  ALLOWED_MIGRATION_SOURCE_NETWORKS,
  APP_CONFIG,
  CHALLENGE_TTL_MS,
  CLIENT_ID_RE,
  DISCLAIMER,
  MILESTONE_MIN_CONFIRMATIONS,
  NONCE_RETENTION_MS,
  OUTSTANDING_REWARD_STATUSES,
  PINNED_CHAIN_ID,
  TX_ID_DOMAIN,
  PINNED_NETWORK_ID,
  PRIORITY_BUCKET_PERCENT,
  REFUSED_SOURCE_CHAIN_IDS,
  RESERVATION_TTL_MS,
  REVIEW_HOLD_MS,
  REWARD_RULES,
  REWARDS_SIGN_CONTEXT,
  ROLLING_24H_MS,
  ROLLING_30D_MS,
  ROLLING_7D_MS,
  RULES_VERSION,
  SESSION_TTL_MS,
  SHARED_LIMITS,
  REGISTRATION_CHAIN_ATTEMPT_LIMIT,
  REGISTRATION_CHAIN_ATTEMPT_WINDOW_MS,
  REGISTRATION_ATTEMPT_PREFIX,
  REGISTRATION_ATTEMPT_PRUNE_LIMIT,
  TERMINAL_REWARD_STATUSES,
  PAYOUT_SUBMIT_MIN_INTERVAL_MS,
  PAYOUT_SUBMIT_MAX_PER_CYCLE,
  PAYOUT_SUBMIT_BACKOFF_MS,
  PAYOUT_SUBMIT_MAX_THROTTLE_RETRIES,
  PAYOUT_SUBMIT_MAX_BACKOFF_MS,
} from "./constants.mjs";
import {
  bytesToHex,
  canonicalJson,
  computeActionCommitment,
  computeDetailsHash,
  computeTransferTxId,
  taggedSha3,
  deriveThyreosAddress,
  hexToBytes,
  isAllZeroHex,
  normalizeHex,
  randomHex,
  sha256Hex,
  verifyMlDsa87,
} from "./crypto.mjs";
import { BOT_GATE_ACTIONS, computeBotGateCommitment, createRewardsBotGate, pruneExpiredBotReplayRecords } from "./botGateAdapter.mjs";

const LEGACY_STATE_KEY = "rewards_ledger_state_v1";
const RECORD_PREFIX = "rewards:v2:";
const META_KEY = "rewards:v2:meta";

const MAP_COLLECTIONS = [
  "builders",
  "walletToBuilder",
  "agents",
  "challenges",
  "sessions",
  "actions",
  "rewards",
  "txToAction",
  "underlyingKeys",
  "attestations",
  "denylist",
  "payoutBatches",
  "usedNonces",
  "idempotency",
];

function recordKey(collection, id) {
  return RECORD_PREFIX + collection + ":" + encodeURIComponent(id);
}

function decodeRecordId(encoded) {
  return decodeURIComponent(encoded);
}

export class ApiError extends Error {
  constructor(status, code, message, { retryable = false, details = undefined, retryAfterSeconds = undefined } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}


function computeAnchorTxIdFromPayload(payloadBytes) {
  const message = new Uint8Array(104);
  message.set(payloadBytes.subarray(0, 96), 0);
  message.set(payloadBytes.subarray(112, 120), 96);
  return bytesToHex(taggedSha3(TX_ID_DOMAIN, message));
}

function defaultState() {
  return {
    version: 2,
    paused: true,
    pauseReason: "initial_closed_state",
    season: {
      id: "season_01",
      status: "closed",
      openedAt: null,
      closedAt: null,
    },
    pool: {
      reserveAddress: null,
      payoutWalletAddress: null,
      reserveBalance: "0",
      payoutWalletBalance: "0",
      lastRefreshedAt: null,
      maxFeePerPayout: "0",
      seasonFunding: "0",
    },
    apps: {
      "agent-bv": { enabled: true, verifiedNote: "Verified Agent BV Thyreos anchor app" },
      pos: { enabled: false, verifiedNote: null },
      migration: { enabled: false, verifiedNote: null },
    },
    builders: {},
    walletToBuilder: {},
    agents: {},
    challenges: {},
    sessions: {},
    actions: {},
    rewards: {},
    txToAction: {},
    underlyingKeys: {},
    attestations: {},
    denylist: {},
    payoutBatches: {},
    signerNextNonce: 0,
    payoutSubmit: { lastSubmitAtMs: 0, backoffUntilMs: 0 },
    usedNonces: {},
    idempotency: {},
    auditLog: [],
    seq: {
      builder: 0,
      agent: 0,
      challenge: 0,
      action: 0,
      reward: 0,
      task: 0,
      batch: 0,
    },
  };
}

function toBigIntSafe(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return BigInt(v);
  throw new ApiError(400, "invalid_request", "Expected a non-negative integer amount.");
}

function assertAllowedKeys(obj, allowed, label = "body") {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new ApiError(400, "invalid_request", `Expected JSON object for ${label}.`);
  }
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new ApiError(400, "invalid_request", `Unknown or forbidden field: ${k}.`);
    }
  }
}

function assertPinnedNetwork(body) {
  const net = Number(body.networkId);
  const chain = normalizeHex(body.chainId, 32);
  if (net !== PINNED_NETWORK_ID || chain !== PINNED_CHAIN_ID) {
    throw new ApiError(
      400,
      "wrong_network",
      "Only Thyreos testnet (networkId 19741) and its pinned chainId are supported.",
    );
  }
}

function assertClientId(value, field) {
  if (typeof value !== "string" || !CLIENT_ID_RE.test(value)) {
    throw new ApiError(400, "invalid_request", `Invalid ${field}.`);
  }
}

function assertText(value, field, maxLen = 500) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new ApiError(400, "invalid_request", `Invalid ${field}: expected 1 to ${maxLen} characters.`);
  }
}

function normalizeRevisionHash(value) {
  if (typeof value !== "string") return null;
  const clean = value.trim().toLowerCase().replace(/^0x/, "");
  if ((clean.length !== 40 && clean.length !== 64) || /[^0-9a-f]/.test(clean)) {
    return null;
  }
  return clean;
}

export function classifyRewardBucket(app, tier) {
  if (app === "agent-bv" || tier === "agent_evidenced" || tier === "milestone") {
    return "priority70";
  }
  return "other30";
}

export class RewardsService {
  constructor({
    storage,
    chainClient,
    signer = null,
    broadcaster = null,
    poolAddresses = null,
    botGate = null,
    now = () => Date.now(),
  }) {
    this.storage = storage;
    this.chainClient = chainClient;
    this.signer = signer;
    this.broadcaster = broadcaster;
    this.poolAddresses = poolAddresses || {};
    this.botGate =
      botGate && typeof botGate.checkRequest === "function" && typeof botGate.checkStatus === "function"
        ? botGate
        : createRewardsBotGate(botGate || { mode: "off" });
    this.now = now;
    this._queue = Promise.resolve();
    this._inFlightIdem = new Set();
    this._state = null;
  }

  storageCommitIsAtomic() {
    return typeof this.storage.commitIsAtomic === "function" && this.storage.commitIsAtomic() === true;
  }

  assertAtomicStorage() {
    if (this.storageCommitIsAtomic()) return;
    if (this.botGate.mode === "enforce") {
      if (!this._atomicStorageRefusalLogged) {
        this._atomicStorageRefusalLogged = true;
        console.error("thyreos_rewards_atomic_storage_required: enforce mode requires atomic storage commits; refusing to run.");
      }
      throw new ApiError(503, "storage_unavailable", "Enforce mode requires atomic storage commits.", {
        retryable: true,
      });
    }
    if (!this._atomicStorageWarningLogged) {
      this._atomicStorageWarningLogged = true;
      console.error("thyreos_rewards_atomic_storage_unavailable: storage commits are not atomic; continuing because the bot gate is not enforcing.");
    }
  }

  enqueue(fn) {
    const run = this._queue.then(
      () => this._runQueued(fn),
      () => this._runQueued(fn),
    );
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async _runQueued(fn) {
    try {
      this.assertAtomicStorage();
      return await fn();
    } catch (err) {
      // Drop unsaved in-memory mutations. The next load reads storage, which
      // still contains writes that were committed before the error, including
      // write-ahead payout records and the audit entry for a failed rebroadcast.
      this._discardCachedState();
      throw err;
    }
  }

  _discardCachedState() {
    this._state = null;
    this._persisted = null;
    this._legacyPresent = false;
  }

  async _loadState() {
    if (this._state) return this._state;
    try {
      const loaded = await this._readPersistedState();
      this._state = loaded.state;
      this._hashSessionsAtRest(this._state);
      this._persisted = loaded.persisted;
      this._legacyPresent = loaded.legacyPresent;
      if (!this._state.pool.reserveAddress) {
        const pendingReserve = (Object.values(this._state.payoutBatches || {}).find(
          (b) => b.status === "paying" && b.nonceReplacement?.reserveAddress
        ))?.nonceReplacement.reserveAddress;
        if (pendingReserve) {
          this._state.pool.reserveAddress = pendingReserve;
        } else if (this.poolAddresses.reserveAddress) {
          this._state.pool.reserveAddress = normalizeHex(this.poolAddresses.reserveAddress, 32);
        }
      }
      if (!this._state.pool.payoutWalletAddress && this.poolAddresses.payoutWalletAddress) {
        this._state.pool.payoutWalletAddress = normalizeHex(this.poolAddresses.payoutWalletAddress, 32);
      }
      return this._state;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(503, "service_paused", "Durable ledger storage is unavailable or corrupted.", {
        retryable: false,
      });
    }
  }

  async _readPersistedState() {
    if (typeof this.storage.list !== "function") {
      const saved = await this.storage.get(LEGACY_STATE_KEY);
      return {
        state: saved ? saved : defaultState(),
        persisted: new Map(),
        legacyPresent: Boolean(saved),
      };
    }
    const records = await this.storage.list(RECORD_PREFIX);
    const meta = records[META_KEY];
    if (meta) {
      const state = defaultState();
      Object.assign(state, meta);
      for (const name of MAP_COLLECTIONS) state[name] = {};
      for (const [key, value] of Object.entries(records)) {
        if (key === META_KEY) continue;
        const rest = key.slice(RECORD_PREFIX.length);
        const splitAt = rest.indexOf(":");
        if (splitAt < 0) continue;
        const collection = rest.slice(0, splitAt);
        if (!MAP_COLLECTIONS.includes(collection)) continue;
        const id = decodeRecordId(rest.slice(splitAt + 1));
        state[collection][id] = value;
      }
      const persisted = new Map();
      for (const [key, value] of Object.entries(records)) persisted.set(key, JSON.stringify(value));
      const legacy = await this.storage.get(LEGACY_STATE_KEY);
      return { state, persisted, legacyPresent: legacy !== undefined };
    }
    const legacy = await this.storage.get(LEGACY_STATE_KEY);
    if (legacy) {
      return { state: legacy, persisted: new Map(), legacyPresent: true };
    }
    if (Object.keys(records).length > 0) {
      throw new ApiError(503, "service_paused", "Durable ledger storage is unavailable or corrupted.", {
        retryable: false,
      });
    }
    return { state: defaultState(), persisted: new Map(), legacyPresent: false };
  }

  _pruneEphemeral(state) {
    const nowMs = this.now();
    for (const [id, challenge] of Object.entries(state.challenges || {})) {
      if (challenge.expiresAtMs != null && challenge.expiresAtMs <= nowMs) {
        delete state.challenges[id];
      } else if (challenge.targetPublicKey) {
        delete challenge.targetPublicKey;
      }
    }
    for (const [token, session] of Object.entries(state.sessions || {})) {
      if (session.expiresAtMs != null && session.expiresAtMs <= nowMs) {
        delete state.sessions[token];
      }
    }
    for (const [nonceKey, seenAt] of Object.entries(state.usedNonces || {})) {
      if (typeof seenAt === "number" && nowMs - seenAt > NONCE_RETENTION_MS) {
        delete state.usedNonces[nonceKey];
      }
    }
    // Idempotency records stay for the whole open season (API contract).
    // After the season is closed, records created before the close are expired.
    if (state.season?.status === "closed" && state.season.closedAt) {
      const closedAtMs = Date.parse(state.season.closedAt);
      if (Number.isFinite(closedAtMs)) {
        for (const [key, record] of Object.entries(state.idempotency || {})) {
          const createdAtMs = record?.createdAt ? Date.parse(record.createdAt) : NaN;
          if (Number.isFinite(createdAtMs) && createdAtMs <= closedAtMs) {
            delete state.idempotency[key];
          }
        }
      }
    }
    for (const agent of Object.values(state.agents || {})) {
      if (agent && agent.publicKeyHex) delete agent.publicKeyHex;
    }
  }

  _flattenState(state) {
    const meta = {};
    for (const [key, value] of Object.entries(state)) {
      if (MAP_COLLECTIONS.includes(key)) continue;
      meta[key] = value;
    }
    meta.storageLayout = "split-v1";
    const flat = new Map();
    flat.set(META_KEY, meta);
    for (const collection of MAP_COLLECTIONS) {
      const bucket = state[collection] || {};
      for (const [id, value] of Object.entries(bucket)) {
        flat.set(recordKey(collection, id), value);
      }
    }
    return flat;
  }

  _assertReserveAddressUnchanged(state, nextAddress) {
    for (const b of Object.values(state.payoutBatches || {})) {
      const replacement = b.nonceReplacement;
      if (b.status !== "paying" || !replacement) continue;
      const locked = replacement.reserveAddress || state.pool?.reserveAddress;
      if (!locked) {
        if (nextAddress !== state.pool?.reserveAddress) {
          throw new ApiError(409, "invalid_state", "The operator reserve address cannot change while a nonce consumption transfer is unresolved.", { retryable: false });
        }
        continue;
      }
      if (normalizeHex(nextAddress, 32) !== normalizeHex(locked, 32)) {
        throw new ApiError(409, "invalid_state", "The operator reserve address cannot change while a nonce consumption transfer is unresolved.", { retryable: false });
      }
    }
  }

  _finishNonceReplacementFee(batch, status) {
    const replacement = batch.nonceReplacement;
    if (!replacement || replacement.feeSettlement) return;
    const reserved = BigInt(replacement.reservedFee || "0");
    replacement.feeSettlement = {
      status,
      reservedFee: reserved.toString(),
    };
    replacement.reservedFee = "0";
  }

  async _saveState(state, extra = undefined) {
    for (const b of Object.values(state.payoutBatches || {})) {
      if (b.status === "paying" && b.nonceReplacement?.reserveAddress) {
        this._assertReserveAddressUnchanged(state, state.pool?.reserveAddress);
        break;
      }
    }
    this._pruneEphemeral(state);
    this._state = state;
    if (typeof this.storage.list !== "function" || typeof this.storage.commit !== "function") {
      if (extra && extra.puts && Object.keys(extra.puts).length > 0) {
        throw new ApiError(503, "storage_unavailable", "Atomic storage commit is unavailable.", { retryable: true });
      }
      await this.storage.put(LEGACY_STATE_KEY, state);
      return;
    }
    const flat = this._flattenState(state);
    const previous = this._persisted instanceof Map ? this._persisted : new Map();
    const puts = {};
    const deletes = [];
    for (const [key, value] of flat.entries()) {
      const encoded = JSON.stringify(value);
      if (previous.get(key) !== encoded) puts[key] = value;
    }
    for (const key of previous.keys()) {
      if (!flat.has(key)) deletes.push(key);
    }
    if (this._legacyPresent) deletes.push(LEGACY_STATE_KEY);
    if (extra && extra.puts && typeof extra.puts === "object") {
      for (const [key, value] of Object.entries(extra.puts)) puts[key] = value;
    }
    if (Object.keys(puts).length > 0 || deletes.length > 0) {
      try {
        await this.storage.commit({ puts, deletes });
      } catch (err) {
        this._state = null;
        this._persisted = null;
        throw err;
      }
    }
    const next = new Map();
    for (const [key, value] of flat.entries()) next.set(key, JSON.stringify(value));
    this._persisted = next;
    this._legacyPresent = false;
  }

  _audit(state, actor, action, details = {}) {
    state.auditLog.push({
      at: new Date(this.now()).toISOString(),
      actor,
      action,
      details,
    });
    if (state.auditLog.length > 500) {
      const retained = state.auditLog.filter((entry) => entry.retain === true);
      const rest = state.auditLog.filter((entry) => entry.retain !== true);
      state.auditLog = retained.concat(rest.slice(-500));
    }
  }

  _nextId(state, kind, prefix) {
    state.seq[kind] = (state.seq[kind] || 0) + 1;
    return `${prefix}_${String(state.seq[kind]).padStart(6, "0")}`;
  }

  /**
   * Reconcile in-flight ("paying") payout batches against the chain so tokens that have
   * already left the on-chain payout wallet are neither double-counted nor under-counted.
   */
  async _reconcilePayingBatchesLocked(state, nowMs) {
    let reconciledPaid = 0;
    for (const batch of Object.values(state.payoutBatches)) {
      if (batch.status !== "paying") continue;
      try {
        const txInfo = await this.chainClient.getTransaction(batch.tx);
        if (!txInfo.included) {
          batch.onChainDebited = false;
          if (batch.nonceReplacement?.kind === "reserve_transfer") {
            batch.nonceReplacement.onChainDebited = false;
            const replacementInfo = await this.chainClient.getTransaction(batch.nonceReplacement.tx);
            batch.nonceReplacement.onChainDebited = Boolean(replacementInfo.included && !replacementInfo.failed);
          }
          continue;
        }
        this._clearAdmissionBlocks(batch);
        if (txInfo.failed) {
          batch.status = "failed";
          batch.onChainDebited = false;
          this._finishNonceReplacementFee(batch, "released");
          for (const rid of batch.rewardIds) {
            const r = state.rewards[rid];
            if (r && r.status === "paying") {
              r.status = "held";
              r.reason = "payout_tx_failed";
            }
          }
          this._audit(state, "system", "payout_batch_failed", { batchId: batch.batchId, tx: batch.tx });
        } else if (txInfo.finality === "NODE-CLAIMED FINAL") {
          batch.status = "paid";
          batch.onChainDebited = true;
          this._finishNonceReplacementFee(batch, "released");
          batch.paidAt = new Date(nowMs).toISOString();
          for (const rid of batch.rewardIds) {
            const r = state.rewards[rid];
            if (r && r.status !== "paid") {
              r.status = "paid";
              r.payoutTx = batch.tx;
              r.paidAtMs = nowMs;
              r.reason = null;
              r.reservedAmount = "0";
              r.reservedMaxFee = "0";
            }
            if (r) this._rebindUniquenessIndexes(state, r.actionId);
          }
          reconciledPaid += 1;
          this._audit(state, "system", "payout_batch_paid", {
            batchId: batch.batchId,
            tx: batch.tx,
            amount: batch.amount,
            rewardCount: batch.rewardIds.length,
          });
        } else {
          // Included in a block, so tokens have already left the on-chain payout wallet balance,
          // even while awaiting NODE-CLAIMED FINAL.
          batch.onChainDebited = true;
        }
      } catch {
        // Fail closed: keep onChainDebited false so available balance is never overstated.
        batch.onChainDebited = false;
      }
    }
    return reconciledPaid;
  }

  /**
   * Read live on-chain balances for the configured reserve and payout wallets from /v1/balance.
   * Fails closed if addresses are missing or either chain read fails.
   */
  async _refreshPoolBalancesLocked(state, nowMs) {
    const reserveAddr = state.pool.reserveAddress;
    const payoutAddr = state.pool.payoutWalletAddress || this.signer?.address || null;
    if (!reserveAddr || !payoutAddr) {
      throw new ApiError(
        503,
        "pool_insufficient",
        "Pool reserveAddress and payoutWalletAddress must be configured before checking solvency.",
      );
    }
    if (this.signer && payoutAddr !== this.signer.address) {
      throw new ApiError(
        503,
        "service_paused",
        "Configured payoutWalletAddress does not match the active testnet signer address.",
      );
    }

    const reconciledPaid = await this._reconcilePayingBatchesLocked(state, nowMs);

    let reserveBal;
    let hotBal;
    try {
      if (reserveAddr === payoutAddr) {
        const single = await this.chainClient.getBalance(payoutAddr);
        reserveBal = 0n;
        hotBal = single.amount;
      } else {
        let rInfo;
        let hInfo;
        const hasReserveTransfer = Object.values(state.payoutBatches).some(
          (b) => b.status === "paying" && b.nonceReplacement?.kind === "reserve_transfer"
        );
        if (hasReserveTransfer) {
          // Reading the destination first can only undercount if the internal transfer lands between reads.
          rInfo = await this.chainClient.getBalance(reserveAddr);
          hInfo = await this.chainClient.getBalance(payoutAddr);
        } else {
          [rInfo, hInfo] = await Promise.all([
            this.chainClient.getBalance(reserveAddr),
            this.chainClient.getBalance(payoutAddr),
          ]);
        }
        reserveBal = rInfo.amount;
        hotBal = hInfo.amount;
      }
    } catch {
      throw new ApiError(
        503,
        "chain_unavailable",
        "Unable to read live pool wallet balances from Thyreos testnet.",
        { retryable: true },
      );
    }

    state.pool.reserveBalance = reserveBal.toString();
    state.pool.payoutWalletBalance = hotBal.toString();
    state.pool.lastRefreshedAt = new Date(nowMs).toISOString();

    if (state.season.status === "open") {
      const paidThisSeason = Object.values(state.rewards)
        .filter((r) => r.seasonId === state.season.id && r.status === "paid")
        .reduce((sum, r) => sum + BigInt(r.amount), 0n);
      const debitedPayingThisSeason = Object.values(state.rewards)
        .filter((r) => {
          if (r.seasonId !== state.season.id || r.status !== "paying") return false;
          const b = r.payoutBatchId ? state.payoutBatches[r.payoutBatchId] : null;
          return Boolean(b?.onChainDebited);
        })
        .reduce((sum, r) => sum + BigInt(r.amount), 0n);
      const observedTotal = reserveBal + hotBal + paidThisSeason + debitedPayingThisSeason;
      if (observedTotal > BigInt(state.pool.seasonFunding || "0")) {
        state.pool.seasonFunding = observedTotal.toString();
      }
    }

    return { reserveBal, hotBal, reconciledPaid };
  }

  _poolMetrics(state) {
    const reserve = BigInt(state.pool.reserveBalance || "0");
    const hot = BigInt(state.pool.payoutWalletBalance || "0");
    const funded = reserve + hot;

    let totalOutstandingRewards = 0n;
    let totalOutstandingFees = 0n;
    let effectiveOutstandingRewards = 0n;
    let effectiveOutstandingFees = 0n;
    let unDebitedPayingHot = 0n;

    let priority70Used = 0n;
    let other30Used = 0n;

    for (const r of Object.values(state.rewards)) {
      const bucket = classifyRewardBucket(r.app, r.tier);
      if (r.seasonId === state.season.id) {
        if (r.status === "paid") {
          const amt = BigInt(r.amount);
          if (bucket === "priority70") priority70Used += amt;
          else other30Used += amt;
        } else if (OUTSTANDING_REWARD_STATUSES.has(r.status)) {
          const amt = BigInt(r.reservedAmount);
          if (bucket === "priority70") priority70Used += amt;
          else other30Used += amt;
        }
      }

      if (OUTSTANDING_REWARD_STATUSES.has(r.status)) {
        const rAmt = BigInt(r.reservedAmount);
        const rFee = BigInt(r.reservedMaxFee || "0");
        totalOutstandingRewards += rAmt;
        totalOutstandingFees += rFee;

        const batch = r.status === "paying" && r.payoutBatchId ? state.payoutBatches[r.payoutBatchId] : null;
        if (r.status === "paying" && batch?.onChainDebited) {
          // Already deducted from on-chain payoutWalletBalance; do not subtract a second time.
        } else {
          effectiveOutstandingRewards += rAmt;
          effectiveOutstandingFees += rFee;
          if (r.status === "paying") {
            unDebitedPayingHot += rAmt;
          }
        }
      }
    }

    for (const b of Object.values(state.payoutBatches)) {
      const replacement = b.nonceReplacement;
      if (b.status !== "paying" || !replacement) continue;
      const fee = replacement.feeSettlement
        ? 0n
        : BigInt(replacement.reservedFee ?? (replacement.kind === "reserve_transfer" ? state.pool.maxFeePerPayout || "0" : "0"));
      totalOutstandingFees += fee;
      if (!b.onChainDebited && replacement.onChainDebited !== true) {
        // Fee leaves the pool. The 1 token stays inside the pool, but leaves the hot wallet.
        effectiveOutstandingFees += fee;
        unDebitedPayingHot += fee;
        if (replacement.kind === "reserve_transfer") unDebitedPayingHot += 1n;
      }
    }

    const effectiveTotalOutstanding = effectiveOutstandingRewards + effectiveOutstandingFees;
    const available = funded > effectiveTotalOutstanding ? funded - effectiveTotalOutstanding : 0n;
    const availableHot = hot > unDebitedPayingHot ? hot - unDebitedPayingHot : 0n;
    const seasonFunding = BigInt(state.pool.seasonFunding || "0");
    const lowPoolAlert = seasonFunding > 0n && available * 100n < seasonFunding * 20n;

    const priority70Cap = (seasonFunding * PRIORITY_BUCKET_PERCENT) / 100n;
    const other30Cap = seasonFunding - priority70Cap;
    const priority70Remaining = priority70Cap > priority70Used ? priority70Cap - priority70Used : 0n;
    const other30Remaining = other30Cap > other30Used ? other30Cap - other30Used : 0n;

    return {
      reserve,
      hot,
      funded,
      totalOutstandingRewards,
      totalOutstandingFees,
      effectiveOutstandingRewards,
      effectiveOutstandingFees,
      effectiveTotalOutstanding,
      available,
      availableHot,
      seasonFunding,
      lowPoolAlert,
      buckets: {
        priority70: {
          cap: priority70Cap,
          used: priority70Used,
          remaining: priority70Remaining,
        },
        other30: {
          cap: other30Cap,
          used: other30Used,
          remaining: other30Remaining,
        },
      },
    };
  }

  _builderRewards(state, builderId) {
    return Object.values(state.rewards).filter((r) => r.builderId === builderId);
  }

  _countsTowardLimit(reward) {
    return reward.status === "paid" || OUTSTANDING_REWARD_STATUSES.has(reward.status);
  }

  _builderLimits(state, builder) {
    const routinePer24h = builder.teamAllowance?.routinePer24h
      ? BigInt(builder.teamAllowance.routinePer24h)
      : SHARED_LIMITS.routinePer24h;
    const seasonTotal = builder.teamAllowance?.seasonTotal
      ? BigInt(builder.teamAllowance.seasonTotal)
      : SHARED_LIMITS.seasonTotal;
    return { routinePer24h, seasonTotal };
  }


  _otherCountsTowardLimit(reward, excludeRewardId) {
    return reward.rewardId !== excludeRewardId && this._countsTowardLimit(reward);
  }

  _actionStillCounts(state, action, excludeRewardId = null) {
    return Boolean(
      action &&
        action.rewardIds.some((rid) => {
          const r = state.rewards[rid];
          return r && this._otherCountsTowardLimit(r, excludeRewardId);
        }),
    );
  }

  _assertUnderlyingUnique(state, underlyingKey, excludeRewardId = null) {
    // Consult live actions, not only the index. A later registration can overwrite
    // underlyingKeys, and restoring an earlier action must still block duplicates.
    for (const prevAct of Object.values(state.actions)) {
      if (prevAct.underlyingKey !== underlyingKey) continue;
      if (this._actionStillCounts(state, prevAct, excludeRewardId)) {
        throw new ApiError(409, "duplicate_action", "This underlying action is already registered or rewarded.");
      }
    }
  }

  _rebindUniquenessIndexes(state, actionId) {
    const action = state.actions[actionId];
    if (!action) return;
    if (action.underlyingKey) state.underlyingKeys[action.underlyingKey] = action.actionId;
    if (action.tx) state.txToAction[`${PINNED_CHAIN_ID}:${action.tx}`] = action.actionId;
  }

  _assertFirstTimeUnique(state, builder, app, excludeRewardId = null) {
    const cfg = APP_CONFIG[app];
    const otherFirst = Object.values(state.rewards).find(
      (r) =>
        r.builderId === builder.builderId &&
        r.rule === cfg.firstRule &&
        this._otherCountsTowardLimit(r, excludeRewardId),
    );
    if (otherFirst) {
      throw new ApiError(409, "duplicate_action", "This builder already has a first-time reward for this app.");
    }
  }

  _assertMilestoneUniqueAndCapped(state, builder, projectId, rule, al, excludeRewardId = null) {
    if (["B1", "B2", "B3"].includes(rule)) {
      const priorProjectMilestone = Object.values(state.rewards).find(
        (r) =>
          r.builderId === builder.builderId &&
          r.projectId === projectId &&
          ["B1", "B2", "B3"].includes(r.rule) &&
          this._otherCountsTowardLimit(r, excludeRewardId),
      );
      if (priorProjectMilestone) {
        throw new ApiError(409, "duplicate_action", "This project already has a B1 to B3 milestone.");
      }
      if (al.b1ToB3ProjectsRemaining7d <= 0) {
        throw new ApiError(409, "cap_reached", "Weekly B1 to B3 project milestone limit reached.");
      }
    }
    if (rule === "B4") {
      const priorB4Project = Object.values(state.rewards).find(
        (r) =>
          r.builderId === builder.builderId &&
          r.projectId === projectId &&
          r.rule === "B4" &&
          this._otherCountsTowardLimit(r, excludeRewardId),
      );
      if (priorB4Project) {
        throw new ApiError(409, "duplicate_action", "This project already has a B4 milestone.");
      }
      if (al.b4Remaining30d <= 0) {
        throw new ApiError(409, "cap_reached", "30-day B4 milestone limit reached.", {
          details: { limit: "b4Per30d", nextAvailableAt: al.nextB4At },
        });
      }
    }
    if (rule === "B5") {
      const alreadyHasB5 = Object.values(state.rewards).some(
        (r) =>
          r.builderId === builder.builderId &&
          r.rule === "B5" &&
          this._otherCountsTowardLimit(r, excludeRewardId),
      );
      if (alreadyHasB5) {
        throw new ApiError(409, "duplicate_action", "This builder already has a B5 bonus.");
      }
    }
  }

  _assertRoutineLimits(al, routineRuleId, app, amount) {
    const cfg = APP_CONFIG[app];
    if (routineRuleId === cfg.repeatRule && al.repeatRemaining <= 0) {
      throw new ApiError(409, "cap_reached", "Daily repeat count limit reached for this app.", {
        details: {
          limit: routineRuleId,
          nextAvailableAt: al.nextRepeatAt,
        },
      });
    }
    const availableRoutine =
      al.routineRemaining24h < al.seasonRemaining ? al.routineRemaining24h : al.seasonRemaining;
    if (availableRoutine <= 0n || amount > availableRoutine) {
      throw new ApiError(409, "cap_reached", "Builder reward allowance is exhausted.", {
        details: {
          requestedAmount: amount.toString(),
          availableAmount: availableRoutine > 0n ? availableRoutine.toString() : "0",
          limit: al.seasonRemaining === 0n ? "seasonTotal" : "routinePer24h",
          nextAvailableAt: al.nextAvailableAt,
        },
      });
    }
  }

  _assertRestoredRewardFitsLimits(state, reward, nowMs) {
    const builder = state.builders[reward.builderId];
    if (!builder) {
      throw new ApiError(409, "invalid_state", "Builder for this reward is missing.");
    }
    const action = state.actions[reward.actionId];
    const al = this._computeAllowance(state, builder, reward.app, nowMs, reward.rewardId);
    const ruleDef = REWARD_RULES[reward.rule];
    const amount = BigInt(reward.amount);
    if (ruleDef.kind === "routine") {
      if (action?.underlyingKey) {
        this._assertUnderlyingUnique(state, action.underlyingKey, reward.rewardId);
      }
      const cfg = APP_CONFIG[reward.app];
      if (reward.rule === cfg.firstRule) {
        this._assertFirstTimeUnique(state, builder, reward.app, reward.rewardId);
      }
      this._assertRoutineLimits(al, reward.rule, reward.app, amount);
    } else {
      this._assertMilestoneUniqueAndCapped(
        state,
        builder,
        reward.projectId,
        reward.rule,
        al,
        reward.rewardId,
      );
      if (amount > al.seasonRemaining) {
        throw new ApiError(409, "cap_reached", "Restored reward exceeds remaining builder season allowance.", {
          details: {
            requestedAmount: amount.toString(),
            availableAmount: al.seasonRemaining.toString(),
            limit: "seasonTotal",
          },
        });
      }
    }
  }

  _computeAllowance(state, builder, app, nowMs, excludeRewardId = null) {
    const rewards = this._builderRewards(state, builder.builderId).filter(
      (r) => r.rewardId !== excludeRewardId && this._countsTowardLimit(r),
    );
    const limits = this._builderLimits(state, builder);

    let routineUsed24h = 0n;
    let oldestRoutine24h = null;
    let seasonUsed = 0n;
    const cfg = APP_CONFIG[app];
    let firstCount = 0;
    let repeatCount24h = 0;
    let oldestRepeat24h = null;
    const b1ToB3Projects7d = new Map();
    let b4Count30d = 0;
    let oldestB430d = null;

    for (const r of rewards) {
      const amt = BigInt(r.status === "paid" ? r.amount : r.reservedAmount);
      if (r.seasonId === state.season.id) {
        seasonUsed += amt;
      }
      const ruleDef = REWARD_RULES[r.rule];
      if (!ruleDef) continue;

      if (ruleDef.kind === "routine") {
        if (nowMs - r.createdAtMs < ROLLING_24H_MS) {
          routineUsed24h += amt;
          if (oldestRoutine24h === null || r.createdAtMs < oldestRoutine24h) {
            oldestRoutine24h = r.createdAtMs;
          }
        }
        if (r.rule === cfg.firstRule) {
          firstCount += 1;
        }
        if (r.rule === cfg.repeatRule && nowMs - r.createdAtMs < ROLLING_24H_MS) {
          repeatCount24h += 1;
          if (oldestRepeat24h === null || r.createdAtMs < oldestRepeat24h) {
            oldestRepeat24h = r.createdAtMs;
          }
        }
      } else if (["B1", "B2", "B3"].includes(r.rule)) {
        if (nowMs - r.createdAtMs < ROLLING_7D_MS) {
          const prev = b1ToB3Projects7d.get(r.projectId);
          if (prev === undefined || r.createdAtMs < prev) {
            b1ToB3Projects7d.set(r.projectId, r.createdAtMs);
          }
        }
      } else if (r.rule === "B4") {
        if (nowMs - r.createdAtMs < ROLLING_30D_MS) {
          b4Count30d += 1;
          if (oldestB430d === null || r.createdAtMs < oldestB430d) {
            oldestB430d = r.createdAtMs;
          }
        }
      }
    }

    const routineRemaining24h =
      limits.routinePer24h > routineUsed24h ? limits.routinePer24h - routineUsed24h : 0n;
    const seasonRemaining =
      limits.seasonTotal > seasonUsed ? limits.seasonTotal - seasonUsed : 0n;
    const repeatMax = REWARD_RULES[cfg.repeatRule].limit.count;
    const repeatRemaining = Math.max(0, repeatMax - repeatCount24h);
    const firstRemaining = firstCount > 0 ? 0 : 1;
    const b1ToB3Remaining = Math.max(0, SHARED_LIMITS.b1ToB3ProjectsPer7d - b1ToB3Projects7d.size);
    const b4Remaining = Math.max(0, SHARED_LIMITS.b4Per30d - b4Count30d);

    const nextRoutineAt =
      routineRemaining24h === 0n && oldestRoutine24h !== null
        ? new Date(oldestRoutine24h + ROLLING_24H_MS).toISOString()
        : null;
    const nextRepeatAt =
      repeatRemaining === 0 && oldestRepeat24h !== null
        ? new Date(oldestRepeat24h + ROLLING_24H_MS).toISOString()
        : null;
    const nextAvailableAt = nextRoutineAt || nextRepeatAt || null;
    const capReached =
      seasonRemaining === 0n ||
      routineRemaining24h === 0n ||
      (firstRemaining === 0 && repeatRemaining === 0);

    return {
      routineRemaining24h,
      seasonRemaining,
      firstRemaining,
      repeatRemaining,
      b1ToB3ProjectsRemaining7d: b1ToB3Remaining,
      b4Remaining30d: b4Remaining,
      nextRoutineAt,
      nextRepeatAt,
      nextB4At:
        b4Remaining === 0 && oldestB430d !== null
          ? new Date(oldestB430d + ROLLING_30D_MS).toISOString()
          : null,
      nextAvailableAt,
      capReached,
    };
  }


  _hashSessionsAtRest(state) {
    const next = {};
    for (const [key, session] of Object.entries(state.sessions || {})) {
      if (!session || typeof session !== "object") continue;
      const hashed = key.startsWith("sess_") ? sha256Hex(session.token || key) : key;
      const copy = { ...session };
      delete copy.token;
      next[hashed] = copy;
    }
    state.sessions = next;
  }

  _requireSession(state, app, sessionToken) {
    if (!sessionToken) {
      throw new ApiError(401, "invalid_session", "Builder session is required.");
    }
    const sess = state.sessions[sha256Hex(sessionToken)];
    if (!sess || sess.app !== app || sess.expiresAtMs <= this.now()) {
      throw new ApiError(401, "invalid_session", "Builder session missing, expired, or issued to another app.");
    }
    const builder = state.builders[sess.builderId];
    if (!builder) {
      throw new ApiError(401, "invalid_session", "Builder account not found.");
    }
    return { session: sess, builder };
  }

  _deriveActionStatus(state, action) {
    const rewards = action.rewardIds.map((id) => state.rewards[id]).filter(Boolean);
    if (!action.tx) {
      if (rewards.length > 0 && rewards.every((r) => r.status === "expired")) {
        return "expired";
      }
      return "reserved";
    }
    if (rewards.some((r) => !TERMINAL_REWARD_STATUSES.has(r.status))) {
      return "pending";
    }
    const paidCount = rewards.filter((r) => r.status === "paid").length;
    if (paidCount === rewards.length && rewards.length > 0) return "paid";
    if (paidCount > 0) return "partially_paid";
    if (rewards.length > 0 && rewards.every((r) => r.status === "expired")) return "expired";
    return "rejected";
  }

  _formatReward(r) {
    return {
      rewardId: r.rewardId,
      rule: r.rule,
      tier: r.tier,
      amount: r.amount,
      fallbackAmount: r.fallbackAmount,
      status: r.status,
      reason: r.reason ?? null,
      review: r.review
        ? {
            holdUntil: r.review.holdUntil,
            decision: r.review.decision ?? null,
          }
        : null,
      payoutTx: r.payoutTx ?? null,
    };
  }

  _formatAction(state, action, { includeRegistrationFields = false } = {}) {
    const rewards = action.rewardIds.map((id) => this._formatReward(state.rewards[id]));
    const status = this._deriveActionStatus(state, action);
    const out = {
      actionId: action.actionId,
      app: action.app,
      actionType: action.actionType,
      status,
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
      tx: action.tx ?? null,
      payoutWallet: action.payoutWallet,
      createdAt: action.createdAt,
      expiresAt: action.expiresAt,
      rewards,
      paused: state.paused,
      disclaimer: DISCLAIMER,
    };
    if (includeRegistrationFields) {
      out.sender = action.sender;
      out.registeredAfterHeight = action.registeredAfterHeight;
      out.commitment = action.commitment;
      out.bindingRecord = action.bindingRecord;
      out.stamp = action.stamp ?? null;
      out.agentTask = action.agentTask ?? null;
    } else {
      out.verification = action.verification ?? null;
    }
    return out;
  }

  // ---------------- Public App Endpoints ----------------

  _collectPartyKeys(state, { builder = null, action = null, extraKeys = [] } = {}) {
    const out = new Set();
    const add = (raw) => {
      const addr = normalizeHex(raw, 32);
      if (addr && !isAllZeroHex(addr)) out.add(addr);
    };
    for (const k of extraKeys || []) add(k);
    if (action) {
      add(action.sender);
      add(action.payoutWallet);
      add(action.botGateAddress);
      if (Array.isArray(action.proofKeyAddresses)) {
        for (const k of action.proofKeyAddresses) add(k);
      }
      if (action.agentId) {
        const ag = state.agents[action.agentId];
        if (ag) add(ag.agentAddress);
      }
    }
    const resolvedBuilder = builder || (action ? state.builders[action.builderId] : null);
    if (resolvedBuilder) {
      add(resolvedBuilder.payoutWallet);
      if (Array.isArray(resolvedBuilder.wallets)) {
        for (const w of resolvedBuilder.wallets) add(w);
      }
    }
    return [...out];
  }

  _collectAgentKeys(state, { builder = null, action = null, extraAgents = [] } = {}) {
    const out = new Set();
    const add = (raw) => {
      const addr = normalizeHex(raw, 32);
      if (addr && !isAllZeroHex(addr)) out.add(addr);
    };
    for (const k of extraAgents || []) add(k);
    if (action?.agentId) {
      const ag = state.agents[action.agentId];
      if (ag) add(ag.agentAddress);
    }
    return [...out];
  }

  async _enforceBotGateRequest(state, {
    candidateAddresses,
    agentAddresses = [],
    requestAgentAddress = null,
    botGate,
    expectedAction,
    app,
    body,
    pathParams = {},
    challengeMessage,
    nowMs,
    actor,
    context,
    deferConsume = false,
  }) {
    let res;
    try {
      const expectedCommitment = computeBotGateCommitment({
        app,
        action: expectedAction,
        pathParams,
        body,
        ...(challengeMessage === undefined ? {} : { challengeMessage }),
      });
      res = await this.botGate.checkRequest({
        candidateAddresses,
        agentAddresses,
        requestAgentAddress,
        botGate,
        expectedAction,
        expectedCommitment,
        nowMs,
        deferConsume,
      });
    } catch (err) {
      if (err && typeof err.status === "number") {
        throw new ApiError(err.status, err.code || "invalid_request", err.message);
      }
      throw err;
    }
    if (res.observedFailure) {
      this._audit(state, actor || "system", "bot_gate_observe_failed", {
        context,
        expectedAction,
        code: res.observedFailure.code,
        reason: res.observedFailure.reason,
        matchedKeys: res.observedFailure.matchedKeys || [],
      });
      return res;
    }
    if (!res.ok) {
      if (res.unconfigured) {
        throw new ApiError(503, "bot_gate_unconfigured", res.reason, { retryable: false });
      }
      if (res.code === "signing_key_refused") {
        throw new ApiError(400, "signing_key_refused", res.reason);
      }
      throw new ApiError(403, "bot_gate_denied", res.reason, {
        details: { gateCode: res.code },
      });
    }
    return res;
  }

  async _checkBotGateStatus(state, { candidateAddresses, nowMs, actor, context, details = {} }) {
    const res = await this.botGate.checkStatus({
      candidateAddresses,
      nowMs,
    });
    if (res.observedFailure) {
      this._audit(state, actor || "system", "bot_gate_observe_failed", {
        context,
        ...details,
        code: res.observedFailure.code,
        reason: res.observedFailure.reason,
        matchedKeys: res.observedFailure.matchedKeys || [],
      });
      return { ok: true, observed: true, matchedKeys: res.matchedKeys || [] };
    }
    return res;
  }

  async _checkBatchBotGateStatus(state, batch, nowMs, context) {
    const keys = new Set();
    const rec = normalizeHex(batch.recipient, 32);
    if (rec && !isAllZeroHex(rec)) keys.add(rec);
    for (const rid of batch.rewardIds || []) {
      const reward = state.rewards[rid];
      const action = reward ? state.actions[reward.actionId] : null;
      if (action) {
        for (const k of this._collectPartyKeys(state, { action })) keys.add(k);
      }
    }
    return this._checkBotGateStatus(state, {
      candidateAddresses: [...keys],
      nowMs,
      actor: "system",
      context,
      details: { batchId: batch.batchId, tx: batch.tx },
    });
  }

  async getRules() {
    return this.enqueue(async () => {
      const state = await this._loadState();
      const rewards = Object.values(REWARD_RULES).map((r) => {
        if (r.kind === "routine") {
          return {
            rule: r.rule,
            manual: r.manual.toString(),
            agent: r.agent.toString(),
            limit: r.limit,
          };
        }
        return {
          rule: r.rule,
          amount: r.amount.toString(),
          limit: r.limit,
        };
      });
      return {
        rulesVersion: RULES_VERSION,
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        season: { id: state.season.id, status: state.season.status },
        paused: state.paused,
        apps: ALLOWED_APPS.map((a) => ({ app: a, enabled: Boolean(state.apps[a]?.enabled) })),
        rewards,
        limits: {
          routinePer24h: SHARED_LIMITS.routinePer24h.toString(),
          b1ToB3ProjectsPer7d: SHARED_LIMITS.b1ToB3ProjectsPer7d,
          b4Per30d: SHARED_LIMITS.b4Per30d,
          seasonTotal: SHARED_LIMITS.seasonTotal.toString(),
          linkedWallets: SHARED_LIMITS.linkedWallets,
          globalPayoutApprovalsPer24h: SHARED_LIMITS.globalPayoutApprovalsPer24h.toString(),
        },
        disclaimer: DISCLAIMER,
      };
    });
  }

  async createChallenge({ app, sessionToken, body, idempotency = null }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["purpose", "publicKey", "botGate"]), "challenge");
      const purpose = body.purpose;
      if (!["session", "link_wallet", "register_agent"].includes(purpose)) {
        throw new ApiError(400, "invalid_request", "Invalid challenge purpose.");
      }
      const pkHex = normalizeHex(body.publicKey, 2592);
      if (!pkHex) {
        throw new ApiError(400, "invalid_request", "publicKey must be a 2592-byte ML-DSA-87 hex key.");
      }
      const targetAddress = deriveThyreosAddress(pkHex);
      const state = await this._loadState();
      const nowMs = this.now();

      let builder = null;
      if (purpose === "session") {
        const builderId = state.walletToBuilder[targetAddress];
        builder = builderId ? state.builders[builderId] : null;
        if (!builder || builder.payoutWallet !== targetAddress) {
          throw new ApiError(
            401,
            "invalid_proof",
            "Only a provisioned persistent payout wallet can start a session.",
          );
        }
        if (builder.excluded) {
          throw new ApiError(403, "builder_excluded", "Builder account is excluded from rewards.");
        }
      } else {
        ({ builder } = this._requireSession(state, app, sessionToken));
        if (builder.excluded) {
          throw new ApiError(403, "builder_excluded", "Builder account is excluded from rewards.");
        }
        if (purpose === "link_wallet") {
          const existingOwner = state.walletToBuilder[targetAddress];
          if (existingOwner && existingOwner !== builder.builderId) {
            throw new ApiError(409, "link_conflict", "Wallet is already linked to another builder.");
          }
          if (!builder.wallets.includes(targetAddress) && builder.wallets.length >= SHARED_LIMITS.linkedWallets) {
            throw new ApiError(409, "wallet_limit_reached", "Builder already has 3 linked wallets.");
          }
        } else if (purpose === "register_agent") {
          if (builder.wallets.includes(targetAddress) || state.walletToBuilder[targetAddress]) {
            throw new ApiError(409, "link_conflict", "Agent key must be separate from wallet keys.");
          }
          const dupAgent = Object.values(state.agents).find((a) => a.agentAddress === targetAddress);
          if (dupAgent) {
            throw new ApiError(409, "link_conflict", "Agent key is already registered.");
          }
        }
      }

      const createGateRes = await this._enforceBotGateRequest(state, {
        candidateAddresses: this._collectPartyKeys(state, { builder, extraKeys: [targetAddress] }),
        agentAddresses: this._collectAgentKeys(state, {
          builder,
          extraAgents: purpose === "register_agent" ? [targetAddress] : [],
        }),
        requestAgentAddress: purpose === "register_agent" ? targetAddress : null,
        botGate: body.botGate,
        expectedAction: BOT_GATE_ACTIONS.challengeCreate,
        app,
        body,
        pathParams: {},
        nowMs,
        actor: builder.builderId,
        context: "create_challenge",
        deferConsume: true,
      });

      const challengeId = this._nextId(state, "challenge", "ch");
      const expiresAtMs = nowMs + CHALLENGE_TTL_MS;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const messageObj = {
        domain: `thyreos/rewards/${purpose}/v1`,
        purpose,
        challengeId,
        nonce: randomHex(32),
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        app,
        builderId: builder.builderId,
        payoutWallet: builder.payoutWallet,
        targetAddress,
        expiresAt,
      };
      const message = canonicalJson(messageObj);
      state.challenges[challengeId] = {
        challengeId,
        purpose,
        app,
        builderId: builder.builderId,
        payoutWallet: builder.payoutWallet,
        targetAddress,
        message,
        expiresAtMs,
        expiresAt,
        used: false,
      };
      const result = {
        status: 201,
        body: {
          challengeId,
          message,
          context: REWARDS_SIGN_CONTEXT,
          expiresAt,
        },
      };
      await this._rememberIdempotentReply(state, idempotency, result);
      await this._saveStateWithDeferredProof(state, createGateRes);
      return result;
    });
  }

  async completeChallenge({ app, sessionToken, challengeId, body, idempotency = null }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["proofs", "botGate"]), "challenge completion");
      if (!Array.isArray(body.proofs) || body.proofs.length === 0 || body.proofs.length > 2) {
        throw new ApiError(400, "invalid_request", "proofs must be a non-empty array of signature proofs.");
      }
      const state = await this._loadState();
      const ch = state.challenges[challengeId];
      if (!ch || ch.app !== app) {
        throw new ApiError(404, "not_found", "Challenge not found.");
      }
      if (ch.used) {
        throw new ApiError(409, "invalid_state", "Challenge was already completed.");
      }
      const nowMs = this.now();
      if (nowMs > ch.expiresAtMs) {
        throw new ApiError(410, "expired", "Challenge expired.");
      }

      const builder = state.builders[ch.builderId];
      if (!builder) throw new ApiError(404, "not_found", "Builder not found.");
      if (ch.purpose !== "session") {
        const { builder: sessBuilder } = this._requireSession(state, app, sessionToken);
        if (sessBuilder.builderId !== ch.builderId) {
          throw new ApiError(404, "not_found", "Challenge not found.");
        }
      }

      const verifiedAddresses = new Set();
      for (const proof of body.proofs) {
        assertAllowedKeys(proof, new Set(["publicKey", "signature"]), "proof");
        const pkHex = normalizeHex(proof.publicKey, 2592);
        const sigHex = normalizeHex(proof.signature, 4627);
        if (!pkHex || !sigHex) {
          throw new ApiError(401, "invalid_proof", "Malformed ML-DSA-87 publicKey or signature.");
        }
        const ok = verifyMlDsa87(pkHex, ch.message, sigHex, REWARDS_SIGN_CONTEXT);
        if (!ok) {
          throw new ApiError(401, "invalid_proof", "ML-DSA-87 signature verification failed.");
        }
        verifiedAddresses.add(deriveThyreosAddress(pkHex));
      }

      if (!verifiedAddresses.has(ch.payoutWallet)) {
        throw new ApiError(401, "invalid_proof", "Persistent payout wallet signature is required.");
      }
      if (ch.purpose !== "session" && !verifiedAddresses.has(ch.targetAddress)) {
        throw new ApiError(401, "invalid_proof", "Target wallet or agent signature is required.");
      }

      const completeGateRes = await this._enforceBotGateRequest(state, {
        candidateAddresses: this._collectPartyKeys(state, {
          builder,
          extraKeys: [...verifiedAddresses, ch.targetAddress, ch.payoutWallet],
        }),
        agentAddresses: this._collectAgentKeys(state, {
          builder,
          extraAgents: ch.purpose === "register_agent" ? [ch.targetAddress] : [],
        }),
        requestAgentAddress: ch.purpose === "register_agent" ? ch.targetAddress : null,
        botGate: body.botGate,
        expectedAction: BOT_GATE_ACTIONS.challengeComplete,
        app,
        body,
        pathParams: { challengeId },
        challengeMessage: ch.message,
        nowMs,
        actor: builder.builderId,
        context: "complete_challenge",
        deferConsume: true,
      });

      if (ch.purpose === "link_wallet") {
        const existingOwner = state.walletToBuilder[ch.targetAddress];
        if (existingOwner && existingOwner !== builder.builderId) {
          throw new ApiError(409, "link_conflict", "Wallet is already linked to another builder.");
        }
        if (!builder.wallets.includes(ch.targetAddress) && builder.wallets.length >= SHARED_LIMITS.linkedWallets) {
          throw new ApiError(409, "wallet_limit_reached", "Builder already has 3 linked wallets.");
        }
      }

      ch.used = true;

      if (ch.purpose === "session") {
        const token = `sess_${randomHex(24)}`;
        const expiresAtMs = nowMs + SESSION_TTL_MS;
        const expiresAt = new Date(expiresAtMs).toISOString();
        state.sessions[sha256Hex(token)] = {
          app,
          builderId: builder.builderId,
          expiresAtMs,
          expiresAt,
        };
        const result = {
          status: 200,
          body: {
            purpose: "session",
            builderId: builder.builderId,
            sessionToken: token,
            expiresAt,
          },
        };
        await this._rememberIdempotentReply(state, idempotency, result);
        await this._saveStateWithDeferredProof(state, completeGateRes);
        return result;
      }

      if (ch.purpose === "link_wallet") {
        const existingOwner = state.walletToBuilder[ch.targetAddress];
        if (existingOwner && existingOwner !== builder.builderId) {
          throw new ApiError(409, "link_conflict", "Wallet is already linked to another builder.");
        }
        if (!builder.wallets.includes(ch.targetAddress)) {
          if (builder.wallets.length >= SHARED_LIMITS.linkedWallets) {
            throw new ApiError(409, "wallet_limit_reached", "Builder already has 3 linked wallets.");
          }
          builder.wallets.push(ch.targetAddress);
          state.walletToBuilder[ch.targetAddress] = builder.builderId;
        }
        this._audit(state, builder.builderId, "wallet_linked", { wallet: ch.targetAddress, app });
        const result = {
          status: 200,
          body: {
            purpose: "link_wallet",
            builderId: builder.builderId,
            wallet: ch.targetAddress,
            payoutWallet: builder.payoutWallet,
            linkedWalletCount: builder.wallets.length,
          },
        };
        await this._rememberIdempotentReply(state, idempotency, result);
        await this._saveStateWithDeferredProof(state, completeGateRes);
        return result;
      }

      const agentId = this._nextId(state, "agent", "agt");
      state.agents[agentId] = {
        agentId,
        builderId: builder.builderId,
        agentAddress: ch.targetAddress,
        createdAt: new Date(nowMs).toISOString(),
      };
      builder.agents.push(agentId);
      this._audit(state, builder.builderId, "agent_registered", { agentId, agentAddress: ch.targetAddress, app });
      const result = {
        status: 200,
        body: {
          purpose: "register_agent",
          builderId: builder.builderId,
          agentId,
          agentAddress: ch.targetAddress,
        },
      };
      await this._rememberIdempotentReply(state, idempotency, result);
      await this._saveStateWithDeferredProof(state, completeGateRes);
      return result;
    });
  }

  async getBuilder({ app, sessionToken }) {
    return this.enqueue(async () => {
      const state = await this._loadState();
      const { builder } = this._requireSession(state, app, sessionToken);
      const nowMs = this.now();
      const al = this._computeAllowance(state, builder, app, nowMs);
      const cfg = APP_CONFIG[app];
      const recentActions = Object.values(state.actions)
        .filter((a) => a.builderId === builder.builderId && a.app === app)
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, 20)
        .map((a) => ({
          actionId: a.actionId,
          status: this._deriveActionStatus(state, a),
          createdAt: a.createdAt,
        }));

      return {
        builderId: builder.builderId,
        payoutWallet: builder.payoutWallet,
        wallets: [...builder.wallets],
        agents: builder.agents.map((id) => ({
          agentId: id,
          agentAddress: state.agents[id]?.agentAddress,
        })),
        allowance: {
          routineRemaining24h: al.routineRemaining24h.toString(),
          seasonRemaining: al.seasonRemaining.toString(),
          actions: {
            first: {
              rule: cfg.firstRule,
              remaining: al.firstRemaining,
              nextAvailableAt: null,
            },
            repeat: {
              rule: cfg.repeatRule,
              remaining: al.repeatRemaining,
              nextAvailableAt: al.nextRepeatAt,
            },
          },
          b1ToB3ProjectsRemaining7d: al.b1ToB3ProjectsRemaining7d,
          b4Remaining30d: al.b4Remaining30d,
          nextAvailableAt: al.nextAvailableAt,
        },
        capReached: al.capReached,
        recentActions,
        disclaimer: DISCLAIMER,
      };
    });
  }

  async _rememberIdempotentReply(state, idempotency, result) {
    if (!idempotency) return;
    state.idempotency[idempotency.key] = {
      method: idempotency.method,
      path: idempotency.path,
      contentHash: idempotency.contentHash,
      status: result.status,
      body: await idempotency.seal(result.body),
      createdAt: new Date(this.now()).toISOString(),
    };
  }

  async _saveStateWithDeferredProof(state, gateRes) {
    if (!gateRes || typeof gateRes.prepareProof !== "function") {
      await this._saveState(state);
      return;
    }
    let prepared;
    try {
      prepared = await gateRes.prepareProof();
    } catch {
      throw new ApiError(503, "bot_gate_unconfigured", "Bot proof replay store could not record this proof.", {
        retryable: true,
      });
    }
    if (!prepared || prepared.ok !== true) {
      throw new ApiError(403, "bot_gate_denied", prepared?.reason || "This bot proof nonce was already used.", {
        details: { gateCode: prepared?.code || "proof_replayed" },
      });
    }
    const replayStorage = this.botGate && this.botGate.replayStorage;
    if (replayStorage && replayStorage !== this.storage && typeof replayStorage.put === "function") {
      await replayStorage.put(prepared.key, prepared.record);
      await this._saveState(state);
      return;
    }
    await this._saveState(state, { puts: { [prepared.key]: prepared.record } });
  }

  _registrationAttemptKeys(builderId, botAddress) {
    const keys = [REGISTRATION_ATTEMPT_PREFIX + "builder:" + encodeURIComponent(builderId)];
    const bot = normalizeHex(botAddress, 32);
    if (bot && !isAllZeroHex(bot)) keys.push(REGISTRATION_ATTEMPT_PREFIX + "bot:" + bot);
    return keys;
  }

  _attemptTimes(record, nowMs) {
    if (record == null) return [];
    if (!record || typeof record !== "object" || !Array.isArray(record.attempts)) {
      throw new ApiError(503, "storage_unavailable", "Registration attempt counter is unreadable.", { retryable: true });
    }
    const times = [];
    for (const value of record.attempts) {
      if (!Number.isFinite(value)) {
        throw new ApiError(503, "storage_unavailable", "Registration attempt counter is unreadable.", { retryable: true });
      }
      if (nowMs - value < REGISTRATION_CHAIN_ATTEMPT_WINDOW_MS) times.push(value);
    }
    times.sort((a, b) => a - b);
    return times;
  }

  async _assertRegistrationAttemptsAllowed(keys) {
    const nowMs = this.now();
    let retryAt = null;
    try {
      for (const key of keys) {
        const times = this._attemptTimes(await this.storage.get(key), nowMs);
        if (times.length >= REGISTRATION_CHAIN_ATTEMPT_LIMIT) {
          const until = times[times.length - REGISTRATION_CHAIN_ATTEMPT_LIMIT] + REGISTRATION_CHAIN_ATTEMPT_WINDOW_MS;
          retryAt = retryAt == null ? until : Math.max(retryAt, until);
        }
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(503, "storage_unavailable", "Registration attempt counter could not be read.", { retryable: true });
    }
    if (retryAt == null) return;
    const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - nowMs) / 1000));
    throw new ApiError(
      429,
      "rate_limited",
      "Too many registration attempts reached the chain. Retry later.",
      {
        retryable: true,
        retryAfterSeconds,
        details: {
          retryAfterSeconds,
          limit: REGISTRATION_CHAIN_ATTEMPT_LIMIT,
          windowSeconds: REGISTRATION_CHAIN_ATTEMPT_WINDOW_MS / 1000,
        },
      },
    );
  }

  async _recordFailedRegistrationAttempt(keys) {
    const nowMs = this.now();
    const puts = {};
    for (const key of keys) {
      const times = this._attemptTimes(await this.storage.get(key), nowMs);
      times.push(nowMs);
      puts[key] = { attempts: times.slice(-REGISTRATION_CHAIN_ATTEMPT_LIMIT) };
    }
    if (typeof this.storage.commit === "function") await this.storage.commit({ puts, deletes: [] });
    else {
      for (const [key, value] of Object.entries(puts)) await this.storage.put(key, value);
    }
  }

  async _clearRegistrationAttempts(keys) {
    try {
      if (typeof this.storage.commit === "function") await this.storage.commit({ puts: {}, deletes: keys });
      else for (const key of keys) await this.storage.delete(key);
    } catch {
      // A failed reset leaves the earlier failure count. That is conservative.
    }
  }

  async _pruneRegistrationAttempts() {
    if (!this.storage || typeof this.storage.listPage !== "function" || typeof this.storage.commit !== "function") return;
    const cursorKey = "rewards-maintenance:reg-attempt-prune";
    const saved = await this.storage.get(cursorKey);
    const cursor =
      saved && typeof saved.after === "string" && saved.after.startsWith(REGISTRATION_ATTEMPT_PREFIX) ? saved.after : null;
    const page = await this.storage.listPage(REGISTRATION_ATTEMPT_PREFIX, {
      limit: REGISTRATION_ATTEMPT_PRUNE_LIMIT,
      ...(cursor ? { startAfter: cursor } : {}),
    });
    const entries = Object.entries(page || {}).slice(0, REGISTRATION_ATTEMPT_PRUNE_LIMIT);
    const nowMs = this.now();
    const deletes = [];
    for (const [key, record] of entries) {
      if (!key.startsWith(REGISTRATION_ATTEMPT_PREFIX)) continue;
      let times;
      try {
        times = this._attemptTimes(record, nowMs);
      } catch {
        continue;
      }
      if (times.length === 0) deletes.push(key);
    }
    const next = entries.length === REGISTRATION_ATTEMPT_PRUNE_LIMIT ? entries[entries.length - 1][0] : null;
    const puts = {};
    if (next !== cursor) puts[cursorKey] = { after: next };
    if (deletes.length > 0 || Object.keys(puts).length > 0) await this.storage.commit({ puts, deletes });
  }

  async registerAction({ app, sessionToken, body, idempotency = null }) {
    return this.enqueue(async () => {
      assertAllowedKeys(
        body,
        new Set([
          "networkId",
          "chainId",
          "actionType",
          "sender",
          "projectId",
          "agentId",
          "milestones",
          "acceptPartial",
          "details",
          "botGate",
        ]),
        "action registration",
      );
      assertPinnedNetwork(body);
      const state = await this._loadState();

      if (state.paused) {
        throw new ApiError(503, "service_paused", "Reward registrations are paused by the operator.", {
          retryable: true,
        });
      }
      if (state.season.status !== "open") {
        throw new ApiError(503, "season_closed", "No funded reward season is currently open.", {
          retryable: false,
        });
      }
      if (!state.apps[app]?.enabled) {
        throw new ApiError(
          403,
          "app_disabled",
          "Rewards for this app are disabled until its Thyreos testnet transactions are verified.",
          { details: { app } },
        );
      }

      const { builder } = this._requireSession(state, app, sessionToken);
      if (builder.excluded) {
        throw new ApiError(403, "builder_excluded", "Builder account is excluded from rewards.");
      }

      const cfg = APP_CONFIG[app];
      if (body.actionType !== cfg.actionType) {
        throw new ApiError(403, "action_not_allowed", `App ${app} cannot register actionType ${body.actionType}.`);
      }

      const sender = normalizeHex(body.sender, 32);
      if (!sender || isAllZeroHex(sender)) {
        throw new ApiError(400, "invalid_request", "sender must be a 64-character hex Thyreos address.");
      }
      if (!builder.wallets.includes(sender)) {
        throw new ApiError(403, "wallet_not_linked", "sender wallet is not linked to this builder.");
      }

      assertClientId(body.projectId, "projectId");
      const projectId = body.projectId;

      const agentId = body.agentId ?? null;
      if (agentId !== null) {
        const agent = state.agents[agentId];
        if (!agent || agent.builderId !== builder.builderId) {
          throw new ApiError(403, "wallet_not_linked", "agentId is not registered to this builder.");
        }
      }

      const requestedMilestones = body.milestones ?? [];
      if (!Array.isArray(requestedMilestones)) {
        throw new ApiError(400, "invalid_request", "milestones must be an array.");
      }
      const uniqueMilestones = [...new Set(requestedMilestones)];
      for (const m of uniqueMilestones) {
        if (!cfg.allowedMilestones.includes(m)) {
          throw new ApiError(403, "action_not_allowed", `Milestone ${m} is not allowed for app ${app}.`);
        }
      }
      if (uniqueMilestones.length > 0 && !agentId) {
        throw new ApiError(400, "invalid_request", "Milestones B1 to B4 require a registered agentId.");
      }

      const registerGateNowMs = this.now();
      const registerGateRes = await this._enforceBotGateRequest(state, {
        candidateAddresses: this._collectPartyKeys(state, {
          builder,
          extraKeys: [sender, agentId ? state.agents[agentId]?.agentAddress : null],
        }),
        agentAddresses: this._collectAgentKeys(state, {
          builder,
          extraAgents: [agentId ? state.agents[agentId]?.agentAddress : null],
        }),
        requestAgentAddress: agentId ? state.agents[agentId]?.agentAddress || null : null,
        botGate: body.botGate,
        expectedAction: BOT_GATE_ACTIONS.actionRegister,
        app,
        body,
        pathParams: {},
        nowMs: registerGateNowMs,
        actor: builder.builderId,
        context: "register_action",
        deferConsume: true,
      });

      const activeFirst = Object.values(state.rewards).find(
        (r) =>
          r.builderId === builder.builderId &&
          r.rule === cfg.firstRule &&
          OUTSTANDING_REWARD_STATUSES.has(r.status),
      );
      if (activeFirst) {
        throw new ApiError(
          409,
          "first_action_in_progress",
          "Your first-time action in this app is still unresolved.",
        );
      }

      const paidFirst = Object.values(state.rewards).find(
        (r) =>
          r.builderId === builder.builderId &&
          r.rule === cfg.firstRule &&
          r.status === "paid",
      );
      const routineRuleId = paidFirst ? cfg.repeatRule : cfg.firstRule;
      const routineRule = REWARD_RULES[routineRuleId];

      const details = body.details;
      let underlyingKey;
      let underlyingId;
      let normalizedDetails;
      let isSample = false;

      if (app === "agent-bv") {
        assertAllowedKeys(
          details,
          new Set([
            "botId",
            "projectFingerprint",
            "projectDescription",
            "revisionHash",
            "changeDescription",
            "sample",
            "sourceChainId",
            "reusedProject",
          ]),
          "details",
        );
        assertText(details.botId, "botId", 64);
        const fp = normalizeHex(details.projectFingerprint, 32);
        if (!fp) throw new ApiError(400, "invalid_request", "Invalid projectFingerprint.");
        assertText(details.projectDescription, "projectDescription", 500);
        const revHash = normalizeRevisionHash(details.revisionHash);
        if (!revHash) throw new ApiError(400, "invalid_request", "revisionHash must be 40 or 64 hex chars.");
        const srcChain = Number(details.sourceChainId);
        if (REFUSED_SOURCE_CHAIN_IDS.has(srcChain) || !ALLOWED_AGENT_BV_SOURCE_CHAINS.has(srcChain)) {
          throw new ApiError(400, "wrong_network", "sourceChainId must be allowed testnet 84532; mainnet refused.");
        }
        isSample = details.sample === true || fp === AGENT_BV_SAMPLE_FINGERPRINT;
        if (isSample && (routineRuleId !== "A1" || uniqueMilestones.length > 0)) {
          throw new ApiError(409, "sample_not_eligible", "Sample data can earn only the one-time A1 reward.");
        }
        let reusedProject = null;
        if (details.reusedProject !== null && details.reusedProject !== undefined) {
          assertAllowedKeys(details.reusedProject, new Set(["ownerBuilderId", "projectId"]), "reusedProject");
          assertClientId(details.reusedProject.ownerBuilderId, "ownerBuilderId");
          assertClientId(details.reusedProject.projectId, "projectId");
          if (details.reusedProject.ownerBuilderId === builder.builderId) {
            throw new ApiError(422, "not_rewardable", "Cannot count your own wallet as an independent B4 user.");
          }
          reusedProject = {
            ownerBuilderId: details.reusedProject.ownerBuilderId,
            projectId: details.reusedProject.projectId,
          };
        }
        const sameProjectPrior = Object.values(state.actions).find(
          (a) =>
            a.app === "agent-bv" &&
            a.builderId === builder.builderId &&
            a.projectId === projectId &&
            a.rewardIds.some((rid) => this._countsTowardLimit(state.rewards[rid])),
        );
        if (routineRuleId === "A2" && sameProjectPrior) {
          if (!details.changeDescription || typeof details.changeDescription !== "string" || !details.changeDescription.trim()) {
            throw new ApiError(
              400,
              "invalid_request",
              "A2 revision of an existing project requires a non-empty changeDescription.",
            );
          }
        }
        if (details.changeDescription !== null && details.changeDescription !== undefined) {
          assertText(details.changeDescription, "changeDescription", 500);
        }
        underlyingId = `${projectId}:${revHash}`;
        underlyingKey = `agent-bv:${builder.builderId}:${projectId}:${revHash}`;
        normalizedDetails = {
          botId: details.botId.trim(),
          projectFingerprint: fp,
          projectDescription: details.projectDescription,
          revisionHash: revHash,
          changeDescription: details.changeDescription ?? null,
          sample: isSample,
          sourceChainId: srcChain,
          reusedProject,
        };
      } else if (app === "pos") {
        assertAllowedKeys(
          details,
          new Set([
            "saleId",
            "merchantHash",
            "customerHash",
            "projectFingerprint",
            "projectDescription",
            "revisionHash",
          ]),
          "details",
        );
        assertClientId(details.saleId, "saleId");
        const mHash = normalizeHex(details.merchantHash, 32);
        const cHash = normalizeHex(details.customerHash, 32);
        const fp = normalizeHex(details.projectFingerprint, 32);
        const revHash = normalizeRevisionHash(details.revisionHash);
        if (!mHash || !cHash || !fp || !revHash) {
          throw new ApiError(400, "invalid_request", "Invalid POS hashes or revisionHash.");
        }
        if (mHash === cHash) {
          throw new ApiError(422, "not_rewardable", "merchantHash and customerHash must differ.");
        }
        assertText(details.projectDescription, "projectDescription", 500);
        underlyingId = details.saleId;
        underlyingKey = `pos:${details.saleId}`;
        normalizedDetails = {
          saleId: details.saleId,
          merchantHash: mHash,
          customerHash: cHash,
          projectFingerprint: fp,
          projectDescription: details.projectDescription,
          revisionHash: revHash,
        };
      } else {
        assertAllowedKeys(
          details,
          new Set([
            "migrationId",
            "sourceNetwork",
            "assetId",
            "sourceTx",
            "reversalOf",
            "projectFingerprint",
            "projectDescription",
            "revisionHash",
          ]),
          "details",
        );
        assertClientId(details.migrationId, "migrationId");
        if (!ALLOWED_MIGRATION_SOURCE_NETWORKS.has(details.sourceNetwork)) {
          throw new ApiError(400, "wrong_network", "sourceNetwork is not an allowed testnet.");
        }
        if (details.reversalOf !== null && details.reversalOf !== undefined) {
          throw new ApiError(422, "not_rewardable", "Reversing a migration is not rewardable.");
        }
        assertClientId(details.assetId, "assetId");
        const fp = normalizeHex(details.projectFingerprint, 32);
        const revHash = normalizeRevisionHash(details.revisionHash);
        if (!fp || !revHash) {
          throw new ApiError(400, "invalid_request", "Invalid migration fingerprint or revisionHash.");
        }
        assertText(details.projectDescription, "projectDescription", 500);
        underlyingId = details.migrationId;
        underlyingKey = `migration:${details.migrationId}`;
        normalizedDetails = {
          migrationId: details.migrationId,
          sourceNetwork: details.sourceNetwork,
          assetId: details.assetId,
          sourceTx: details.sourceTx ?? null,
          reversalOf: null,
          projectFingerprint: fp,
          projectDescription: details.projectDescription,
          revisionHash: revHash,
        };
      }

      this._assertUnderlyingUnique(state, underlyingKey);

      const nowMs = this.now();
      const al = this._computeAllowance(state, builder, app, nowMs);
      if (routineRuleId === cfg.repeatRule && al.repeatRemaining <= 0) {
        this._assertRoutineLimits(al, routineRuleId, app, 0n);
      }

      const fullRoutineAmount = agentId ? routineRule.agent : routineRule.manual;
      const manualRoutineAmount = routineRule.manual;
      const availableRoutine =
        al.routineRemaining24h < al.seasonRemaining ? al.routineRemaining24h : al.seasonRemaining;

      if (availableRoutine <= 0n) {
        throw new ApiError(409, "cap_reached", "Builder reward allowance is exhausted.", {
          details: {
            requestedAmount: fullRoutineAmount.toString(),
            availableAmount: "0",
            limit: al.seasonRemaining === 0n ? "seasonTotal" : "routinePer24h",
            nextAvailableAt: al.nextAvailableAt,
            options: ["skip"],
          },
        });
      }

      let reservedRoutineAmount = fullRoutineAmount;
      let fallbackManualAmount = manualRoutineAmount;
      if (availableRoutine < fullRoutineAmount) {
        const accepted =
          body.acceptPartial !== null && body.acceptPartial !== undefined
            ? toBigIntSafe(body.acceptPartial)
            : null;
        if (accepted === null || accepted !== availableRoutine) {
          throw new ApiError(
            409,
            "cap_reached",
            "Only part of this reward fits under the current limit.",
            {
              details: {
                requestedAmount: fullRoutineAmount.toString(),
                availableAmount: availableRoutine.toString(),
                limit: al.seasonRemaining < al.routineRemaining24h ? "seasonTotal" : "routinePer24h",
                nextAvailableAt: al.nextAvailableAt,
                options: ["accept_partial", "skip"],
              },
            },
          );
        }
        reservedRoutineAmount = availableRoutine;
        fallbackManualAmount =
          manualRoutineAmount < availableRoutine ? manualRoutineAmount : availableRoutine;
      }

      const plannedRewards = [
        {
          rule: routineRuleId,
          tier: agentId ? "agent_evidenced" : "manual",
          amount: reservedRoutineAmount,
          fallbackAmount: fallbackManualAmount,
        },
      ];

      const b123 = uniqueMilestones.filter((m) => ["B1", "B2", "B3"].includes(m));
      if (b123.length > 0) {
        b123.sort((a, b) => Number(REWARD_RULES[b].amount - REWARD_RULES[a].amount));
        const chosen = b123[0];
        this._assertMilestoneUniqueAndCapped(state, builder, projectId, chosen, al);
        plannedRewards.push({
          rule: chosen,
          tier: "milestone",
          amount: REWARD_RULES[chosen].amount,
          fallbackAmount: 0n,
        });
      }

      if (uniqueMilestones.includes("B4")) {
        this._assertMilestoneUniqueAndCapped(state, builder, projectId, "B4", al);
        plannedRewards.push({
          rule: "B4",
          tier: "milestone",
          amount: REWARD_RULES.B4.amount,
          fallbackAmount: 0n,
        });
      }

      if (routineRuleId === cfg.firstRule) {
        let alreadyHasB5 = false;
        try {
          this._assertMilestoneUniqueAndCapped(state, builder, projectId, "B5", al);
        } catch (err) {
          if (err?.code !== "duplicate_action") throw err;
          alreadyHasB5 = true;
        }
        if (!alreadyHasB5) {
          const otherApps = ALLOWED_APPS.filter((a) => a !== app);
          const othersDone = otherApps.every((other) => {
            const otherFirst = APP_CONFIG[other].firstRule;
            return Object.values(state.rewards).some(
              (r) =>
                r.builderId === builder.builderId &&
                r.rule === otherFirst &&
                (r.status === "paid" || r.status === "approved"),
            );
          });
          if (othersDone) {
            plannedRewards.push({
              rule: "B5",
              tier: "bonus",
              amount: REWARD_RULES.B5.amount,
              fallbackAmount: REWARD_RULES.B5.amount,
            });
          }
        }
      }

      const totalPlannedAmount = plannedRewards.reduce((sum, p) => sum + p.amount, 0n);
      if (totalPlannedAmount > al.seasonRemaining) {
        throw new ApiError(409, "cap_reached", "Planned rewards exceed remaining builder season allowance.", {
          details: {
            requestedAmount: totalPlannedAmount.toString(),
            availableAmount: al.seasonRemaining.toString(),
            limit: "seasonTotal",
          },
        });
      }

      const attemptKeys = this._registrationAttemptKeys(
        builder.builderId,
        registerGateRes.verifiedBot?.botAddress || null,
      );
      await this._assertRegistrationAttemptsAllowed(attemptKeys);
      try {
        await this._recordFailedRegistrationAttempt(attemptKeys);
      } catch {
        throw new ApiError(503, "storage_unavailable", "Registration attempt counter could not be saved.", {
          retryable: true,
        });
      }
      // Refresh live on-chain pool balances & reconcile paying batches before solvency check
      await this._refreshPoolBalancesLocked(state, nowMs);
      const maxFeePerPayout = BigInt(state.pool.maxFeePerPayout || "0");
      const totalPlannedFees = maxFeePerPayout * BigInt(plannedRewards.length);
      const metrics = this._poolMetrics(state);

      if (metrics.effectiveTotalOutstanding + totalPlannedAmount + totalPlannedFees > metrics.funded) {
        throw new ApiError(
          503,
          "pool_insufficient",
          "Funded on-chain reward pool cannot cover this reservation and its maximum payout fees.",
          { retryable: false },
        );
      }

      // Enforce 70% Agent BV / agent-driven vs 30% other season split
      let plannedPriority70 = 0n;
      let plannedOther30 = 0n;
      for (const p of plannedRewards) {
        if (classifyRewardBucket(app, p.tier) === "priority70") plannedPriority70 += p.amount;
        else plannedOther30 += p.amount;
      }
      if (plannedPriority70 > metrics.buckets.priority70.remaining) {
        throw new ApiError(
          503,
          "pool_insufficient",
          "The 70% Agent BV and agent-driven reward allocation cannot cover this reservation.",
          { retryable: false, details: { bucket: "priority70" } },
        );
      }
      if (plannedOther30 > metrics.buckets.other30.remaining) {
        throw new ApiError(
          503,
          "pool_insufficient",
          "The 30% manual reward allocation for apps other than Agent BV cannot cover this reservation.",
          { retryable: false, details: { bucket: "other30" } },
        );
      }

      // Read pinned chain height & sender nonce (fails closed on chain mismatch/timeout)
      let heightInfo;
      let senderNonceInfo;
      try {
        [heightInfo, senderNonceInfo] = await Promise.all([
          this.chainClient.getHeight(),
          this.chainClient.getNonce(sender),
        ]);
      } catch {
        throw new ApiError(
          503,
          "chain_unavailable",
          "Unable to verify pinned Thyreos testnet height and sender nonce.",
          { retryable: true },
        );
      }

      const actionId = this._nextId(state, "action", "act");
      const createdAt = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + RESERVATION_TTL_MS;
      const expiresAt = new Date(expiresAtMs).toISOString();

      const bindingRecord = {
        domain: cfg.bindingDomain,
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        app,
        actionType: cfg.actionType,
        builderId: builder.builderId,
        actionId,
        sender,
        projectId,
        underlyingId,
        detailsHash: computeDetailsHash(normalizedDetails),
        salt: randomHex(32),
      };

      const issuedSec = Math.floor(nowMs / 1000);
      const stampBase =
        app === "agent-bv"
          ? {
              botId: normalizedDetails.botId,
              sourceChainId: normalizedDetails.sourceChainId,
              attestorHex: sender,
              issuedAt: issuedSec,
              expiresAt: issuedSec + 86400,
              sequence: 1,
              allowlistEpoch: 1,
              denied: 0,
              thyreosChainId: PINNED_CHAIN_ID,
            }
          : null;

      const { commitment, stamp } = computeActionCommitment(app, bindingRecord, stampBase);

      const agentTask = agentId
        ? {
            taskId: this._nextId(state, "task", "task"),
            nonce: randomHex(32),
          }
        : null;

      const rewardIds = [];
      for (const p of plannedRewards) {
        const rewardId = this._nextId(state, "reward", "rwd");
        state.rewards[rewardId] = {
          rewardId,
          actionId,
          app,
          builderId: builder.builderId,
          projectId,
          seasonId: state.season.id,
          rulesVersion: RULES_VERSION,
          rule: p.rule,
          tier: p.tier,
          amount: p.amount.toString(),
          fallbackAmount: p.fallbackAmount.toString(),
          reservedAmount: p.amount.toString(),
          reservedMaxFee: maxFeePerPayout.toString(),
          status: "reserved",
          reason: null,
          review: null,
          payoutTx: null,
          payoutBatchId: null,
          appealUsed: false,
          appeal: null,
          createdAtMs: nowMs,
          approvedAtMs: null,
          paidAtMs: null,
        };
        rewardIds.push(rewardId);
      }

      const actionRecord = {
        actionId,
        app,
        actionType: cfg.actionType,
        builderId: builder.builderId,
        sender,
        payoutWallet: builder.payoutWallet,
        projectId,
        underlyingKey,
        underlyingId,
        agentId,
        agentTask,
        botGateAddress: registerGateRes.verifiedBot?.botAddress || null,
        proofKeyAddresses: [],
        details: normalizedDetails,
        bindingRecord,
        stamp,
        commitment,
        registeredAfterHeight: heightInfo.height,
        registeredSenderNonce: senderNonceInfo.next,
        createdAtMs: nowMs,
        createdAt,
        expiresAtMs,
        expiresAt,
        submittedAtMs: null,
        tx: null,
        verification: null,
        agentEvidence: null,
        milestoneEvidence: null,
        operatorFlag: null,
        rewardIds,
      };

      state.actions[actionId] = actionRecord;
      state.underlyingKeys[underlyingKey] = actionId;
      this._audit(state, builder.builderId, "action_registered", {
        actionId,
        app,
        rules: plannedRewards.map((p) => p.rule),
        totalReserved: totalPlannedAmount.toString(),
      });
      const result = {
        status: 201,
        body: this._formatAction(state, actionRecord, { includeRegistrationFields: true }),
      };
      await this._rememberIdempotentReply(state, idempotency, result);
      await this._saveStateWithDeferredProof(state, registerGateRes);
      await this._clearRegistrationAttempts(attemptKeys);
      return result;
    });
  }

  async submitTransaction({ app, sessionToken, actionId, body, idempotency = null }) {
    return this.enqueue(async () => {
      const allowed =
        app === "migration"
          ? new Set(["networkId", "chainId", "tx", "sourceTx", "botGate"])
          : new Set(["networkId", "chainId", "tx", "botGate"]);
      assertAllowedKeys(body, allowed, "submission");
      assertPinnedNetwork(body);
      const tx = normalizeHex(body.tx, 32);
      if (!tx || isAllZeroHex(tx)) {
        throw new ApiError(400, "invalid_request", "tx must be a 64-character hex Thyreos transaction id.");
      }

      const state = await this._loadState();
      const { builder } = this._requireSession(state, app, sessionToken);
      const action = state.actions[actionId];
      if (!action || action.app !== app || action.builderId !== builder.builderId) {
        throw new ApiError(404, "not_found", "Action not found.");
      }

      const nowMs = this.now();
      if (action.tx) {
        if (action.tx === tx) {
          const result = { status: 200, body: this._formatAction(state, action) };
          if (idempotency) {
            await this._rememberIdempotentReply(state, idempotency, result);
            await this._saveState(state);
          }
          return result;
        }
        throw new ApiError(409, "submission_conflict", "A different transaction is already attached to this action.");
      }

      const currentStatus = this._deriveActionStatus(state, action);
      if (currentStatus === "expired" || nowMs > action.expiresAtMs) {
        throw new ApiError(410, "expired", "This reservation expired. This reward can no longer be earned from that stamp. Create a new reservation and anchor its new stamp.");
      }

      const submitGateRes = await this._enforceBotGateRequest(state, {
        candidateAddresses: this._collectPartyKeys(state, { builder, action }),
        agentAddresses: this._collectAgentKeys(state, { builder, action }),
        requestAgentAddress: action.agentId ? state.agents[action.agentId]?.agentAddress || null : null,
        botGate: body.botGate,
        expectedAction: BOT_GATE_ACTIONS.actionSubmit,
        app,
        body,
        pathParams: { actionId },
        nowMs,
        actor: builder.builderId,
        context: "submit_transaction",
        deferConsume: true,
      });

      if (app === "migration" && body.sourceTx !== undefined && body.sourceTx !== null) {
        if (action.details.sourceTx && action.details.sourceTx !== body.sourceTx) {
          throw new ApiError(409, "submission_conflict", "sourceTx does not match the registered value.");
        }
      }

      const txKey = `${PINNED_CHAIN_ID}:${tx}`;
      const existingTxAction = state.txToAction[txKey];
      if (existingTxAction && existingTxAction !== actionId) {
        throw new ApiError(409, "duplicate_action", "This transaction hash is already registered to another action.");
      }
      const liveTxOwner = Object.values(state.actions).find(
        (other) => other.actionId !== actionId && other.tx === tx,
      );
      if (liveTxOwner) {
        throw new ApiError(409, "duplicate_action", "This transaction hash is already registered to another action.");
      }

      if (app === "migration" && body.sourceTx !== undefined && body.sourceTx !== null) {
        action.details.sourceTx = body.sourceTx;
      }

      action.tx = tx;
      action.submittedAtMs = nowMs;
      state.txToAction[txKey] = actionId;
      for (const rid of action.rewardIds) {
        const r = state.rewards[rid];
        if (r.status === "reserved") {
          r.status = "pending";
          r.reason = "awaiting_inclusion";
        }
      }

      this._audit(state, builder.builderId, "tx_submitted", { actionId, tx });
      await this._verifyActionLocked(state, action, nowMs);
      const result = { status: 202, body: this._formatAction(state, action) };
      await this._rememberIdempotentReply(state, idempotency, result);
      await this._saveStateWithDeferredProof(state, submitGateRes);
      return result;
    });
  }

  async submitEvidence({ app, sessionToken, actionId, body, idempotency = null }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["agentEvidence", "milestoneEvidence", "botGate"]), "evidence");
      if (!body.agentEvidence && !body.milestoneEvidence) {
        throw new ApiError(400, "invalid_request", "Provide agentEvidence, milestoneEvidence, or both.");
      }
      const state = await this._loadState();
      const { builder } = this._requireSession(state, app, sessionToken);
      const action = state.actions[actionId];
      if (!action || action.app !== app || action.builderId !== builder.builderId) {
        throw new ApiError(404, "not_found", "Action not found.");
      }
      if (!action.tx) {
        throw new ApiError(409, "invalid_state", "Submit the transaction before submitting evidence.");
      }
      const nowMs = this.now();
      let pendingAgentEvidence = null;
      let evidenceProofAddress = null;

      if (body.agentEvidence) {
        if (!action.agentId || !action.agentTask) {
          throw new ApiError(409, "invalid_state", "Action was not registered with an agentId.");
        }
        const routineReward = action.rewardIds
          .map((id) => state.rewards[id])
          .find((r) => REWARD_RULES[r.rule]?.kind === "routine");
        if (
          routineReward &&
          ["approved", "paying", "paid"].includes(routineReward.status) &&
          !action.agentEvidence
        ) {
          throw new ApiError(409, "invalid_state", "Evidence arrived too late to change an approved reward.");
        }
        const ev = body.agentEvidence;
        assertAllowedKeys(ev, new Set(["taskId", "nonce", "tx", "toolActionsHash", "proof"]), "agentEvidence");
        const evTx = normalizeHex(ev.tx, 32);
        const toolHash = normalizeHex(ev.toolActionsHash, 32);
        if (
          ev.taskId !== action.agentTask.taskId ||
          ev.nonce !== action.agentTask.nonce ||
          evTx !== action.tx ||
          !toolHash
        ) {
          throw new ApiError(400, "invalid_request", "agentEvidence does not match action task, nonce, or tx.");
        }
        assertAllowedKeys(ev.proof, new Set(["publicKey", "signature"]), "agentEvidence.proof");
        const pkHex = normalizeHex(ev.proof.publicKey, 2592);
        const sigHex = normalizeHex(ev.proof.signature, 4627);
        const agent = state.agents[action.agentId];
        if (!pkHex || !sigHex || !agent || deriveThyreosAddress(pkHex) !== agent.agentAddress) {
          throw new ApiError(401, "invalid_proof", "Agent publicKey does not match the registered agent.");
        }
        const signedObj = {
          domain: "thyreos/rewards/agent-evidence/v1",
          chainId: PINNED_CHAIN_ID,
          app: action.app,
          builderId: builder.builderId,
          actionId: action.actionId,
          taskId: ev.taskId,
          nonce: ev.nonce,
          tx: evTx,
          toolActionsHash: toolHash,
        };
        const ok = verifyMlDsa87(pkHex, canonicalJson(signedObj), sigHex, REWARDS_SIGN_CONTEXT);
        if (!ok) {
          throw new ApiError(401, "invalid_proof", "Agent evidence ML-DSA-87 signature is invalid.");
        }
        evidenceProofAddress = deriveThyreosAddress(pkHex);
        pendingAgentEvidence = {
          verified: true,
          taskId: ev.taskId,
          toolActionsHash: toolHash,
          submittedAt: new Date(nowMs).toISOString(),
        };
      }

      let pendingMilestoneEvidence = null;
      if (body.milestoneEvidence) {
        const me = body.milestoneEvidence;
        assertAllowedKeys(
          me,
          new Set(["artifactHash", "demoUrl", "changeSummary", "attestationId"]),
          "milestoneEvidence",
        );
        const artHash = normalizeRevisionHash(me.artifactHash);
        if (!artHash) throw new ApiError(400, "invalid_request", "Invalid artifactHash.");
        assertText(me.demoUrl, "demoUrl", 500);
        if (!/^https?:\/\//i.test(me.demoUrl)) {
          throw new ApiError(400, "invalid_request", "demoUrl must be an http or https URL.");
        }
        assertText(me.changeSummary, "changeSummary", 1000);
        pendingMilestoneEvidence = {
          artifactHash: artHash,
          demoUrl: me.demoUrl,
          changeSummary: me.changeSummary,
          attestationId: me.attestationId ?? null,
          submittedAt: new Date(nowMs).toISOString(),
        };
      }

      const evidenceGateRes = await this._enforceBotGateRequest(state, {
        candidateAddresses: this._collectPartyKeys(state, {
          builder,
          action,
          extraKeys: evidenceProofAddress ? [evidenceProofAddress] : [],
        }),
        agentAddresses: this._collectAgentKeys(state, {
          builder,
          action,
          extraAgents: evidenceProofAddress ? [evidenceProofAddress] : [],
        }),
        requestAgentAddress: action.agentId ? state.agents[action.agentId]?.agentAddress || null : null,
        botGate: body.botGate,
        expectedAction: BOT_GATE_ACTIONS.actionEvidence,
        app,
        body,
        pathParams: { actionId },
        nowMs,
        actor: builder.builderId,
        context: "submit_evidence",
        deferConsume: true,
      });

      if (evidenceProofAddress) {
        if (!Array.isArray(action.proofKeyAddresses)) action.proofKeyAddresses = [];
        if (!action.proofKeyAddresses.includes(evidenceProofAddress)) {
          action.proofKeyAddresses.push(evidenceProofAddress);
        }
      }
      if (pendingAgentEvidence) action.agentEvidence = pendingAgentEvidence;
      if (pendingMilestoneEvidence) action.milestoneEvidence = pendingMilestoneEvidence;

      this._audit(state, builder.builderId, "evidence_submitted", {
        actionId,
        hasAgent: Boolean(body.agentEvidence),
        hasMilestone: Boolean(body.milestoneEvidence),
      });
      await this._verifyActionLocked(state, action, nowMs);
      const result = { status: 202, body: this._formatAction(state, action) };
      await this._rememberIdempotentReply(state, idempotency, result);
      await this._saveStateWithDeferredProof(state, evidenceGateRes);
      return result;
    });
  }

  async getAction({ app, sessionToken, actionId }) {
    return this.enqueue(async () => {
      const state = await this._loadState();
      const { builder } = this._requireSession(state, app, sessionToken);
      const action = state.actions[actionId];
      if (!action || action.app !== app || action.builderId !== builder.builderId) {
        throw new ApiError(404, "not_found", "Action not found.");
      }
      return this._formatAction(state, action);
    });
  }

  async appealReward({ app, sessionToken, actionId, body, idempotency = null }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["rewardId", "reason", "botGate"]), "appeal");
      assertClientId(body.rewardId, "rewardId");
      assertText(body.reason, "reason", 1000);
      const state = await this._loadState();
      const { builder } = this._requireSession(state, app, sessionToken);
      const action = state.actions[actionId];
      if (!action || action.app !== app || action.builderId !== builder.builderId) {
        throw new ApiError(404, "not_found", "Action not found.");
      }
      const reward = state.rewards[body.rewardId];
      if (!reward || reward.actionId !== actionId) {
        throw new ApiError(404, "not_found", "Reward not found for this action.");
      }
      if (reward.appealUsed) {
        throw new ApiError(409, "appeal_already_used", "This reward already used its single appeal.");
      }
      const canAppeal =
        reward.status === "held" ||
        (reward.status === "rejected" && reward.reason === "confirmed_abuse");
      if (!canAppeal) {
        throw new ApiError(
          409,
          "invalid_state",
          "Only held rewards or rewards cancelled for confirmed abuse can be appealed.",
        );
      }
      const appealGateRes = await this._enforceBotGateRequest(state, {
        candidateAddresses: this._collectPartyKeys(state, { builder, action }),
        agentAddresses: this._collectAgentKeys(state, { builder, action }),
        requestAgentAddress: action.agentId ? state.agents[action.agentId]?.agentAddress || null : null,
        botGate: body.botGate,
        expectedAction: BOT_GATE_ACTIONS.actionAppeal,
        app,
        body,
        pathParams: { actionId },
        nowMs: this.now(),
        actor: builder.builderId,
        context: "appeal_reward",
        deferConsume: true,
      });

      reward.appealUsed = true;
      reward.appeal = {
        reason: body.reason,
        submittedAt: new Date(this.now()).toISOString(),
        decision: null,
      };
      this._audit(state, builder.builderId, "reward_appealed", {
        actionId,
        rewardId: reward.rewardId,
      });
      const result = { status: 202, body: this._formatAction(state, action) };
      await this._rememberIdempotentReply(state, idempotency, result);
      await this._saveStateWithDeferredProof(state, appealGateRes);
      return result;
    });
  }

  // ---------------- Internal Verification, Expiration & Payout Engine ----------------

  async _verifyActionLocked(state, action, nowMs) {
    if (!action.tx) return;
    const pendingRewards = action.rewardIds
      .map((id) => state.rewards[id])
      .filter((r) => r.status === "pending");
    if (pendingRewards.length === 0) return;

    let txInfo;
    let finalityInfo;
    try {
      txInfo = await this.chainClient.getTransaction(action.tx);
      if (!txInfo.included) {
        action.verification = {
          included: false,
          blockHeight: null,
          confirmations: 0,
          finality: txInfo.finality || "pending",
        };
        return;
      }
      finalityInfo = await this.chainClient.getFinality(action.tx);
    } catch {
      return;
    }

    const confirmations = Math.max(txInfo.confirmations || 0, finalityInfo.confirmations || 0);
    const finality = finalityInfo.label || txInfo.finality || "";
    action.verification = {
      included: true,
      blockHeight: txInfo.blockHeight,
      confirmations,
      finality,
    };

    const rejectAll = (reason) => {
      for (const r of pendingRewards) {
        r.status = "rejected";
        r.reason = reason;
        r.reservedAmount = "0";
        r.reservedMaxFee = "0";
      }
    };

    if (txInfo.failed) return rejectAll("transaction_failed");
    if (txInfo.sender !== action.sender) return rejectAll("sender_mismatch");
    if (txInfo.blockHeight === null || txInfo.blockHeight <= action.registeredAfterHeight) {
      return rejectAll("transaction_before_registration");
    }
    if (txInfo.amount !== "0") return rejectAll("invalid_anchor_amount");
    if (txInfo.commitment !== action.commitment) return rejectAll("commitment_mismatch");

    if (action.app === "agent-bv" && action.stamp) {
      if (action.stamp.denied !== 0) return rejectAll("stamp_denied");
      if (action.stamp.expiresAt <= Math.floor(nowMs / 1000)) return rejectAll("stamp_expired");
    }

    if (finality !== "NODE-CLAIMED FINAL") {
      for (const r of pendingRewards) r.reason = "awaiting_finality";
      return;
    }

    for (const r of pendingRewards) {
      const ruleDef = REWARD_RULES[r.rule];
      if (ruleDef.kind === "milestone") {
        if (confirmations < MILESTONE_MIN_CONFIRMATIONS) {
          r.reason = "awaiting_confirmations";
          continue;
        }
        if (!action.agentEvidence?.verified || !action.milestoneEvidence) {
          r.reason = "awaiting_evidence";
          continue;
        }
        const holdUntilMs = nowMs + REVIEW_HOLD_MS;
        r.status = "review";
        r.reason = "human_review_required";
        r.review = {
          holdUntilMs,
          holdUntil: new Date(holdUntilMs).toISOString(),
          decision: null,
        };
      } else {
        if (r.tier === "agent_evidenced" && !action.agentEvidence?.verified) {
          if (nowMs < (action.submittedAtMs || nowMs) + AGENT_EVIDENCE_WAIT_MS) {
            r.reason = "awaiting_agent_evidence";
            continue;
          }
          r.tier = "manual";
          r.amount = r.fallbackAmount;
          r.reservedAmount = r.fallbackAmount;
        }
        r.status = "approved";
        r.reason = null;
        r.approvedAtMs = nowMs;
      }
    }
  }

  _countIndependentB4Reuses(state, ownerBuilderId, projectId) {
    const distinctBuilders = new Set();
    for (const act of Object.values(state.actions)) {
      if (
        act.app === "agent-bv" &&
        act.builderId !== ownerBuilderId &&
        act.details?.reusedProject?.ownerBuilderId === ownerBuilderId &&
        act.details?.reusedProject?.projectId === projectId &&
        act.verification?.included === true &&
        act.verification?.finality === "NODE-CLAIMED FINAL"
      ) {
        distinctBuilders.add(act.builderId);
      }
    }
    return distinctBuilders.size;
  }


  _denylistHas(state, id) {
    if (id == null || id === "") return false;
    const raw = String(id);
    return Boolean(state.denylist[raw] || state.denylist[raw.toLowerCase()]);
  }

  _isPartyDenylisted(state, action) {
    const builder = state.builders[action.builderId];
    if (builder?.excluded) return true;
    if (
      this._denylistHas(state, action.builderId) ||
      this._denylistHas(state, action.sender) ||
      this._denylistHas(state, action.payoutWallet) ||
      this._denylistHas(state, builder?.payoutWallet)
    ) {
      return true;
    }
    if (Array.isArray(builder?.wallets)) {
      for (const wallet of builder.wallets) {
        if (this._denylistHas(state, wallet)) return true;
      }
    }
    if (action.agentId) {
      if (this._denylistHas(state, action.agentId)) return true;
      const ag = state.agents[action.agentId];
      if (ag && this._denylistHas(state, ag.agentAddress)) return true;
    }
    return false;
  }


  _attestationState(state, action, nowMs) {
    const attKey = `${action.builderId}:${action.agentId}:${action.details?.projectFingerprint}`;
    const att = state.attestations[attKey];
    if (!att) return "missing";
    if (att.denied) return "denied";
    if (att.revoked) return "revoked";
    if (att.expiresAtMs <= nowMs) return "expired";
    return "valid";
  }

  _checkAttestationAndDenylist(state, action, nowMs) {
    const builder = state.builders[action.builderId];
    if (!builder || builder.excluded) return false;
    if (state.denylist[action.builderId] || state.denylist[action.sender]) return false;
    if (action.agentId) {
      const ag = state.agents[action.agentId];
      if (!ag || state.denylist[action.agentId] || state.denylist[ag.agentAddress]) return false;
    }
    const attKey = `${action.builderId}:${action.agentId}:${action.details?.projectFingerprint}`;
    const att = state.attestations[attKey];
    if (!att) return false;
    if (att.denied || att.revoked || att.expiresAtMs <= nowMs) return false;
    return true;
  }

  async tick() {
    return this.enqueue(async () => {
      const state = await this._loadState();
      const nowMs = this.now();
      const summary = {
        expired: 0,
        flaggedUncertainExpiry: 0,
        verifiedChecked: 0,
        reconciledPaid: 0,
        batchesBroadcast: 0,
        livePayoutDisabled: false,
        hotWalletNeedsTopUp: false,
        lowPoolAlert: false,
        poolRefreshFailed: false,
        botGateUnavailable: false,
      };

      // 1. Expiration sweep for unused reservations (> 1 hour)
      for (const action of Object.values(state.actions)) {
        if (action.tx || nowMs <= action.expiresAtMs) continue;
        const hasReserved = action.rewardIds.some((id) => state.rewards[id]?.status === "reserved");
        if (!hasReserved) continue;
        try {
          const nonceInfo = await this.chainClient.getNonce(action.sender);
          const nextNonce = nonceInfo.next;
          for (const rid of action.rewardIds) {
            const r = state.rewards[rid];
            if (r.status === "reserved") {
              r.status = "expired";
              r.reason = "reservation_expired";
              r.reservedAmount = "0";
              r.reservedMaxFee = "0";
            }
          }
          summary.expired += 1;
          if (nextNonce !== action.registeredSenderNonce) {
            action.operatorFlag = "uncertain_expiry_nonce_advanced";
            summary.flaggedUncertainExpiry += 1;
          } else if (action.operatorFlag === "uncertain_expiry_chain_unavailable") {
            action.operatorFlag = null;
          }
        } catch {
          action.operatorFlag = "uncertain_expiry_chain_unavailable";
          summary.flaggedUncertainExpiry += 1;
        }
      }

      // 2. Verify pending actions
      for (const action of Object.values(state.actions)) {
        if (!action.tx) continue;
        const hasPending = action.rewardIds.some((id) => state.rewards[id]?.status === "pending");
        if (!hasPending) continue;
        summary.verifiedChecked += 1;
        await this._verifyActionLocked(state, action, nowMs);
      }

      // 3. Reconcile paying batches & refresh live on-chain pool balances (fail closed on error)
      let poolRefreshed = false;
      try {
        const ref = await this._refreshPoolBalancesLocked(state, nowMs);
        summary.reconciledPaid += ref.reconciledPaid;
        poolRefreshed = true;
      } catch {
        summary.poolRefreshFailed = true;
        // Still attempt reconciliation of paying batches if addresses weren't set yet
        summary.reconciledPaid += await this._reconcilePayingBatchesLocked(state, nowMs);
      }

      let deferredByPace = false;
      // 4. Batched payouts (only if pool refreshed, unpaused, season open, signer & broadcaster present)
      if (poolRefreshed && !state.paused && state.season.status === "open" && this.signer && this.broadcaster) {
        const globalPaidOrPaying24h = Object.values(state.payoutBatches)
          .filter((b) => (b.status === "paid" || b.status === "paying") && nowMs - b.createdAtMs < ROLLING_24H_MS)
          .reduce((sum, b) => sum + BigInt(b.amount), 0n);

        let globalRemaining =
          SHARED_LIMITS.globalPayoutApprovalsPer24h > globalPaidOrPaying24h
            ? SHARED_LIMITS.globalPayoutApprovalsPer24h - globalPaidOrPaying24h
            : 0n;

        const approved = Object.values(state.rewards)
          .filter((r) => r.status === "approved")
          .sort((a, b) => {
            const aPrio = a.app === "agent-bv" ? 0 : 1;
            const bPrio = b.app === "agent-bv" ? 0 : 1;
            if (aPrio !== bPrio) return aPrio - bPrio;
            return (a.approvedAtMs || a.createdAtMs) - (b.approvedAtMs || b.createdAtMs);
          });

        const byRecipient = new Map();
        for (const r of approved) {
          const action = state.actions[r.actionId];
          if (!action) continue;
          // Denylist is rechecked immediately before every payment, including
          // milestones approved with operatorAttestationOverride. The override
          // skips only the trusted-attestation requirement.
          if (this._isPartyDenylisted(state, action)) {
            r.status = "held";
            r.reason = "attestation_or_denylist_failed";
            continue;
          }
          const ruleDef = REWARD_RULES[r.rule];
          if (ruleDef.kind === "milestone") {
            const attState = this._attestationState(state, action, nowMs);
            const override = r.review?.operatorAttestationOverride === true;
            const ok = override ? attState === "missing" || attState === "valid" : attState === "valid";
            if (!ok) {
              r.status = "held";
              r.reason = "attestation_or_denylist_failed";
              continue;
            }
          }
          const amt = BigInt(r.amount);
          if (amt <= 0n || amt > globalRemaining) continue;
          globalRemaining -= amt;
          const list = byRecipient.get(action.payoutWallet) || [];
          list.push(r);
          byRecipient.set(action.payoutWallet, list);
        }

        let submitsThisCycle = 0;
        let stopSubmits = false;
        const retryable = Object.values(state.payoutBatches)
          .filter((b) => b.status === "paying" && b.submitRetryLater === true && b.signedTx && !b.nonceReplacement)
          .sort((a, b) => a.nonce - b.nonce);
        for (const batch of retryable) {
          if (stopSubmits || submitsThisCycle >= PAYOUT_SUBMIT_MAX_PER_CYCLE) {
            deferredByPace = true;
            break;
          }
          if (this._submitGate(state, nowMs)) {
            deferredByPace = true;
            break;
          }
          const lower = this._lowestUnadmitted(state, this.signer.address);
          if (lower && lower.nonce < batch.nonce) {
            break;
          }
          const refusal = this._rebroadcastRefusal(state, batch, nowMs);
          if (refusal) {
            batch.submitRefused = true;
            this._auditRetryRefusalOnce(state, batch, refusal);
            break;
          }
          const retryGate = await this._checkBatchBotGateStatus(state, batch, nowMs, "payout_retry");
          if (!retryGate.ok) {
            if (retryGate.unconfigured) {
              summary.botGateUnavailable = true;
              stopSubmits = true;
              deferredByPace = false;
              break;
            }
            batch.submitRefused = true;
            this._auditRetryRefusalOnce(state, batch, "bot_gate_failed");
            stopSubmits = true;
            deferredByPace = false;
            break;
          }
          const signedRetry = batch.signedTx;
          try {
            this._assertRebroadcastPinned(batch, signedRetry);
          } catch (err) {
            batch.submitRefused = true;
            this._auditRetryRefusalOnce(state, batch, err?.code || "invalid_state");
            break;
          }
          const outbound = {
            ...signedRetry,
            networkId: signedRetry.networkId ?? PINNED_NETWORK_ID,
            chainId: signedRetry.chainId ?? PINNED_CHAIN_ID,
          };
          try {
            this._noteSubmitAttempt(state, nowMs);
            submitsThisCycle += 1;
            await this.broadcaster.submitTransfer(outbound);
            this._clearAdmissionBlocks(batch);
            summary.batchesBroadcast += 1;
            this._audit(state, "system", "payout_batch_retry_broadcast", {
              batchId: batch.batchId,
              tx: batch.tx,
            });
          } catch (err) {
            this._auditRetryFailureOnce(state, batch, err?.code || "broadcast_error");
            if (err?.code === "live_payout_disabled") {
              summary.livePayoutDisabled = true;
              stopSubmits = true;
              break;
            }
            if (err?.retryLater) {
              batch.throttleRetryCount = (batch.throttleRetryCount || 0) + 1;
              if (batch.throttleRetryCount >= PAYOUT_SUBMIT_MAX_THROTTLE_RETRIES) {
                batch.submitRetryLater = false;
                batch.submitRetryExhausted = true;
                this._audit(state, "system", "payout_batch_retry_exhausted", {
                  batchId: batch.batchId,
                  tx: batch.tx,
                  attempts: batch.throttleRetryCount,
                });
                stopSubmits = true;
                break;
              }
              this._noteSubmitThrottle(state, nowMs, err, batch.throttleRetryCount);
              batch.submitRetryLater = true;
              stopSubmits = true;
              deferredByPace = true;
              break;
            }
            // An uncertain retry is left paying for operator recovery, like an uncertain first submit.
            batch.submitRetryLater = false;
            batch.submitUncertain = true;
            stopSubmits = true;
            break;
          }
        }

        const blockedByUncertain = Boolean(this.signer && this._lowestUnadmitted(state, this.signer.address));
        if (blockedByUncertain) {
          const blocker = this._lowestUnadmitted(state, this.signer.address);
          const retryableBlocker = blocker.submitRetryLater === true && blocker.submitRefused !== true && blocker.submitRetryExhausted !== true && blocker.submitUncertain !== true;
          if (!retryableBlocker) deferredByPace = false;
        } else if (byRecipient.size > 0) {
          let chainNonce;
          try {
            chainNonce = await this.chainClient.getNonce(this.signer.address);
          } catch {
            chainNonce = null;
          }
          if (chainNonce !== null) {
            let nextNonce = Math.max(chainNonce.next, state.signerNextNonce || 0);
            let availableHot = this._poolMetrics(state).availableHot;
            for (const [recipient, groupedRewards] of byRecipient.entries()) {
              if (stopSubmits || submitsThisCycle >= PAYOUT_SUBMIT_MAX_PER_CYCLE) {
                if (!stopSubmits || deferredByPace) deferredByPace = true;
                break;
              }
              if (this._submitGate(state, nowMs)) {
                deferredByPace = true;
                break;
              }
              const rewardList = [];
              let gateBlockedCycle = false;
              for (const r of groupedRewards) {
                const action = state.actions[r.actionId];
                if (!action || this._isPartyDenylisted(state, action)) {
                  r.status = "held";
                  r.reason = "attestation_or_denylist_failed";
                  continue;
                }
                const payGate = await this._checkBotGateStatus(state, {
                  candidateAddresses: this._collectPartyKeys(state, { action, extraKeys: [recipient] }),
                  nowMs,
                  actor: "system",
                  context: "payout_sign",
                  details: { rewardId: r.rewardId, actionId: r.actionId },
                });
                if (!payGate.ok) {
                  if (payGate.unconfigured) {
                    summary.botGateUnavailable = true;
                    stopSubmits = true;
                    deferredByPace = false;
                    gateBlockedCycle = true;
                    break;
                  }
                  r.status = "held";
                  r.reason = "bot_gate_failed";
                  this._audit(state, "system", "payout_bot_gate_blocked", {
                    rewardId: r.rewardId,
                    actionId: r.actionId,
                    code: payGate.code,
                    reason: payGate.reason,
                    matchedKeys: payGate.matchedKeys || [],
                  });
                  continue;
                }
                rewardList.push(r);
              }
              if (gateBlockedCycle) break;
              if (rewardList.length === 0) continue;
              const totalAmt = rewardList.reduce((s, r) => s + BigInt(r.amount), 0n);
              if (totalAmt > availableHot) {
                summary.hotWalletNeedsTopUp = true;
                continue;
              }
              const signed = this.signer.signTransfer({
                to: recipient,
                amount: totalAmt,
                nonce: nextNonce,
                networkId: PINNED_NETWORK_ID,
                chainId: PINNED_CHAIN_ID,
              });
              const batchId = this._nextId(state, "batch", "bat");
              const batch = {
                batchId,
                tx: signed.tx,
                recipient,
                amount: totalAmt.toString(),
                nonce: nextNonce,
                signerAddress: this.signer.address,
                signedTx: {
                  tx: signed.tx,
                  networkId: PINNED_NETWORK_ID,
                  chainId: PINNED_CHAIN_ID,
                  to: signed.to,
                  amount: signed.amount,
                  nonce: signed.nonce,
                  signatureHex: signed.signatureHex,
                  verifyingKeyHex: signed.verifyingKeyHex,
                  payloadHex: signed.payloadHex,
                },
                rewardIds: rewardList.map((r) => r.rewardId),
                status: "paying",
                admissionTracked: true,
                submitAdmitted: false,
                onChainDebited: false,
                createdAtMs: nowMs,
                createdAt: new Date(nowMs).toISOString(),
                paidAt: null,
              };
              state.payoutBatches[batchId] = batch;
              state.signerNextNonce = nextNonce + 1;
              for (const r of rewardList) {
                r.status = "paying";
                r.payoutBatchId = batchId;
                r.payoutTx = signed.tx;
              }
              await this._saveState(state);

              try {
                this._noteSubmitAttempt(state, nowMs);
                submitsThisCycle += 1;
                await this.broadcaster.submitTransfer(signed);
                this._clearAdmissionBlocks(batch);
                availableHot -= totalAmt;
                nextNonce += 1;
                summary.batchesBroadcast += 1;
                this._audit(state, "system", "payout_batch_broadcast", {
                  batchId,
                  tx: signed.tx,
                  recipient,
                  amount: totalAmt.toString(),
                  rewardCount: rewardList.length,
                });
              } catch (err) {
                if (err?.code === "live_payout_disabled") {
                  delete state.payoutBatches[batchId];
                  state.signerNextNonce = nextNonce;
                  for (const r of rewardList) {
                    r.status = "approved";
                    r.payoutBatchId = null;
                    r.payoutTx = null;
                  }
                  summary.livePayoutDisabled = true;
                  await this._saveState(state);
                  break;
                }
                nextNonce += 1;
                if (err?.retryLater) {
                  batch.submitRetryLater = true;
                  batch.throttleRetryCount = 0;
                  this._noteSubmitThrottle(state, nowMs, err, 0);
                  stopSubmits = true;
                  deferredByPace = true;
                } else {
                  batch.submitUncertain = true;
                  stopSubmits = true;
                }
                this._audit(state, "system", "payout_batch_uncertain", {
                  batchId,
                  tx: signed.tx,
                  error: err?.code || "broadcast_error",
                });
                if (stopSubmits) break;
              }
            }
          }
        }
      }

      const metrics = this._poolMetrics(state);
      summary.lowPoolAlert = metrics.lowPoolAlert;
      summary.payoutFollowUpAtMs = this._payoutFollowUpAt(state, nowMs, {
        deferredByPace: typeof deferredByPace === "boolean" ? deferredByPace : false,
        livePayoutDisabled: summary.livePayoutDisabled,
        poolRefreshFailed: summary.poolRefreshFailed,
        botGateUnavailable: summary.botGateUnavailable,
      });
      try {
        await pruneExpiredBotReplayRecords(this.storage, { now: this.now });
      } catch {
        // Do not log the raw error: storage errors can contain sensitive data.
        // Keep the records and retry on a later regular tick without changing alarm scheduling.
        console.error("thyreos_rewards_bot_replay_prune_failed: expired replay records could not be pruned; retrying on a later tick.");
      }
      try {
        await this._pruneRegistrationAttempts();
      } catch {
        console.error("thyreos_rewards_registration_attempt_prune_failed: expired registration attempt records could not be pruned; retrying on a later tick.");
      }
      await this._saveState(state);
      return summary;
    });
  }

  // ---------------- Operator / Admin Endpoints ----------------

  _flaggedExpiryReservations(state, { offset = 0, limit = 100, includeNextCursor = false } = {}) {
    const entries = [];
    const actions = Object.values(state.actions);
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      if (
        action.operatorFlag !== "uncertain_expiry_nonce_advanced" &&
        action.operatorFlag !== "uncertain_expiry_chain_unavailable"
      ) continue;
      const rewardStatuses = action.rewardIds.map((rid) => state.rewards[rid]?.status ?? null);
      entries.push({
        order: i,
        expiresAtMs: action.expiresAtMs,
        held: rewardStatuses.includes("reserved"),
        item: {
          actionId: action.actionId,
          app: action.app,
          builderId: action.builderId,
          rewardIds: [...action.rewardIds],
          rewardStatuses,
          expiresAt: new Date(action.expiresAtMs).toISOString(),
          reason: action.operatorFlag,
          reservationState: rewardStatuses.includes("reserved") ? "held" : "released",
        },
      });
    }
    entries.sort((a, b) =>
      Number(b.held) - Number(a.held) ||
      b.expiresAtMs - a.expiresAtMs ||
      b.order - a.order
    );
    const items = entries.slice(offset, offset + limit).map((entry) => entry.item);
    const result = {
      total: entries.length,
      items,
    };
    if (includeNextCursor) {
      const next = offset + items.length;
      result.nextCursor = next < entries.length ? String(next) : null;
    }
    return result;
  }

  async adminGetStatus({ offset = 0, limit = 100, includeNextCursor = false } = {}) {
    return this.enqueue(async () => {
      const state = await this._loadState();
      let chainReadOk = false;
      if (state.pool.reserveAddress && (state.pool.payoutWalletAddress || this.signer?.address)) {
        try {
          await this._refreshPoolBalancesLocked(state, this.now());
          await this._saveState(state);
          chainReadOk = true;
        } catch {
          chainReadOk = false;
        }
      }
      const m = this._poolMetrics(state);
      const reviewCount = Object.values(state.rewards).filter(
        (r) => r.status === "review" || r.status === "held" || (r.appealUsed && r.appeal?.decision === null),
      ).length;
      return {
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
        paused: state.paused,
        pauseReason: state.pauseReason,
        season: state.season,
        apps: state.apps,
        pool: {
          reserveAddress: state.pool.reserveAddress,
          payoutWalletAddress: state.pool.payoutWalletAddress,
          reserveBalance: m.reserve.toString(),
          payoutWalletBalance: m.hot.toString(),
          fundedTotal: m.funded.toString(),
          seasonFunding: m.seasonFunding.toString(),
          lastRefreshedAt: state.pool.lastRefreshedAt,
          chainReadOk,
          outstandingRewards: m.totalOutstandingRewards.toString(),
          effectiveOutstandingRewards: m.effectiveOutstandingRewards.toString(),
          outstandingFees: m.effectiveOutstandingFees.toString(),
          available: m.available.toString(),
          maxFeePerPayout: state.pool.maxFeePerPayout,
          lowPoolAlert: m.lowPoolAlert,
          buckets: {
            priority70: {
              cap: m.buckets.priority70.cap.toString(),
              used: m.buckets.priority70.used.toString(),
              remaining: m.buckets.priority70.remaining.toString(),
            },
            other30: {
              cap: m.buckets.other30.cap.toString(),
              used: m.buckets.other30.used.toString(),
              remaining: m.buckets.other30.remaining.toString(),
            },
          },
        },
        signerAddress: this.signer?.address ?? null,
        livePayoutEnabled: Boolean(this.broadcaster?.liveEnabled),
        botGate: this.botGate.describeStatus(),
        reviewQueueCount: reviewCount,
        flaggedExpiryReservations: this._flaggedExpiryReservations(state, { offset, limit, includeNextCursor }),
        recentAudit: state.auditLog.slice(-20),
      };
    });
  }

  async adminSetPause({ operatorId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["paused", "reason"]), "admin pause");
      if (typeof body.paused !== "boolean") {
        throw new ApiError(400, "invalid_request", "paused must be a boolean.");
      }
      const state = await this._loadState();
      state.paused = body.paused;
      state.pauseReason = typeof body.reason === "string" ? body.reason : null;
      this._audit(state, `operator:${operatorId}`, body.paused ? "paused" : "unpaused", {
        reason: state.pauseReason,
      });
      await this._saveState(state);
      return { paused: state.paused, pauseReason: state.pauseReason };
    });
  }

  async adminUpdateSeasonAndPool({ operatorId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(
        body,
        new Set([
          "seasonId",
          "status",
          "reserveAddress",
          "payoutWalletAddress",
          "maxFeePerPayout",
        ]),
        "admin season",
      );

      let nextReserveAddress;
      if (body.reserveAddress !== undefined) {
        nextReserveAddress = normalizeHex(body.reserveAddress, 32);
        if (!nextReserveAddress || isAllZeroHex(nextReserveAddress)) {
          throw new ApiError(400, "invalid_request", "reserveAddress must be a 64-char hex Thyreos address.");
        }
      }
      let nextPayoutWalletAddress;
      if (body.payoutWalletAddress !== undefined) {
        nextPayoutWalletAddress = normalizeHex(body.payoutWalletAddress, 32);
        if (!nextPayoutWalletAddress || isAllZeroHex(nextPayoutWalletAddress)) {
          throw new ApiError(400, "invalid_request", "payoutWalletAddress must be a 64-char hex Thyreos address.");
        }
      }
      let nextMaxFee;
      if (body.maxFeePerPayout !== undefined) {
        nextMaxFee = toBigIntSafe(body.maxFeePerPayout).toString();
      }
      if (body.seasonId) {
        assertClientId(body.seasonId, "seasonId");
      }
      if (body.status !== undefined && !["open", "closed"].includes(body.status)) {
        throw new ApiError(400, "invalid_request", "season status must be open or closed.");
      }

      const state = await this._loadState();
      const previousMaxFee = state.pool.maxFeePerPayout;
      const previousReserve = state.pool.reserveAddress;
      const previousPayout = state.pool.payoutWalletAddress;
      if (nextReserveAddress !== undefined && nextReserveAddress !== normalizeHex(previousReserve, 32)) {
        this._assertReserveAddressUnchanged(state, nextReserveAddress);
      }

      // Read live balances for the addresses this request would use, before applying any change.
      if (nextReserveAddress !== undefined) state.pool.reserveAddress = nextReserveAddress;
      if (nextPayoutWalletAddress !== undefined) state.pool.payoutWalletAddress = nextPayoutWalletAddress;
      let reserveBal;
      let hotBal;
      try {
        ({ reserveBal, hotBal } = await this._refreshPoolBalancesLocked(state, this.now()));
      } finally {
        state.pool.reserveAddress = previousReserve;
        state.pool.payoutWalletAddress = previousPayout;
      }
      const liveFunded = reserveBal + hotBal;

      const raisingFee =
        nextMaxFee !== undefined && BigInt(nextMaxFee) > BigInt(previousMaxFee || "0");
      if (raisingFee) {
        const nextFee = BigInt(nextMaxFee);
        let reservedRewards = 0n;
        let outstandingCount = 0n;
        for (const r of Object.values(state.rewards)) {
          if (!OUTSTANDING_REWARD_STATUSES.has(r.status)) continue;
          outstandingCount += 1n;
          reservedRewards += BigInt(r.reservedAmount || "0");
        }
        const pendingConsumeFees = Object.values(state.payoutBatches).filter(
          (b) => b.status === "paying" && b.nonceReplacement && !b.nonceReplacement.feeSettlement
        );
        if (reservedRewards + nextFee * (BigInt(outstandingCount) + BigInt(pendingConsumeFees.length)) > liveFunded) {
          throw new ApiError(
            503,
            "pool_insufficient",
            "Raising maxFeePerPayout would leave the pool unable to cover existing reservations.",
            { retryable: false },
          );
        }
      }
      if (body.status === "open" && liveFunded <= 0n) {
        throw new ApiError(
          409,
          "pool_insufficient",
          "Cannot open a season with zero on-chain funded pool balance.",
        );
      }

      if (nextReserveAddress !== undefined) state.pool.reserveAddress = nextReserveAddress;
      if (nextPayoutWalletAddress !== undefined) state.pool.payoutWalletAddress = nextPayoutWalletAddress;
      if (nextMaxFee !== undefined) state.pool.maxFeePerPayout = nextMaxFee;
      if (body.seasonId) state.season.id = body.seasonId;
      if (raisingFee) {
        for (const r of Object.values(state.rewards)) {
          if (OUTSTANDING_REWARD_STATUSES.has(r.status)) {
            r.reservedMaxFee = nextMaxFee;
          }
        }
        for (const b of Object.values(state.payoutBatches)) {
          const replacement = b.nonceReplacement;
          if (b.status === "paying" && replacement && !replacement.feeSettlement) {
            replacement.reservedFee = nextMaxFee;
          }
        }
      }
      if (body.status !== undefined) {
        state.season.status = body.status;
        if (body.status === "open") {
          state.season.openedAt = new Date(this.now()).toISOString();
          state.pool.seasonFunding = liveFunded.toString();
        } else {
          state.season.closedAt = new Date(this.now()).toISOString();
        }
      }

      this._audit(state, `operator:${operatorId}`, "season_pool_updated", {
        season: state.season,
        reserveAddress: state.pool.reserveAddress,
        payoutWalletAddress: state.pool.payoutWalletAddress,
        liveFunded: liveFunded.toString(),
      });
      await this._saveState(state);
      return { season: state.season, pool: state.pool };
    });
  }

  /**
   * Read-only accounting check before an operator moves tokens out of the reserve wallet on chain.
   * This service never executes reserve withdrawals itself.
   */
  async adminCheckWithdrawal({ body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["amount"]), "withdrawal check");
      const requested = toBigIntSafe(body.amount);
      const state = await this._loadState();
      await this._refreshPoolBalancesLocked(state, this.now());
      await this._saveState(state);
      const m = this._poolMetrics(state);
      const allowed = requested <= m.available;
      return {
        allowed,
        requestedAmount: requested.toString(),
        maxSafeWithdrawal: m.available.toString(),
        fundedTotal: m.funded.toString(),
        effectiveOutstanding: m.effectiveTotalOutstanding.toString(),
        reserveBalance: m.reserve.toString(),
        payoutWalletBalance: m.hot.toString(),
        servicePaused: state.paused === true,
        withdrawOnlyWhilePaused: true,
        note: "Accounting check only. This service does not execute on-chain reserve withdrawals. Operators may withdraw from the pool only while the service is paused.",
      };
    });
  }

  async adminSetAppEnabled({ operatorId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["app", "enabled", "verifiedNote"]), "admin apps");
      if (!ALLOWED_APPS.includes(body.app) || typeof body.enabled !== "boolean") {
        throw new ApiError(400, "invalid_request", "Invalid app or enabled boolean.");
      }
      if (body.enabled && (body.app === "pos" || body.app === "migration")) {
        assertText(body.verifiedNote, "verifiedNote", 500);
      }
      const state = await this._loadState();
      state.apps[body.app] = {
        enabled: body.enabled,
        verifiedNote: body.verifiedNote ?? state.apps[body.app]?.verifiedNote ?? null,
      };
      this._audit(state, `operator:${operatorId}`, "app_toggled", {
        app: body.app,
        enabled: body.enabled,
      });
      await this._saveState(state);
      return { app: body.app, ...state.apps[body.app] };
    });
  }

  async adminProvisionBuilder({ operatorId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(
        body,
        new Set(["builderId", "payoutWallet", "humanCheckPassed", "excluded", "teamAllowance"]),
        "admin builder",
      );
      const payoutWallet = normalizeHex(body.payoutWallet, 32);
      if (!payoutWallet || isAllZeroHex(payoutWallet)) {
        throw new ApiError(400, "invalid_request", "payoutWallet must be a 64-char hex Thyreos address.");
      }
      const state = await this._loadState();
      const existingOwner = state.walletToBuilder[payoutWallet];
      let builderId = body.builderId || existingOwner || null;
      if (existingOwner && existingOwner !== builderId) {
        throw new ApiError(409, "link_conflict", "payoutWallet is already assigned to another builder.");
      }
      const existing = builderId ? state.builders[builderId] : null;
      if (!existing && body.humanCheckPassed !== true) {
        throw new ApiError(400, "invalid_request", "humanCheckPassed must be true when provisioning a builder.");
      }
      if (!builderId) builderId = this._nextId(state, "builder", "bld");
      const builder = existing || {
        builderId,
        payoutWallet,
        wallets: [payoutWallet],
        agents: [],
        humanCheckPassed: true,
        excluded: false,
        teamAllowance: null,
        createdAt: new Date(this.now()).toISOString(),
      };
      if (body.excluded !== undefined) builder.excluded = Boolean(body.excluded);
      if (body.teamAllowance !== undefined) {
        builder.teamAllowance = body.teamAllowance
          ? {
              routinePer24h: toBigIntSafe(body.teamAllowance.routinePer24h).toString(),
              seasonTotal: toBigIntSafe(body.teamAllowance.seasonTotal).toString(),
              note: String(body.teamAllowance.note || ""),
            }
          : null;
      }
      state.builders[builderId] = builder;
      state.walletToBuilder[payoutWallet] = builderId;
      this._audit(state, `operator:${operatorId}`, "builder_provisioned", {
        builderId,
        payoutWallet,
        excluded: builder.excluded,
      });
      await this._saveState(state);
      return builder;
    });
  }

  async adminSetAttestation({ operatorId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(
        body,
        new Set(["builderId", "agentId", "projectFingerprint", "expiresAt", "denied", "revoked", "denylistTarget"]),
        "admin attestation",
      );
      let fp = null;
      let expMs = null;
      if (body.builderId && body.agentId && body.projectFingerprint) {
        fp = normalizeHex(body.projectFingerprint, 32);
        if (!fp) throw new ApiError(400, "invalid_request", "Invalid projectFingerprint.");
        expMs = Date.parse(body.expiresAt);
        if (!Number.isFinite(expMs)) throw new ApiError(400, "invalid_request", "Invalid expiresAt.");
      }
      const state = await this._loadState();
      if (body.denylistTarget) {
        const key = String(body.denylistTarget).toLowerCase();
        if (body.denied === false) delete state.denylist[key];
        else state.denylist[key] = { at: new Date(this.now()).toISOString(), by: operatorId };
      }
      if (body.builderId && body.agentId && body.projectFingerprint) {
        const key = `${body.builderId}:${body.agentId}:${fp}`;
        state.attestations[key] = {
          builderId: body.builderId,
          agentId: body.agentId,
          projectFingerprint: fp,
          expiresAtMs: expMs,
          denied: Boolean(body.denied),
          revoked: Boolean(body.revoked),
          recordedBy: operatorId,
        };
      }
      this._audit(state, `operator:${operatorId}`, "attestation_updated", {
        builderId: body.builderId ?? null,
        denylistTarget: body.denylistTarget ?? null,
      });
      await this._saveState(state);
      return { ok: true };
    });
  }

  async adminListReviews() {
    return this.enqueue(async () => {
      const state = await this._loadState();
      const items = Object.values(state.rewards)
        .filter((r) => r.status === "review" || r.status === "held" || (r.appealUsed && r.appeal?.decision === null))
        .map((r) => {
          const action = state.actions[r.actionId];
          return {
            ...this._formatReward(r),
            actionId: r.actionId,
            builderId: r.builderId,
            projectId: r.projectId,
            tx: action?.tx ?? null,
            milestoneEvidence: action?.milestoneEvidence ?? null,
            appeal: r.appeal,
            independentReuseCount:
              r.rule === "B4"
                ? this._countIndependentB4Reuses(state, r.builderId, r.projectId)
                : null,
          };
        });
      return { items };
    });
  }





  _isUnadmittedPaying(batch) {
    if (!batch || batch.status !== "paying") return false;
    if (batch.nonceReplacement) return true;
    if (batch.submitAdmitted === true) return false;
    if (batch.admissionTracked === true) return true;
    return batch.submitRetryLater === true || batch.submitUncertain === true || batch.submitRetryExhausted === true || batch.submitRefused === true;
  }

  _lowestUnadmitted(state, signerAddress) {
    const open = Object.values(state.payoutBatches)
      .filter((b) => b.signerAddress === signerAddress && this._isUnadmittedPaying(b))
      .sort((a, b) => a.nonce - b.nonce);
    return open[0] || null;
  }

  _clearAdmissionBlocks(batch) {
    batch.submitAdmitted = true;
    batch.submitRetryLater = false;
    batch.submitUncertain = false;
    batch.submitRetryExhausted = false;
    batch.submitRefused = false;
    batch.retryRefusalLogged = null;
  }

  _auditRetryRefusalOnce(state, batch, reason) {
    if (batch.retryRefusalLogged === reason) return;
    batch.retryRefusalLogged = reason;
    this._audit(state, "system", "payout_batch_retry_refused", {
      batchId: batch.batchId,
      tx: batch.tx,
      reason,
    });
  }


  _payoutFollowUpAt(state, nowMs, flags) {
    if (state.paused || state.season?.status !== "open") return null;
    if (!this.broadcaster?.liveEnabled || flags.livePayoutDisabled || flags.poolRefreshFailed || flags.botGateUnavailable) return null;
    if (!flags.deferredByPace) return null;
    const blocker = this.signer ? this._lowestUnadmitted(state, this.signer.address) : null;
    const retryEligible = Boolean(
      blocker &&
      blocker.submitRetryLater === true &&
      blocker.submitRefused !== true &&
      blocker.submitUncertain !== true &&
      blocker.submitRetryExhausted !== true &&
      blocker.signedTx &&
      !this._rebroadcastRefusal(state, blocker, nowMs)
    );
    if (retryEligible) {
      try {
        this._assertRebroadcastPinned(blocker, blocker.signedTx);
      } catch {
        return null;
      }
    }
    const approvedWaiting = Object.values(state.rewards).some((r) => r.status === "approved");
    if (blocker && !retryEligible) return null;
    if (!retryEligible && !approvedWaiting) return null;
    const gate = state.payoutSubmit || { lastSubmitAtMs: 0, backoffUntilMs: 0 };
    const pacedAt = gate.lastSubmitAtMs ? gate.lastSubmitAtMs + PAYOUT_SUBMIT_MIN_INTERVAL_MS : nowMs + PAYOUT_SUBMIT_MIN_INTERVAL_MS;
    const backoffAt = gate.backoffUntilMs || 0;
    const at = Math.max(pacedAt, backoffAt, nowMs + 1000);
    return at;
  }

  _submitGate(state, nowMs) {
    const gate = state.payoutSubmit || { lastSubmitAtMs: 0, backoffUntilMs: 0 };
    if (nowMs < (gate.backoffUntilMs || 0)) return "backoff";
    if (gate.lastSubmitAtMs && nowMs - gate.lastSubmitAtMs < PAYOUT_SUBMIT_MIN_INTERVAL_MS) return "paced";
    return null;
  }

  _noteSubmitAttempt(state, nowMs) {
    state.payoutSubmit = state.payoutSubmit || { lastSubmitAtMs: 0, backoffUntilMs: 0 };
    state.payoutSubmit.lastSubmitAtMs = nowMs;
  }

  _noteSubmitThrottle(state, nowMs, err, retryCount = 0) {
    state.payoutSubmit = state.payoutSubmit || { lastSubmitAtMs: 0, backoffUntilMs: 0 };
    const requested = Number(err?.retryAfterMs) > 0 ? Number(err.retryAfterMs) : PAYOUT_SUBMIT_BACKOFF_MS;
    const base = Math.max(requested, PAYOUT_SUBMIT_BACKOFF_MS);
    const grown = base * (2 ** Math.max(0, retryCount));
    const wait = Math.min(grown, PAYOUT_SUBMIT_MAX_BACKOFF_MS);
    state.payoutSubmit.backoffUntilMs = nowMs + wait;
  }

  _auditRetryFailureOnce(state, batch, error) {
    if (batch.retryFailureLogged === error) return;
    batch.retryFailureLogged = error;
    this._audit(state, "system", "payout_batch_retry_failed", {
      batchId: batch.batchId,
      tx: batch.tx,
      error,
    });
  }

  async _priorPayoutMayStillLand(state, reward, replacementTx) {
    const batch = reward.payoutBatchId ? state.payoutBatches[reward.payoutBatchId] : null;
    const tx = reward.payoutTx || batch?.tx || null;
    if (!tx) return false;
    if (reward.status === "paid" || batch?.status === "paid") return true;
    if (batch?.status === "failed" || reward.reason === "payout_tx_failed") return true;
    if (batch) {
      const outcome = await this._classifyStalledPayout(batch);
      if (outcome.included || outcome.failed || outcome.paid) return true;
    }
    const candidate = replacementTx || batch?.replacementProof?.replacementTx;
    if (!candidate || !batch) return true;
    try {
      const proof = await this._verifyReplacementConsumer(batch, candidate);
      batch.replacementProof = proof;
      return false;
    } catch (err) {
      if (err?.status === 503 || err?.code === "chain_unavailable") throw err;
      return true;
    }
  }

  async _classifyStalledPayout(batch) {
    if (!this.signer?.address) {
      throw new ApiError(503, "chain_unavailable", "Payout signer is not configured.", { retryable: true });
    }
    if (!batch?.signerAddress || batch.signerAddress !== this.signer.address) {
      throw new ApiError(
        409,
        "invalid_state",
        "Stalled payout signer address is missing or differs from the current signer.",
      );
    }
    let txInfo;
    let nonceInfo;
    let finalityInfo;
    try {
      // Read the nonce before the transaction so a payout that lands between the
      // reads cannot look absent while the nonce has already advanced.
      nonceInfo = await this.chainClient.getNonce(batch.signerAddress);
      txInfo = await this.chainClient.getTransaction(batch.tx);
      finalityInfo = await this.chainClient.getFinality(batch.tx);
    } catch {
      throw new ApiError(503, "chain_unavailable", "Could not read payout transaction, finality, or nonce.", {
        retryable: true,
      });
    }
    if (txInfo.included && !txInfo.failed && txInfo.finality === "NODE-CLAIMED FINAL") {
      return { dead: false, paid: true, included: true, failed: false };
    }
    // included:false, even with an advanced nonce, is not proof that this payout
    // cannot still land. A different transaction must be verified on chain.
    return {
      dead: false,
      paid: false,
      included: txInfo.included === true || finalityInfo.included === true,
      failed: txInfo.failed === true || finalityInfo.failed === true,
      nonceConfirmed: nonceInfo.confirmed,
    };
  }

  async _verifyReplacementConsumer(batch, replacementTx) {
    const candidate = normalizeHex(replacementTx, 32);
    if (!candidate) {
      throw new ApiError(400, "invalid_request", "replacementTx must be a 32-byte transaction id.");
    }
    if (candidate === normalizeHex(batch.tx, 32)) {
      throw new ApiError(409, "invalid_state", "replacementTx must be a different transaction from the stalled payout.");
    }
    let txInfo;
    let finalityInfo;
    try {
      txInfo = await this.chainClient.getTransaction(candidate);
      finalityInfo = await this.chainClient.getFinality(candidate);
    } catch {
      throw new ApiError(503, "chain_unavailable", "Could not read the replacement transaction.", { retryable: true });
    }
    const refuse = (message) => {
      throw new ApiError(409, "invalid_state", message);
    };
    const payload = typeof txInfo.payload === "string" && /^[0-9a-fA-F]{240}$/.test(txInfo.payload)
      ? txInfo.payload.toLowerCase()
      : null;
    if (!payload) {
      refuse("replacementTx payload is missing or is not 120 bytes; release stays held.");
    }
    const payloadBytes = hexToBytes(payload);
    const amountBytes = payloadBytes.slice(96, 112);
    const zeroAmount = amountBytes.every((byte) => byte === 0);
    const expectedId = zeroAmount ? computeAnchorTxIdFromPayload(payloadBytes) : computeTransferTxId(payloadBytes);
    if (expectedId !== candidate) {
      refuse("replacementTx does not match the transaction id of its payload.");
    }
    if (payload.slice(0, 64) !== PINNED_CHAIN_ID) {
      refuse("replacementTx payload is not for the pinned Thyreos testnet chain.");
    }
    const reportedTx = normalizeHex(txInfo.reportedTx, 32);
    const reportedFinalityTx = normalizeHex(finalityInfo.reportedTx, 32);
    if (reportedTx !== candidate || reportedFinalityTx !== candidate) {
      refuse("Inclusion and finality responses do not identify the requested replacement transaction.");
    }
    if (txInfo.included !== true || finalityInfo.included !== true) {
      refuse("Inclusion and finality responses do not both say the replacement is included.");
    }
    const txLabel = txInfo.finality || "";
    const finalityLabel = finalityInfo.label || "";
    if (txLabel !== "NODE-CLAIMED FINAL" || finalityLabel !== "NODE-CLAIMED FINAL") {
      refuse("Inclusion and finality responses do not both say NODE-CLAIMED FINAL.");
    }
    if (txInfo.failed || finalityInfo.failed) {
      refuse("replacementTx is marked failed.");
    }
    const txBlock = txInfo.blockHeight === null || txInfo.blockHeight === undefined ? NaN : Number(txInfo.blockHeight);
    const finalityTip = finalityInfo.height === null || finalityInfo.height === undefined ? NaN : Number(finalityInfo.height);
    const finalityConfirmations = Number(finalityInfo.confirmations);
    if (!Number.isInteger(txBlock) || txBlock < 0 || !Number.isInteger(finalityTip) || !Number.isInteger(finalityConfirmations)) {
      refuse("Inclusion and finality responses do not expose a comparable block.");
    }
    const finalityBlock = finalityTip - finalityConfirmations;
    if (finalityBlock !== txBlock) {
      refuse("Inclusion and finality responses do not agree on the replacement block.");
    }
    const readLe = (bytes) => {
      let value = 0n;
      for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
      return value;
    };
    const sender = payload.slice(64, 128);
    const recipient = payload.slice(128, 192);
    const nonceValue = readLe(payloadBytes.slice(112, 120));
    if (nonceValue > BigInt(Number.MAX_SAFE_INTEGER)) {
      refuse("replacementTx nonce is outside the supported range.");
    }
    const nonce = Number(nonceValue);
    if (sender !== batch.signerAddress || nonce !== Number(batch.nonce)) {
      refuse("replacementTx is not a confirmed different transaction from the same sender at the same nonce.");
    }
    if (!zeroAmount && recipient === normalizeHex(batch.recipient, 32)) {
      refuse("replacementTx paid the same recipient; release is refused.");
    }
    const replacement = batch.nonceReplacement;
    const amount = readLe(amountBytes);
    if (
      replacement?.kind === "reserve_transfer" &&
      candidate === normalizeHex(replacement.tx, 32) &&
      (recipient !== replacement.reserveAddress || amount !== 1n)
    ) {
      refuse("replacementTx does not match the reserve transfer recorded when it was issued; release stays held.");
    }
    return { replacementTx: candidate, sender, nonce, recipient, blockHeight: txBlock };
  }

  _rebroadcastRefusal(state, batch, nowMs) {
    if (!this.signer?.address || !batch?.signerAddress || batch.signerAddress !== this.signer.address) {
      return "signer_mismatch";
    }
    for (const rid of batch.rewardIds || []) {
      const reward = state.rewards[rid];
      const action = reward ? state.actions[reward.actionId] : null;
      if (!reward || !action || this._isPartyDenylisted(state, action)) {
        return "denylist_or_excluded";
      }
      const ruleDef = REWARD_RULES[reward.rule];
      if (ruleDef?.kind === "milestone") {
        const attState = this._attestationState(state, action, nowMs);
        const override = reward.review?.operatorAttestationOverride === true;
        const ok = override ? attState === "missing" || attState === "valid" : attState === "valid";
        if (!ok) return "attestation_failed";
      }
    }
    return null;
  }

  _assertRebroadcastPinned(batch, signed) {
    let payload = null;
    if (typeof signed?.payloadHex === "string" && /^[0-9a-fA-F]{240}$/.test(signed.payloadHex)) {
      payload = hexToBytes(signed.payloadHex);
    }
    const fail = (code, message) => {
      throw new ApiError(409, code, message, { retryable: false });
    };
    if (!payload) {
      fail("invalid_state", "Stored payout payload is missing or invalid; rebroadcast is refused.");
    }
    if (
      signed.payloadHex.slice(0, 64).toLowerCase() !== PINNED_CHAIN_ID ||
      (signed.chainId !== undefined && signed.chainId !== PINNED_CHAIN_ID) ||
      (signed.networkId !== undefined && signed.networkId !== PINNED_NETWORK_ID)
    ) {
      fail("wrong_network", "Stored payout does not match the pinned Thyreos testnet; rebroadcast is refused.");
    }
    const txId = computeTransferTxId(payload);
    if (txId !== batch.tx || signed.tx !== batch.tx) {
      fail("tx_mismatch", "Stored payout transaction id does not match its payload; rebroadcast is refused.");
    }
    const readLe = (bytes) => {
      let value = 0n;
      for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
      return value;
    };
    const to = signed.payloadHex.slice(128, 192).toLowerCase();
    if (
      signed.to !== to ||
      String(signed.amount) !== readLe(payload.slice(96, 112)).toString() ||
      String(signed.nonce) !== readLe(payload.slice(112, 120)).toString()
    ) {
      fail("tx_mismatch", "Stored payout transfer fields do not match its payload; rebroadcast is refused.");
    }
  }



  _assertNonceReplacement(batch, replacement) {
    const signed = replacement?.signedTx;
    const fail = (message) => {
      throw new ApiError(409, "tx_mismatch", message, { retryable: false });
    };
    let payload = null;
    if (typeof signed?.payloadHex === "string" && /^[0-9a-fA-F]{240}$/.test(signed.payloadHex)) {
      payload = hexToBytes(signed.payloadHex);
    }
    if (!payload) fail("Stored nonce replacement payload is missing or invalid; nonce consumption is refused.");
    if (
      signed.payloadHex.slice(0, 64).toLowerCase() !== PINNED_CHAIN_ID ||
      (signed.chainId !== undefined && signed.chainId !== PINNED_CHAIN_ID) ||
      (signed.networkId !== undefined && signed.networkId !== PINNED_NETWORK_ID)
    ) {
      throw new ApiError(409, "wrong_network", "Stored nonce replacement does not match the pinned Thyreos testnet.", { retryable: false });
    }
    const txId = computeTransferTxId(payload);
    if (txId !== replacement.tx || signed.tx !== replacement.tx) {
      fail("Stored nonce replacement transaction id does not match its payload.");
    }
    const readLe = (bytes) => {
      let value = 0n;
      for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
      return value;
    };
    const sender = signed.payloadHex.slice(64, 128).toLowerCase();
    const to = signed.payloadHex.slice(128, 192).toLowerCase();
    const amount = readLe(payload.slice(96, 112));
    const nonce = readLe(payload.slice(112, 120));
    if (
      signed.to !== to ||
      String(signed.amount) !== amount.toString() ||
      String(signed.nonce) !== nonce.toString()
    ) {
      fail("Stored nonce replacement transfer fields do not match its payload.");
    }
    const signerAddress = String(this.signer.address).toLowerCase();
    const recorded = replacement.reserveAddress;
    if (
      replacement.kind !== "reserve_transfer" ||
      typeof recorded !== "string" ||
      !/^[0-9a-f]{64}$/.test(recorded) ||
      isAllZeroHex(recorded) ||
      recorded === signerAddress ||
      recorded === normalizeHex(batch.recipient, 32) ||
      sender !== signerAddress ||
      to !== recorded ||
      amount !== 1n ||
      nonce !== BigInt(batch.nonce)
    ) {
      fail("Stored nonce replacement is not a transfer of 1 to the operator reserve address recorded when it was issued, at the blocked nonce.");
    }
  }

  _assertOperatorReserve(state, batch) {
    const raw = state.pool?.reserveAddress;
    const fail = (message) => {
      throw new ApiError(409, "invalid_state", message, { retryable: false });
    };
    if (raw === null || raw === undefined || raw === "") {
      fail("Operator reserve address is not set; nonce consumption is refused.");
    }
    const reserve = typeof raw === "string" && /^[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : null;
    if (!reserve || isAllZeroHex(reserve)) {
      fail("Operator reserve address is invalid; nonce consumption is refused.");
    }
    if (reserve === normalizeHex(this.signer.address, 32) || reserve === normalizeHex(batch.signerAddress, 32)) {
      fail("Operator reserve address equals the payout signer; nonce consumption is refused.");
    }
    const blocked = new Set([normalizeHex(batch.recipient, 32)]);
    for (const rid of batch.rewardIds || []) {
      const reward = state.rewards[rid];
      const action = reward ? state.actions[reward.actionId] : null;
      if (action?.payoutWallet) blocked.add(normalizeHex(action.payoutWallet, 32));
    }
    if (blocked.has(reserve)) {
      fail("Operator reserve address equals the blocked recipient; nonce consumption is refused.");
    }
    if (this._denylistHas(state, reserve)) {
      fail("Operator reserve address is denylisted; nonce consumption is refused.");
    }
    const ownerId = state.walletToBuilder?.[reserve];
    const owner = ownerId ? state.builders[ownerId] : null;
    if (this._denylistHas(state, ownerId) || owner?.excluded) {
      fail("Operator reserve address belongs to a denylisted or excluded party; nonce consumption is refused.");
    }
    for (const [bid, b] of Object.entries(state.builders)) {
      if (normalizeHex(b.payoutWallet, 32) === reserve || (Array.isArray(b.wallets) && b.wallets.some((w) => normalizeHex(w, 32) === reserve))) {
        if (b.excluded || this._denylistHas(state, bid)) {
          fail("Operator reserve address belongs to a denylisted or excluded party; nonce consumption is refused.");
        }
      }
    }
    return reserve;
  }

  async _consumeBlockedNonceLocked(state, batch, operatorId, body, outcome) {
    if (state.paused) {
      throw new ApiError(503, "service_paused", "Service is paused; nonce consumption is refused.", { retryable: false });
    }
    if (outcome.included || outcome.failed || outcome.paid) {
      throw new ApiError(409, "invalid_state", "The original payout is included on chain; nonce consumption is refused.");
    }
    if (!this.signer || !this.broadcaster?.liveEnabled) {
      throw new ApiError(503, "live_payout_disabled", "Live payout is disabled; nonce consumption is refused.");
    }
    if (!batch.signerAddress || batch.signerAddress !== this.signer.address) {
      throw new ApiError(409, "invalid_state", "Nonce consumption is refused because the batch signer does not match this payout signer.");
    }
    if (!batch.nonceReplacement) {
      const denylisted = (batch.rewardIds || []).some((rid) => {
        const reward = state.rewards[rid];
        const action = reward ? state.actions[reward.actionId] : null;
        return !action || this._isPartyDenylisted(state, action);
      });
      if (!denylisted) {
        throw new ApiError(409, "invalid_state", "Nonce consumption is only for a payout whose party is denylisted.");
      }
    }
    if (!batch.nonceReplacement) {
      if (batch.submitAdmitted === true) {
        throw new ApiError(409, "invalid_state", "The original payout was already admitted; nonce consumption is refused.", { retryable: false });
      }
      const explicitUnadmitted = batch.submitRetryLater === true || batch.submitUncertain === true ||
        batch.submitRetryExhausted === true || batch.submitRefused === true;
      if (batch.admissionTracked !== true && !explicitUnadmitted) {
        throw new ApiError(409, "invalid_state", "The legacy original payout has no record showing it was unadmitted; nonce consumption is refused.", { retryable: false });
      }
    }
    const reserveAddress = this._assertOperatorReserve(state, batch);
    if (batch.nonceReplacement) {
      this._assertNonceReplacement(batch, batch.nonceReplacement);
      if (batch.nonceReplacement.reserveAddress !== reserveAddress) {
        throw new ApiError(409, "invalid_state", "The operator reserve address changed after this nonce replacement was issued; nonce consumption is refused.", { retryable: false });
      }
    }
    const lower = this._lowestUnadmitted(state, this.signer.address);
    if (lower && lower.batchId !== batch.batchId && lower.nonce < batch.nonce) {
      throw new ApiError(409, "invalid_state", "A lower nonce from this signer is still unadmitted.");
    }
    const nowMs = this.now();
    if (!batch.nonceReplacement) {
      if (this._submitGate(state, nowMs)) {
        throw new ApiError(503, "rate_limited", "Payout submissions are paced; retry nonce consumption later.", { retryable: true });
      }
      await this._refreshPoolBalancesLocked(state, this.now());
      if (batch.status !== "paying" || batch.onChainDebited) {
        throw new ApiError(409, "invalid_state", "The original payout is included on chain; nonce consumption is refused.");
      }
      const feeRaw = state.pool.maxFeePerPayout ?? "0";
      if (!/^[0-9]+$/.test(String(feeRaw))) {
        throw new ApiError(503, "invalid_state", "Configured maximum payout fee is invalid; nonce consumption is refused.");
      }
      const consumeFee = BigInt(feeRaw);
      const metrics = this._poolMetrics(state);
      if (metrics.funded < metrics.effectiveTotalOutstanding + consumeFee) {
        throw new ApiError(503, "pool_insufficient", "The pool cannot cover the fee for the nonce consumption transfer; nonce consumption is refused.");
      }
      // The original and replacement share a nonce. Other paying batches may still debit the hot wallet.
      let otherHot = 0n;
      for (const other of Object.values(state.payoutBatches)) {
        if (other.batchId === batch.batchId || other.status !== "paying" || other.onChainDebited) continue;
        if (other.nonceReplacement) {
          if (other.nonceReplacement.onChainDebited !== true) {
            otherHot += 1n + BigInt(other.nonceReplacement.reservedFee || "0");
          }
        } else {
          otherHot += BigInt(other.amount || "0");
        }
      }
      if (metrics.hot < 1n + consumeFee + otherHot) {
        throw new ApiError(503, "pool_insufficient", "The payout wallet cannot cover 1 token and the fee for the reserve transfer; nonce consumption is refused.");
      }
      const signed = this.signer.signTransfer({
        to: reserveAddress,
        amount: 1n,
        nonce: batch.nonce,
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
      });
      const issued = {
        tx: signed.tx,
        kind: "reserve_transfer",
        reserveAddress,
        amount: "1",
        reservedFee: consumeFee.toString(),
        feeSettlement: null,
        signedTx: {
          tx: signed.tx,
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
          to: signed.to,
          amount: signed.amount,
          nonce: signed.nonce,
          signatureHex: signed.signatureHex,
          verifyingKeyHex: signed.verifyingKeyHex,
          payloadHex: signed.payloadHex,
        },
        issuedAt: new Date(nowMs).toISOString(),
        admitted: false,
        onChainDebited: false,
      };
      this._assertNonceReplacement(batch, issued);
      batch.nonceReplacement = issued;
      batch.submitRetryLater = false;
      this._audit(state, "operator:" + operatorId, "payout_nonce_replacement_issued", {
        batchId: batch.batchId,
        tx: batch.tx,
        replacementTx: signed.tx,
        reason: body.reason,
        kind: "reserve_transfer",
        reserveAddress,
        amount: "1",
        reservedFee: consumeFee.toString(),
      });
      await this._saveState(state);
    }
    this._assertNonceReplacement(batch, batch.nonceReplacement);
    if (batch.nonceReplacement.admitted === true) {
      return { batchId: batch.batchId, status: batch.status, mode: "consume_nonce", replacementTx: batch.nonceReplacement.tx };
    }
    const stored = batch.nonceReplacement.signedTx;
    if (this._submitGate(state, this.now())) {
      throw new ApiError(503, "rate_limited", "Payout submissions are paced; retry nonce consumption later.", { retryable: true });
    }
    try {
      this._noteSubmitAttempt(state, this.now());
      await this.broadcaster.submitTransfer({
        ...stored,
        networkId: stored.networkId ?? PINNED_NETWORK_ID,
        chainId: stored.chainId ?? PINNED_CHAIN_ID,
      });
      batch.nonceReplacement.admitted = true;
    } catch (err) {
      if (err?.retryLater) {
        this._noteSubmitThrottle(state, this.now(), err, batch.nonceReplacement.throttleRetryCount || 0);
        batch.nonceReplacement.throttleRetryCount = (batch.nonceReplacement.throttleRetryCount || 0) + 1;
      }
      this._audit(state, "operator:" + operatorId, "payout_nonce_replacement_uncertain", {
        batchId: batch.batchId,
        replacementTx: batch.nonceReplacement.tx,
        error: err?.code || "broadcast_error",
      });
      await this._saveState(state);
      throw new ApiError(503, err?.code || "broadcast_error", "Nonce replacement submission did not complete.", { retryable: true });
    }
    this._audit(state, "operator:" + operatorId, "payout_nonce_replacement_submitted", {
      batchId: batch.batchId,
      replacementTx: batch.nonceReplacement.tx,
      reason: body.reason,
    });
    await this._saveState(state);
    return { batchId: batch.batchId, status: batch.status, mode: "consume_nonce", replacementTx: batch.nonceReplacement.tx };
  }

  async adminRecoverBatch({ operatorId, batchId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(body, new Set(["mode", "reason", "replacementTx"]), "batch recovery");
      if (body.mode !== "rebroadcast" && body.mode !== "release" && body.mode !== "consume_nonce") {
        throw new ApiError(400, "invalid_request", "mode must be rebroadcast, release, or consume_nonce.");
      }
      assertText(body.reason, "reason", 500);
      const state = await this._loadState();
      const batch = state.payoutBatches[batchId];
      if (!batch) throw new ApiError(404, "not_found", "Payout batch not found.");
      if (batch.status !== "paying") {
        throw new ApiError(409, "invalid_state", "Only a batch stalled in paying can be recovered.");
      }
      const outcome = await this._classifyStalledPayout(batch);
      if (outcome.paid) {
        throw new ApiError(409, "invalid_state", "Payout transaction is already final.");
      }

      if (body.mode === "consume_nonce") {
        return await this._consumeBlockedNonceLocked(state, batch, operatorId, body, outcome);
      }

      if (body.mode === "release") {
        if (outcome.included || outcome.failed) {
          throw new ApiError(
            409,
            "invalid_state",
            "The original payout is included on chain; release is refused.",
          );
        }
        if (body.replacementTx === undefined) {
          throw new ApiError(
            409,
            "invalid_state",
            "included:false is not proof the payout failed. Release needs a replacementTx that the chain confirms used this nonce.",
          );
        }
        const proof = await this._verifyReplacementConsumer(batch, body.replacementTx);
        batch.replacementProof = proof;
        batch.status = "released";
        batch.releasedAt = new Date(this.now()).toISOString();
        if (batch.nonceReplacement) {
          const replacement = batch.nonceReplacement;
          if (replacement.reservedFee === undefined && replacement.kind === "reserve_transfer") {
            replacement.reservedFee = String(state.pool.maxFeePerPayout || "0");
          }
          this._finishNonceReplacementFee(
            batch,
            proof.replacementTx === replacement.tx ? "settled" : "released",
          );
        }
        for (const rid of batch.rewardIds) {
          const reward = state.rewards[rid];
          if (reward && reward.status === "paying") {
            const action = state.actions[reward.actionId];
            const denylisted = action ? this._isPartyDenylisted(state, action) : true;
            if (denylisted || batch.nonceReplacement) {
              reward.status = "held";
              reward.reason = denylisted ? "attestation_or_denylist_failed" : "nonce_consumed_reward_held";
            } else {
              reward.status = "approved";
              reward.reason = "stalled_payout_released";
            }
            reward.payoutBatchId = null;
            reward.payoutTx = null;
          }
          if (reward) this._rebindUniquenessIndexes(state, reward.actionId);
        }
        const reserveReplacement = batch.nonceReplacement?.kind === "reserve_transfer" ? batch.nonceReplacement : null;
        let reserveTransfer = null;
        if (reserveReplacement) {
          const isIssued = proof.replacementTx === reserveReplacement.tx;
          reserveTransfer = isIssued
            ? {
                replacementTx: proof.replacementTx,
                amount: "1",
                reserveAddress: reserveReplacement.reserveAddress,
                destinationIsCurrentReserve: reserveReplacement.reserveAddress === state.pool.reserveAddress,
              }
            : {
                replacementTx: proof.replacementTx,
                amount: null,
                reserveAddress: null,
                destinationIsCurrentReserve: false,
              };
          reserveReplacement.releaseAccounting = reserveTransfer;
          // Pool totals come from live balances of the current reserve and payout wallets.
          // A final release proof removed the pending hot-wallet reservation above.
          await this._refreshPoolBalancesLocked(state, this.now());
        }
        this._audit(state, `operator:${operatorId}`, "payout_batch_released", {
          batchId,
          tx: batch.tx,
          reason: body.reason,
          replacementTx: proof.replacementTx,
          ...(reserveTransfer ? { reserveTransfer } : {}),
        });
        await this._saveState(state);
        return { batchId, status: batch.status, mode: "release" };
      }

      if (batch.replacementProof || batch.nonceReplacement) {
        throw new ApiError(
          409,
          "invalid_state",
          "A replacement for this payout nonce has been issued; rebroadcast of the original transfer is refused.",
        );
      }
      if (state.paused) {
        throw new ApiError(503, "service_paused", "Service is paused; rebroadcast is refused.", { retryable: false });
      }
      const nowMs = this.now();
      const refusal = this._rebroadcastRefusal(state, batch, nowMs);
      if (refusal === "denylist_or_excluded" || refusal === "signer_mismatch") {
        throw new ApiError(
          409,
          "invalid_state",
          "Rebroadcast refused because a reward party is denylisted or excluded.",
        );
      }
      if (refusal === "attestation_failed") {
        throw new ApiError(
          409,
          "invalid_state",
          "Rebroadcast refused because milestone attestation is denied, revoked, expired, or missing.",
        );
      }
      if (refusal) {
        throw new ApiError(409, "invalid_state", "Rebroadcast refused.");
      }
      const rebroadcastGate = await this._checkBatchBotGateStatus(state, batch, nowMs, "payout_rebroadcast");
      if (!rebroadcastGate.ok) {
        if (rebroadcastGate.unconfigured) {
          throw new ApiError(503, "bot_gate_unconfigured", rebroadcastGate.reason, { retryable: false });
        }
        throw new ApiError(
          409,
          "invalid_state",
          "Rebroadcast refused because a roster bot failed the bot registration gate: " + rebroadcastGate.reason,
          { details: { gateCode: rebroadcastGate.code } },
        );
      }
      if (!this.broadcaster) {
        throw new ApiError(503, "live_payout_disabled", "Payout broadcaster is not configured.");
      }
      let signed = batch.signedTx;
      if (!signed?.signatureHex || !signed?.verifyingKeyHex) {
        if (!this.signer) {
          throw new ApiError(503, "chain_unavailable", "Cannot rebuild the stalled signed transaction.");
        }
        signed = this.signer.signTransfer({
          to: batch.recipient,
          amount: batch.amount,
          nonce: batch.nonce,
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
        });
        if (signed.tx !== batch.tx) {
          throw new ApiError(409, "invalid_state", "Rebuilt transaction id does not match the stalled payout.");
        }
        batch.signedTx = {
          tx: signed.tx,
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
          to: signed.to,
          amount: signed.amount,
          nonce: signed.nonce,
          signatureHex: signed.signatureHex,
          verifyingKeyHex: signed.verifyingKeyHex,
          payloadHex: signed.payloadHex,
        };
      }
      this._assertRebroadcastPinned(batch, signed);
      signed = {
        ...signed,
        networkId: PINNED_NETWORK_ID,
        chainId: PINNED_CHAIN_ID,
      };
      batch.signedTx = signed;
      const gateNow = this.now();
      if (this._submitGate(state, gateNow)) {
        throw new ApiError(503, "rate_limited", "Payout submissions are paced; retry the rebroadcast later.", {
          retryable: true,
        });
      }
      try {
        this._noteSubmitAttempt(state, gateNow);
        await this.broadcaster.submitTransfer(signed);
        this._clearAdmissionBlocks(batch);
      } catch (err) {
        if (err?.retryLater) {
          batch.submitRetryLater = true;
          this._noteSubmitThrottle(state, gateNow, err);
        }
        this._audit(state, `operator:${operatorId}`, "payout_batch_rebroadcast_failed", {
          batchId,
          tx: batch.tx,
          reason: body.reason,
          error: err?.code || "broadcast_error",
        });
        await this._saveState(state);
        throw new ApiError(503, err?.code || "broadcast_error", "Rebroadcast of the stalled payout did not complete.", {
          retryable: true,
        });
      }
      this._audit(state, `operator:${operatorId}`, "payout_batch_rebroadcast", {
        batchId,
        tx: batch.tx,
        reason: body.reason,
      });
      await this._saveState(state);
      return { batchId, status: batch.status, mode: "rebroadcast", tx: batch.tx };
    });
  }

  async adminReviewDecision({ operatorId, rewardId, body }) {
    return this.enqueue(async () => {
      assertAllowedKeys(
        body,
        new Set(["decision", "reason", "operatorAttestationOverride", "replacementTx"]),
        "admin review",
      );
      if (!["approve", "reject", "hold", "cancel_abuse", "uphold_appeal", "return_to_review"].includes(body.decision)) {
        throw new ApiError(400, "invalid_request", "Invalid review decision.");
      }
      const state = await this._loadState();
      const reward = state.rewards[rewardId];
      if (!reward) throw new ApiError(404, "not_found", "Reward not found.");
      const action = state.actions[reward.actionId];
      const nowMs = this.now();

      if (operatorId === reward.builderId) {
        throw new ApiError(403, "action_not_allowed", "Human reviewer cannot be the builder.");
      }

      const payoutBatch = reward.payoutBatchId ? state.payoutBatches[reward.payoutBatchId] : null;
      const payoutInFlight = reward.status === "paying" || payoutBatch?.status === "paying";

      if (body.decision === "hold") {
        if (TERMINAL_REWARD_STATUSES.has(reward.status)) {
          throw new ApiError(409, "invalid_state", "Cannot hold a terminal reward.");
        }
        if (payoutInFlight) {
          throw new ApiError(409, "invalid_state", "Cannot hold a reward while its payout is in flight.");
        }
        assertText(body.reason, "reason", 500);
        reward.status = "held";
        reward.reason = body.reason;
      } else if (body.decision === "cancel_abuse") {
        if (reward.status === "paid") {
          throw new ApiError(409, "invalid_state", "Paid rewards cannot be clawed back.");
        }
        if (payoutInFlight) {
          throw new ApiError(409, "invalid_state", "Cannot cancel a reward while its payout is in flight.");
        }
        reward.status = "rejected";
        reward.reason = "confirmed_abuse";
        reward.reservedAmount = "0";
        reward.reservedMaxFee = "0";
      } else if (body.decision === "reject") {
        if (reward.status === "paid") {
          throw new ApiError(409, "invalid_state", "Paid rewards cannot be rejected.");
        }
        if (payoutInFlight) {
          throw new ApiError(409, "invalid_state", "Cannot reject a reward while its payout is in flight.");
        }
        reward.status = "rejected";
        reward.reason = body.reason || "reviewer_rejected";
        reward.reservedAmount = "0";
        reward.reservedMaxFee = "0";
        if (reward.review) reward.review.decision = "rejected";
        if (reward.appeal && reward.appeal.decision === null) reward.appeal.decision = "rejected";
      } else if (body.decision === "uphold_appeal") {
        if (!reward.appealUsed || reward.appeal?.decision !== null) {
          throw new ApiError(409, "invalid_state", "No open appeal to uphold.");
        }
        if (action && this._isPartyDenylisted(state, action)) {
          throw new ApiError(409, "invalid_state", "A denylisted reward cannot be repaid through an appeal.");
        }
        if (await this._priorPayoutMayStillLand(state, reward, body.replacementTx)) {
          throw new ApiError(
            409,
            "invalid_state",
            "An earlier payout transaction could still land; the appeal cannot be upheld yet.",
          );
        }
        this._assertRestoredRewardFitsLimits(state, reward, nowMs);
        const needReserve = reward.reservedAmount === "0";
        if (needReserve) {
          await this._refreshPoolBalancesLocked(state, nowMs);
          const metrics = this._poolMetrics(state);
          const amt = BigInt(reward.amount);
          const fee = BigInt(state.pool.maxFeePerPayout || "0");
          if (metrics.effectiveTotalOutstanding + amt + fee > metrics.funded) {
            throw new ApiError(503, "pool_insufficient", "On-chain pool cannot re-reserve funds for this appeal.");
          }
          const bucket = classifyRewardBucket(reward.app, reward.tier);
          if (amt > metrics.buckets[bucket].remaining) {
            throw new ApiError(503, "pool_insufficient", "Season bucket cannot re-reserve funds for this appeal.");
          }
          reward.reservedAmount = amt.toString();
          reward.reservedMaxFee = fee.toString();
        }
        reward.appeal.decision = "upheld";
        reward.status = REWARD_RULES[reward.rule].kind === "milestone" ? "review" : "pending";
        reward.reason = "appeal_upheld";
        this._rebindUniquenessIndexes(state, reward.actionId);
      } else if (body.decision === "return_to_review") {
        const mode = this.botGate?.mode;
        if (mode === "off") {
          throw new ApiError(409, "invalid_state", "Cannot return a held bot reward to review while BOT_GATE_MODE is off.");
        }
        if (mode !== "enforce" && mode !== "observe") {
          throw new ApiError(503, "bot_gate_unconfigured", "Bot registration gate is unavailable.", { retryable: false });
        }
        if (body.operatorAttestationOverride !== undefined || body.replacementTx !== undefined) {
          throw new ApiError(400, "invalid_request", "return_to_review accepts only decision and an optional reason.");
        }
        if (body.reason !== undefined) assertText(body.reason, "reason", 500);

        if (reward.status === "review" && reward.reason === "bot_gate_returned_to_review") {
          return this._formatReward(reward);
        }
        if (reward.status !== "held" || reward.reason !== "bot_gate_failed") {
          throw new ApiError(409, "invalid_state", "Only rewards held for bot_gate_failed can be returned to review.");
        }
        if (!action) {
          throw new ApiError(409, "invalid_state", "Action for this reward is missing.");
        }
        if (
          payoutInFlight ||
          reward.paidAtMs != null ||
          Object.values(state.payoutBatches || {}).some(
            (b) =>
              Array.isArray(b.rewardIds) &&
              b.rewardIds.includes(reward.rewardId) &&
              (b.status === "paying" || b.status === "paid"),
          ) ||
          (await this._priorPayoutMayStillLand(state, reward))
        ) {
          throw new ApiError(409, "invalid_state", "Cannot return this reward to review because a payout may have landed or may still land.");
        }
        if (BigInt(reward.reservedAmount || "0") !== BigInt(reward.amount) || BigInt(reward.amount) <= 0n) {
          throw new ApiError(409, "invalid_state", "The reward does not have its original reservation.");
        }

        const indexes = [];
        if (action.underlyingKey) indexes.push([state.underlyingKeys, action.underlyingKey]);
        if (action.tx) indexes.push([state.txToAction, PINNED_CHAIN_ID + ":" + action.tx]);
        for (const [index, key] of indexes) {
          if (index[key] && index[key] !== action.actionId) {
            throw new ApiError(409, "duplicate_action", "Another action owns this reward's uniqueness index.");
          }
        }
        for (const other of Object.values(state.actions)) {
          if (other.actionId === action.actionId) continue;
          const sameUnderlying = action.underlyingKey && other.underlyingKey === action.underlyingKey;
          const sameTx = action.tx && other.tx === action.tx;
          if ((sameUnderlying || sameTx) && this._actionStillCounts(state, other, reward.rewardId)) {
            throw new ApiError(409, "duplicate_action", "Another action already registers this reward's action or transaction.");
          }
        }

        let gate;
        try {
          gate = await this.botGate.checkStatus({
            candidateAddresses: this._collectPartyKeys(state, { action, extraKeys: [action.payoutWallet] }),
            nowMs,
          });
        } catch {
          throw new ApiError(503, "bot_gate_unconfigured", "Bot registration gate is unavailable.", { retryable: false });
        }
        const failure = gate?.observedFailure || (gate?.ok === true ? null : gate);
        if (!gate || gate.unconfigured || failure?.unconfigured) {
          throw new ApiError(503, "bot_gate_unconfigured", failure?.reason || "Bot registration gate is unavailable.", {
            retryable: false,
          });
        }
        if (failure) {
          throw new ApiError(
            409,
            "invalid_state",
            "Return to review refused because the bot registration status check failed: " + (failure.reason || "unknown failure"),
            { details: { gateCode: failure.code || "bot_gate_denied" } },
          );
        }

        for (const [index, key] of indexes) {
          if (!index[key]) index[key] = action.actionId;
        }
        reward.status = "review";
        reward.reason = "bot_gate_returned_to_review";
        reward.approvedAtMs = null;
        if (reward.review) {
          reward.review = {
            holdUntilMs: reward.review.holdUntilMs ?? null,
            holdUntil: reward.review.holdUntil ?? null,
            decision: null,
          };
        } else {
          reward.review = { holdUntilMs: null, holdUntil: null, decision: null };
        }
      } else if (body.decision === "approve") {
        if (reward.status !== "review") {
          throw new ApiError(409, "invalid_state", "Only rewards in review can be approved.");
        }
        if (reward.review?.holdUntilMs && nowMs < reward.review.holdUntilMs) {
          throw new ApiError(409, "invalid_state", "24-hour review hold has not elapsed yet.", {
            details: { holdUntil: reward.review.holdUntil },
          });
        }
        if (reward.rule === "B4") {
          const reuseCount = this._countIndependentB4Reuses(state, reward.builderId, reward.projectId);
          if (reuseCount < 2) {
            throw new ApiError(
              409,
              "invalid_state",
              `B4 requires 2 independent builder reuses; currently ${reuseCount}.`,
            );
          }
        }
        if (this._isPartyDenylisted(state, action)) {
          throw new ApiError(
            409,
            "invalid_state",
            "Builder, sender, payout wallet, or agent is denylisted or excluded.",
          );
        }
        const attState = this._attestationState(state, action, nowMs);
        const override = body.operatorAttestationOverride === true;
        if (override) {
          assertText(body.reason, "reason", 500);
          if (attState !== "missing") {
            throw new ApiError(
              409,
              "invalid_state",
              "Operator attestation override may only cover a missing attestation.",
            );
          }
        } else if (attState !== "valid") {
          throw new ApiError(
            409,
            "invalid_state",
            "Trusted Agent BV attestation is missing, expired, denied, or revoked.",
          );
        }
        const approveGate = await this._checkBotGateStatus(state, {
          candidateAddresses: this._collectPartyKeys(state, { action }),
          nowMs,
          actor: "operator:" + operatorId,
          context: "review_approve",
          details: { rewardId, actionId: reward.actionId },
        });
        if (!approveGate.ok) {
          if (approveGate.unconfigured) {
            throw new ApiError(503, "bot_gate_unconfigured", approveGate.reason, { retryable: false });
          }
          throw new ApiError(
            409,
            "invalid_state",
            "Approval refused because a roster bot failed the bot registration gate: " + approveGate.reason,
            { details: { gateCode: approveGate.code } },
          );
        }
        reward.review.decision = "approved";
        reward.review.operatorAttestationOverride = override;
        reward.review.overrideReason = override ? body.reason : null;
        reward.review.attestationStateAtDecision = attState;
        reward.status = "approved";
        reward.reason = null;
        reward.approvedAtMs = nowMs;
      }

      const auditDetails = {
        rewardId,
        decision: body.decision,
        status: reward.status,
      };
      if (body.decision === "return_to_review") {
        auditDetails.previousStatus = "held";
        auditDetails.previousReason = "bot_gate_failed";
        auditDetails.reason = body.reason ?? null;
        auditDetails.reservedAmount = reward.reservedAmount;
        auditDetails.reservedMaxFee = reward.reservedMaxFee ?? "0";
        auditDetails.botGateMode = this.botGate.mode;
      }
      if (body.decision === "uphold_appeal") {
        const linked = reward.payoutBatchId ? state.payoutBatches[reward.payoutBatchId] : null;
        const released = Object.values(state.payoutBatches).find(
          (b) => b.replacementProof?.replacementTx && Array.isArray(b.rewardIds) && b.rewardIds.includes(reward.rewardId),
        );
        const batch = linked?.replacementProof ? linked : released || linked;
        const reused = batch?.replacementProof?.replacementTx || null;
        const supplied = body.replacementTx ? normalizeHex(body.replacementTx, 32) : null;
        if (supplied || reused) auditDetails.replacementTx = supplied || reused;
      }
      if (body.decision === "approve") {
        auditDetails.operatorAttestationOverride = reward.review?.operatorAttestationOverride === true;
        auditDetails.reason = body.reason ?? null;
        auditDetails.attestationState = reward.review?.attestationStateAtDecision ?? null;
      }
      this._audit(state, `operator:${operatorId}`, "review_decision", auditDetails);
      if (body.decision === "approve" && reward.review?.operatorAttestationOverride === true) {
        state.auditLog[state.auditLog.length - 1].retain = true;
      }
      await this._saveState(state);
      return this._formatReward(reward);
    });
  }
}
