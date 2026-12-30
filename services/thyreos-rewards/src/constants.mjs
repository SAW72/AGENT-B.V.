/**
 * Pinned Thyreos testnet constants and versioned reward rules.
 * Testnet only. No mainnet support.
 */

export const RULES_VERSION = "2026-12-29.1";

export const PINNED_NETWORK_ID = 19741;
export const PINNED_CHAIN_ID =
  "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6";
export const PINNED_HTTP_BASE = "https://testnet.thyreos.dev";
export const PAYOUT_SUBMIT_MIN_INTERVAL_MS = 10_000;
export const PAYOUT_SUBMIT_MAX_PER_CYCLE = 3;
export const PAYOUT_SUBMIT_BACKOFF_MS = 60_000;
export const PAYOUT_SUBMIT_MAX_THROTTLE_RETRIES = 5;
export const PAYOUT_SUBMIT_MAX_BACKOFF_MS = 15 * 60_000;

export const DISCLAIMER =
  "Testnet only. These tokens have no monetary value. No conversion to a future mainnet token is promised.";

export const ADDR_DOMAIN = "l1f/addr/v1";
export const TX_ID_DOMAIN = "l1f/tx-id/v1";
export const HANDSHAKE_CONTEXT = "l1f/p2p/v1";
export const HANDSHAKE_PREFIX = "challenge";
export const HANDSHAKE_MESSAGE_LEN = 73;
export const TRANSFER_CONTEXT = "l1f/tx/v1";
export const REWARDS_SIGN_CONTEXT = "thyreos/rewards/v1";
export const STAMP_DOMAIN = "abv/stamp/v1";

export const ML_DSA_87_PUBLIC_KEY_LEN = 2592;
export const ML_DSA_87_SECRET_KEY_LEN = 4896;
export const ML_DSA_87_SIGNATURE_LEN = 4627;
export const THYREOS_ADDRESS_LEN = 32;
export const TX_PAYLOAD_LEN = 120;

export const MAX_BODY_BYTES = 64 * 1024;
export const AUTH_TIMESTAMP_SKEW_SEC = 300;
export const NONCE_RETENTION_MS = 10 * 60 * 1000;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const SESSION_TTL_MS = 60 * 60 * 1000;
export const RESERVATION_TTL_MS = 60 * 60 * 1000;
export const AGENT_EVIDENCE_WAIT_MS = 10 * 60 * 1000;
export const REVIEW_HOLD_MS = 24 * 60 * 60 * 1000;
export const BATCH_INTERVAL_MS = 10 * 60 * 1000;
export const ROLLING_24H_MS = 24 * 60 * 60 * 1000;
export const ROLLING_7D_MS = 7 * 24 * 60 * 60 * 1000;
export const ROLLING_30D_MS = 30 * 24 * 60 * 60 * 1000;

export const MILESTONE_MIN_CONFIRMATIONS = 100;
export const LOW_POOL_ALERT_RATIO = 0.2;
export const PRIORITY_BUCKET_PERCENT = 70n;
export const AGENT_BV_SAMPLE_FINGERPRINT = "22".repeat(32);

export const ALLOWED_APPS = Object.freeze(["agent-bv", "pos", "migration"]);
export const REFUSED_SOURCE_CHAIN_IDS = new Set([1, 8453]);
export const ALLOWED_AGENT_BV_SOURCE_CHAINS = new Set([84532]);
export const ALLOWED_MIGRATION_SOURCE_NETWORKS = new Set(["base-sepolia"]);

export const APP_CONFIG = Object.freeze({
  "agent-bv": Object.freeze({
    actionType: "stamp",
    firstRule: "A1",
    repeatRule: "A2",
    allowedMilestones: Object.freeze(["B3", "B4"]),
    bindingDomain: "abv/rewards/v1",
  }),
  pos: Object.freeze({
    actionType: "sale",
    firstRule: "P1",
    repeatRule: "P2",
    allowedMilestones: Object.freeze(["B1", "B3"]),
    bindingDomain: "pos/rewards/v1",
  }),
  migration: Object.freeze({
    actionType: "migration",
    firstRule: "M1",
    repeatRule: "M2",
    allowedMilestones: Object.freeze(["B2", "B3"]),
    bindingDomain: "migration/rewards/v1",
  }),
});

export const REWARD_RULES = Object.freeze({
  A1: Object.freeze({ rule: "A1", kind: "routine", app: "agent-bv", first: true, manual: 2000n, agent: 4000n, limit: { count: 1, window: "lifetime" } }),
  A2: Object.freeze({ rule: "A2", kind: "routine", app: "agent-bv", first: false, manual: 1000n, agent: 2000n, limit: { count: 3, window: "rolling_24h" } }),
  P1: Object.freeze({ rule: "P1", kind: "routine", app: "pos", first: true, manual: 1000n, agent: 1500n, limit: { count: 1, window: "lifetime" } }),
  P2: Object.freeze({ rule: "P2", kind: "routine", app: "pos", first: false, manual: 250n, agent: 500n, limit: { count: 4, window: "rolling_24h" } }),
  M1: Object.freeze({ rule: "M1", kind: "routine", app: "migration", first: true, manual: 1500n, agent: 3000n, limit: { count: 1, window: "lifetime" } }),
  M2: Object.freeze({ rule: "M2", kind: "routine", app: "migration", first: false, manual: 500n, agent: 1000n, limit: { count: 2, window: "rolling_24h" } }),
  B1: Object.freeze({ rule: "B1", kind: "milestone", amount: 10000n, limit: { count: 1, window: "project" } }),
  B2: Object.freeze({ rule: "B2", kind: "milestone", amount: 10000n, limit: { count: 1, window: "project" } }),
  B3: Object.freeze({ rule: "B3", kind: "milestone", amount: 20000n, limit: { count: 1, window: "project" } }),
  B4: Object.freeze({ rule: "B4", kind: "milestone", amount: 50000n, limit: { count: 1, window: "rolling_30d" } }),
  B5: Object.freeze({ rule: "B5", kind: "bonus", amount: 5000n, limit: { count: 1, window: "lifetime" } }),
});

// Registration attempts that reach the pool, height, or nonce reads and then fail.
// A successful registration clears the builder and verified-bot counters.
export const REGISTRATION_CHAIN_ATTEMPT_LIMIT = 5;
export const REGISTRATION_CHAIN_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
export const REGISTRATION_ATTEMPT_PREFIX = "rewards:reg-attempt:";
export const REGISTRATION_ATTEMPT_PRUNE_LIMIT = 100;

export const SHARED_LIMITS = Object.freeze({
  routinePer24h: 15000n,
  b1ToB3ProjectsPer7d: 2,
  b4Per30d: 1,
  seasonTotal: 300000n,
  linkedWallets: 3,
  globalPayoutApprovalsPer24h: 2000000n,
});

export const TERMINAL_REWARD_STATUSES = new Set(["paid", "rejected", "expired"]);
export const OUTSTANDING_REWARD_STATUSES = new Set([
  "reserved",
  "pending",
  "review",
  "approved",
  "paying",
  "held",
]);

export const CLIENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{16,128}$/;
export const REQUEST_NONCE_RE = /^[0-9a-f]{32}$/;
