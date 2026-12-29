/**
 * Cloudflare Worker + Durable Object entrypoint for the Thyreos testnet rewards payout service.
 * Single-writer Durable Object serializes all ledger mutations, reservations, and nonce updates.
 * Testnet only. Live payout broadcast stays disabled until /v1/submit wire format is verified.
 */

import { BATCH_INTERVAL_MS, PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "./src/constants.mjs";
import { createThyreosChainClient } from "./src/chainClient.mjs";
import { createRewardsHttpHandler } from "./src/http.mjs";
import { RewardsService } from "./src/ledger.mjs";
import { createDisabledLiveBroadcaster, createTestnetSigner } from "./src/signer.mjs";
import { DurableObjectStorageAdapter } from "./src/storage.mjs";

function buildServiceFromEnv(storage, env) {
  const chainClient = createThyreosChainClient({
    fetchImpl: globalThis.fetch.bind(globalThis),
  });
  let signer = null;
  if (env.THYREOS_PAYOUT_SIGNER_PUBLIC_KEY_HEX && env.THYREOS_PAYOUT_SIGNER_SECRET_KEY_HEX) {
    signer = createTestnetSigner({
      publicKey: env.THYREOS_PAYOUT_SIGNER_PUBLIC_KEY_HEX,
      secretKey: env.THYREOS_PAYOUT_SIGNER_SECRET_KEY_HEX,
      networkId: PINNED_NETWORK_ID,
      chainId: PINNED_CHAIN_ID,
    });
  }
  const broadcaster = createDisabledLiveBroadcaster();
  const service = new RewardsService({
    storage,
    chainClient,
    signer,
    broadcaster,
  });
  const appSecrets = {
    "agent-bv": env.REWARDS_APP_SECRET_AGENT_BV || "",
    pos: env.REWARDS_APP_SECRET_POS || "",
    migration: env.REWARDS_APP_SECRET_MIGRATION || "",
  };
  const handler = createRewardsHttpHandler({
    service,
    appSecrets,
    operatorSecret: env.REWARDS_OPERATOR_SECRET || "",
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
