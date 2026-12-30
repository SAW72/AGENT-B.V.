/**
 * Cloudflare Worker + Durable Object entrypoint for the Thyreos testnet rewards payout service.
 * Single-writer Durable Object serializes all ledger mutations, reservations, and nonce updates.
 * Testnet only. Live HTTPS payout broadcast stays off unless env.LIVE_PAYOUT_ENABLED === "true".
 */

import { createHttpsSubmitBroadcaster } from "./src/broadcaster.mjs";
import { createThyreosChainClient } from "./src/chainClient.mjs";
import { BATCH_INTERVAL_MS, PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "./src/constants.mjs";
import { parseOperatorCredentials } from "./src/auth.mjs";
import { createRewardsHttpHandler } from "./src/http.mjs";
import { buildRewardsBotGateFromEnv } from "./src/botGateAdapter.mjs";
import { RewardsService } from "./src/ledger.mjs";
import { createTestnetSignerFromSeed } from "./src/signer.mjs";
import { DurableObjectStorageAdapter } from "./src/storage.mjs";

function buildServiceFromEnv(storage, env) {
  const chainClient = createThyreosChainClient({
    fetchImpl: globalThis.fetch.bind(globalThis),
  });
  let signer = null;
  if (env.THYREOS_PAYOUT_SIGNER_SEED_HEX) {
    signer = createTestnetSignerFromSeed({
      seed: env.THYREOS_PAYOUT_SIGNER_SEED_HEX,
      expectedAddress: env.THYREOS_PAYOUT_EXPECTED_ADDRESS || null,
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
    });
  }
  const broadcaster = createHttpsSubmitBroadcaster({
    fetchImpl: globalThis.fetch.bind(globalThis),
    liveEnabled: env.LIVE_PAYOUT_ENABLED === "true",
  });
  const botGate = buildRewardsBotGateFromEnv(env, storage);
  const service = new RewardsService({
    storage,
    chainClient,
    signer,
    broadcaster,
    botGate,
    poolAddresses: {
      reserveAddress: env.THYREOS_POOL_RESERVE_ADDRESS || null,
      payoutWalletAddress: env.THYREOS_POOL_PAYOUT_ADDRESS || signer?.address || null,
    },
  });
  const appSecrets = {
    "agent-bv": env.REWARDS_APP_SECRET_AGENT_BV || "",
    pos: env.REWARDS_APP_SECRET_POS || "",
    migration: env.REWARDS_APP_SECRET_MIGRATION || "",
  };
  const handler = createRewardsHttpHandler({
    service,
    appSecrets,
    operatorSecrets: parseOperatorCredentials(env.REWARDS_OPERATOR_CREDENTIALS, {
      "agent-bv": env.REWARDS_APP_SECRET_AGENT_BV || "",
      pos: env.REWARDS_APP_SECRET_POS || "",
      migration: env.REWARDS_APP_SECRET_MIGRATION || "",
    }),
  });
  return { service, handler };
}

export class RewardsLedgerDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storageAdapter = new DurableObjectStorageAdapter(state.storage);
    const built = buildServiceFromEnv(this.storageAdapter, env);
    this.service = built.service;
    this.handler = built.handler;
  }

  async ensureAlarm() {
    const existing = await this.state.storage.getAlarm();
    if (existing == null) {
      const regular = Date.now() + BATCH_INTERVAL_MS;
      await this.state.storage.put("regularAlarmAt", regular);
      await this.state.storage.setAlarm(regular);
    }
  }

  async fetch(request) {
    try {
      this.service.assertAtomicStorage();
    } catch (err) {
      return new Response(JSON.stringify({
        error: {
          code: err.code || "storage_unavailable",
          message: err.message,
          retryable: Boolean(err.retryable),
        },
      }), {
        status: err.status || 503,
        headers: {
          "cache-control": "no-store",
          "content-type": "application/json; charset=utf-8",
        },
      });
    }
    await this.ensureAlarm();
    return this.handler(request);
  }

  async alarm() {
    try {
      this.service.assertAtomicStorage();
    } catch {
      return;
    }
    const now = Date.now();
    let summary = null;
    try {
      summary = await this.service.tick();
    } finally {
      const storedRegular = await this.state.storage.get("regularAlarmAt");
      const scheduled = chooseNextAlarm({
        nowMs: now,
        regularAlarmAt: typeof storedRegular === "number" ? storedRegular : null,
        followUpAtMs: summary?.payoutFollowUpAtMs ?? null,
      });
      await this.state.storage.put("regularAlarmAt", scheduled.regularAlarmAt);
      await this.state.storage.setAlarm(scheduled.nextAlarmAt);
    }
  }
}

export default {
  async fetch(request, env) {
    const id = env.REWARDS_LEDGER.idFromName("thyreos-testnet-rewards-v1");
    const stub = env.REWARDS_LEDGER.get(id);
    return stub.fetch(request);
  },
};

export function chooseNextAlarm({ nowMs, regularAlarmAt, followUpAtMs }) {
  let regular = regularAlarmAt;
  if (regular == null || nowMs >= regular) {
    regular = nowMs + BATCH_INTERVAL_MS;
  }
  let next = regular;
  if (
    typeof followUpAtMs === "number" &&
    followUpAtMs > nowMs &&
    followUpAtMs < regular
  ) {
    next = followUpAtMs;
  }
  return { nextAlarmAt: next, regularAlarmAt: regular };
}
