/**
 * Network-keyed verifier and submit seam.
 * The live claim server does not import this module. Base Sepolia broadcast
 * stays in broadcast.mjs. Nothing here sends a transaction.
 */

import { sha3_256 } from "@noble/hashes/sha3";

export const BASE_SEPOLIA = "base-sepolia";
export const THYREOS = "thyreos";
export const CHECKPOINT_FINALITY_BLOCKS = 100;
export const ML_DSA_87_VK_LEN = 2592;
export const ML_DSA_87_SIG_LEN = 4627;
const ADDR_DOMAIN = new TextEncoder().encode("l1f/addr/v1");

const FORBIDDEN = new Set(["seed", "signing_key", "private_key", "sk", "secret_key"]);

export function thyreosAddress(verifyingKey) {
  if (!(verifyingKey instanceof Uint8Array) || verifyingKey.length !== ML_DSA_87_VK_LEN) {
    throw Object.assign(new Error("bad_verifying_key"), { code: "bad_verifying_key" });
  }
  const prefix = new Uint8Array(2);
  prefix[0] = ADDR_DOMAIN.length;
  const input = new Uint8Array(prefix.length + ADDR_DOMAIN.length + verifyingKey.length);
  input.set(prefix, 0);
  input.set(ADDR_DOMAIN, prefix.length);
  input.set(verifyingKey, prefix.length + ADDR_DOMAIN.length);
  return sha3_256(input);
}

export function checkpointIsFinal(distance) {
  return Number.isSafeInteger(distance) && distance >= CHECKPOINT_FINALITY_BLOCKS;
}

export function createKillSwitches() {
  const on = new Set();
  return {
    engage(network) {
      on.add(network);
    },
    release(network) {
      on.delete(network);
    },
    isOn(network) {
      return on.has(network);
    },
  };
}

function refuseKeyMaterial(material) {
  if (!material || typeof material !== "object") return;
  for (const key of Object.keys(material)) {
    if (FORBIDDEN.has(key)) {
      throw Object.assign(new Error("signing_key_refused"), { code: "signing_key_refused" });
    }
  }
}

/**
 * @param {{ killSwitches: { isOn: (network: string) => boolean }, baseVerify?: Function, mldsaVerify?: Function }} deps
 */
export function createSignatureVerifier(deps) {
  const killSwitches = deps.killSwitches;
  const baseVerify = deps.baseVerify ?? (async () => {
    throw Object.assign(new Error("base_verifier_input_required"), { code: "base_verifier_input_required" });
  });
  const mldsaVerify = deps.mldsaVerify ?? (async () => false);

  return {
    async verify(network, material) {
      refuseKeyMaterial(material);
      if (killSwitches.isOn(network)) {
        throw Object.assign(new Error("kill_switch"), { code: "kill_switch" });
      }
      if (network === BASE_SEPOLIA) {
        if (material?.chainId === 1 || material?.chainId === 8453) {
          throw Object.assign(new Error("mainnet_refused"), { code: "mainnet_refused" });
        }
        if (material?.chainId !== 84532) {
          throw Object.assign(new Error("wrong_chain"), { code: "wrong_chain" });
        }
        const length = material?.signature?.length;
        if (length === ML_DSA_87_SIG_LEN || length === 49856) {
          throw Object.assign(new Error("pq_signature_refused_on_base"), { code: "pq_signature_refused_on_base" });
        }
        return baseVerify(material);
      }
      if (network === THYREOS) {
        const signature = material?.signature;
        const key = material?.verifyingKey;
        if (!(signature instanceof Uint8Array) || signature.length !== ML_DSA_87_SIG_LEN) {
          throw Object.assign(new Error("algorithm_refused"), { code: "algorithm_refused" });
        }
        if (!checkpointIsFinal(material?.checkpointDistance)) {
          throw Object.assign(new Error("checkpoint_not_final"), { code: "checkpoint_not_final" });
        }
        const address = thyreosAddress(key);
        const attestor = material?.attestor;
        if (!(attestor instanceof Uint8Array) || attestor.length !== address.length || !equalBytes(address, attestor)) {
          throw Object.assign(new Error("attestor_mismatch"), { code: "attestor_mismatch" });
        }
        const ok = await mldsaVerify(material);
        if (ok !== true) {
          throw Object.assign(new Error("bad_signature"), { code: "bad_signature" });
        }
        return { network, address };
      }
      throw Object.assign(new Error("unknown_chain"), { code: "unknown_chain" });
    },
  };
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/**
 * Idempotent submit. The default sender refuses, so a missing transport cannot broadcast.
 */
export function createSubmitTransport(deps) {
  const killSwitches = deps.killSwitches;
  const send = deps.send ?? (async () => {
    throw Object.assign(new Error("submit_disabled"), { code: "submit_disabled" });
  });
  const seen = new Map();

  return {
    async submit(network, idempotencyKey, payload) {
      if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8) {
        throw Object.assign(new Error("idempotency_key_required"), { code: "idempotency_key_required" });
      }
      if (killSwitches.isOn(network)) {
        throw Object.assign(new Error("kill_switch"), { code: "kill_switch" });
      }
      const mapKey = `${network}\n${idempotencyKey}`;
      if (seen.has(mapKey)) {
        return { ...seen.get(mapKey), duplicate: true };
      }
      const receipt = await send(network, payload);
      const stored = { network, idempotencyKey, receipt, duplicate: false };
      seen.set(mapKey, stored);
      return stored;
    },
  };
}
