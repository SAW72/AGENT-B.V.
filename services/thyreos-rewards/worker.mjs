/**
 * Cloudflare Worker + Durable Object entrypoint for the Thyreos testnet rewards payout service.
 * Single-writer Durable Object serializes all ledger mutations, reservations, and nonce updates.
 * Testnet only. Live TCP payout broadcast stays off unless env.LIVE_PAYOUT_ENABLED === "true".
 */

import { connect } from "cloudflare:sockets";
import { createTcpLineBroadcaster } from "./src/broadcaster.mjs";
import { createThyreosChainClient } from "./src/chainClient.mjs";
import { BATCH_INTERVAL_MS, PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "./src/constants.mjs";
import { createRewardsHttpHandler } from "./src/http.mjs";
import { RewardsService } from "./src/ledger.mjs";
import { createTestnetSignerFromSeed } from "./src/signer.mjs";
import { DurableObjectStorageAdapter } from "./src/storage.mjs";

function parseOperatorCredentials(raw) {
  if (!raw || typeof raw !== "string" || raw.length > 5 * 1024) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, secret] of Object.entries(parsed)) {
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) continue;
      if (typeof secret !== "string" || secret.length === 0 || secret.length > 5 * 1024) continue;
      out[id] = secret;
    }
    return out;
  } catch {
    return {};
  }
}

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
  const broadcaster = createTcpLineBroadcaster({
    connectTcp: (address, options) => connect(address, options),
    signer,
    liveEnabled: env.LIVE_PAYOUT_ENABLED === "true",
  });
  const service = new RewardsService({
    storage,
    chainClient,
    signer,
    broadcaster,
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
    operatorSecrets: parseOperatorCredentials(env.REWARDS_OPERATOR_CREDENTIALS),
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
      await this.state.storage.setAlarm(Date.now() + BATCH_INTERVAL_MS);
    }
  }

  async fetch(request) {
    await this.ensureAlarm();
    return this.handler(request);
  }

  async alarm() {
    try {
      await this.service.tick();
    } finally {
      await this.state.storage.setAlarm(Date.now() + BATCH_INTERVAL_MS);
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
