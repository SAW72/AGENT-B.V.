import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  bytesToHex,
  createThrowawayWallet,
  deriveThyreosAddress,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";
import { BASE_SEPOLIA_ERC8004_REGISTRY } from "../src/botIdentity.mjs";
import { STAMP_CONTEXT } from "../src/botBatchIssuer.mjs";

export const SYNTH_REGISTRY = `0x${BASE_SEPOLIA_ERC8004_REGISTRY}`;

export function makeWallet() {
  return createThrowawayWallet();
}

export function signWithWallet(wallet) {
  return async (message, contextLabel) => {
    const context = new TextEncoder().encode(contextLabel || STAMP_CONTEXT);
    return ml_dsa87.sign(message, wallet.secretKey, { context });
  };
}

export function synthRegistration(profileId, overrides = {}) {
  return {
    profileId,
    name: `Synthetic ${profileId}`,
    chainId: 84532,
    to: SYNTH_REGISTRY,
    from: "0x1111111111111111111111111111111111111111",
    value: "0",
    dryRun: { call: {} },
    ...overrides,
  };
}

export function createMemoryAnchor({ included = true } = {}) {
  const txs = new Map();
  let submits = 0;
  return {
    submits: () => submits,
    txs,
    async submitZeroAmountAnchor({ commitmentHex }) {
      submits += 1;
      const tx = `${submits.toString(16).padStart(2, "0")}${"ab".repeat(31)}`.slice(0, 64);
      txs.set(tx, {
        tx,
        included,
        commitment: String(commitmentHex).toLowerCase().replace(/^0x/, ""),
        payload: null,
        blockHeight: 100 + submits,
      });
      return { ok: true, tx };
    },
    async getTransaction(txHash) {
      const key = String(txHash).toLowerCase().replace(/^0x/, "");
      return txs.get(key) || { tx: key, included: false };
    },
    setIncluded(txHash, includedValue) {
      const key = String(txHash).toLowerCase().replace(/^0x/, "");
      const row = txs.get(key);
      if (row) row.included = includedValue;
    },
  };
}

export function publicKeyMap(profileId, wallet) {
  return { [profileId]: wallet.publicKeyHex || bytesToHex(wallet.publicKey) };
}

export function addressHex(wallet) {
  return wallet.addressHex || bytesToHex(deriveThyreosAddress(wallet.publicKey));
}

export function wipeAll(...wallets) {
  for (const wallet of wallets) wipeWallet(wallet);
}
