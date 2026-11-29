// Phase 1 binding constants. Addresses, epoch bounds, and the hard rule
// come from config/phase1-binding.base-sepolia.json. Do not copy them here.
// Phase 2 stays PROPOSAL ONLY. This module does not touch contracts.

import { getAddress, isAddress, maxUint256 } from "viem";
import phase1Binding from "../../../config/phase1-binding.base-sepolia.json" with { type: "json" };

export const PHASE1_BINDING_ERROR_CODES = [
  "WRONG_CHAIN",
  "UNPINNED_REGISTRY",
  "VERSION_OUT_OF_RANGE",
  "AGENT_ID_OUT_OF_RANGE",
  "RETIRED_ESCROW",
  "UNKNOWN_ESCROW",
  "WRONG_VAULT",
  "BOT_ID_MISMATCH",
  "ZERO_AGENT_WALLET",
  "INVALID_VALIDITY_WINDOW",
  "EXPIRED",
  "SIGNER_MISMATCH",
  "BAD_SIGNATURE",
  "MISSING_OR_ZERO_WALLET",
  "AGENT_VAULT_MISMATCH",
  "CONNECTED_WALLET_MISMATCH",
  "EPOCH_LENGTH_OUT_OF_RANGE",
  "INVALID_TIMESTAMP",
  "INVALID_DISPUTE_KIND",
  "INVALID_ADDRESS",
  "INVALID_BOT_ID",
];

export const WORKER_ERROR_CODES = [
  "SUBGRAPH_UNCONFIGURED",
  "RPC_UNCONFIGURED",
  "UPSTREAM_UNAVAILABLE",
  "D1_UNCONFIGURED",
  "PENDING_DISPUTE_CAP",
  "NO_ARBITRATOR_OVERRIDE",
  "BAD_REQUEST",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
];

export class Phase1BindingError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "Phase1BindingError";
    this.code = code;
  }
}

/**
 * @param {Record<string, any>} config
 */
function assertPhase1Config(config) {
  if (!config || typeof config !== "object") {
    throw new Error("Phase 1 binding config is missing.");
  }
  if (config.testOnly !== true || config.mainnet !== false || config.phase !== 1) {
    throw new Error("Phase 1 binding config must stay test-only, phase 1, no mainnet.");
  }
  if (config.phase2 !== "PROPOSAL ONLY") {
    throw new Error("Phase 2 must stay marked PROPOSAL ONLY in the Phase 1 binding config.");
  }
  if (config.chainId !== 84532 || config.eip712?.chainId !== 84532) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.");
  }
  if (
    config.eip712?.name !== "AgentBVBinding" ||
    config.eip712?.version !== "1" ||
    config.eip712?.primaryType !== "AgentBVBinding"
  ) {
    throw new Error("Phase 1 binding domain must be AgentBVBinding version 1.");
  }
  if (config.botIdDerivation?.versionStart !== 1 || config.botIdDerivation?.zeroPadBytes32AgentId !== false) {
    throw new Error("Phase 1 botId derivation must start at version 1 and must not left-pad an agent id.");
  }
  const epoch = config.epoch;
  if (!epoch || epoch.pendingDisputeCapPerBotPerEpoch !== 1) {
    throw new Error("Phase 1 pending dispute cap must stay 1 so the D1 primary key matches the spec.");
  }
  if (typeof epoch.hardRule !== "string" || epoch.hardRule.trim() === "") {
    throw new Error("Phase 1 pending dispute hard rule is missing.");
  }
  const min = epoch.minEpochLengthSeconds;
  const max = epoch.maxEpochLengthSeconds;
  const fallback = epoch.defaultEpochLengthSeconds;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || !Number.isSafeInteger(fallback)) {
    throw new Error("Phase 1 epoch lengths must be safe integers.");
  }
  if (!(min <= fallback && fallback <= max)) {
    throw new Error("Phase 1 default epoch length must sit inside the configured bounds.");
  }
  for (const value of [config.identityRegistry, config.liveVault, config.liveEscrow, config.eip712.verifyingContract]) {
    if (typeof value !== "string" || !isAddress(value)) {
      throw new Error("Phase 1 binding config has an invalid address.");
    }
  }
  if (!Array.isArray(config.retiredEscrows) || config.retiredEscrows.length === 0) {
    throw new Error("Phase 1 binding config must list the retired escrows.");
  }
  const escrow = getAddress(config.liveEscrow);
  const vault = getAddress(config.liveVault);
  const registry = getAddress(config.identityRegistry);
  if (getAddress(config.eip712.verifyingContract) !== escrow) {
    throw new Phase1BindingError("UNKNOWN_ESCROW", "AgentBVBinding verifyingContract must be the live Escrow.");
  }
  if (registry === vault || vault === escrow || registry === escrow) {
    throw new Error("Phase 1 registry, vault, and escrow must be three distinct addresses.");
  }
  for (const retired of config.retiredEscrows) {
    if (typeof retired !== "string" || !isAddress(retired)) {
      throw new Error("Phase 1 retired escrow list has an invalid address.");
    }
    const address = getAddress(retired);
    if (address === escrow || address === vault || address === registry) {
      throw new Error("Phase 1 retired escrow list must not include the live registry, vault, or escrow.");
    }
  }
}

assertPhase1Config(phase1Binding);

export const PHASE1_BINDING_CONFIG = phase1Binding;
export const CHAIN_ID = BigInt(phase1Binding.chainId);
export const CHAIN_ID_NUMBER = phase1Binding.chainId;
export const REGISTRY = getAddress(phase1Binding.identityRegistry);
export const VAULT = getAddress(phase1Binding.liveVault);
export const ESCROW = getAddress(phase1Binding.liveEscrow);
export const RETIRED_ESCROWS = phase1Binding.retiredEscrows.map((value) => getAddress(value));
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const BINDING_NAME = phase1Binding.eip712.name;
export const BINDING_VERSION = phase1Binding.eip712.version;
export const PRIMARY_TYPE = phase1Binding.eip712.primaryType;
export const MIN_VERSION = BigInt(phase1Binding.botIdDerivation.versionStart);
export const PENDING_DISPUTE_CAP = phase1Binding.epoch.pendingDisputeCapPerBotPerEpoch;
export const DEFAULT_EPOCH_LENGTH_SECONDS = BigInt(phase1Binding.epoch.defaultEpochLengthSeconds);
export const MIN_EPOCH_LENGTH_SECONDS = BigInt(phase1Binding.epoch.minEpochLengthSeconds);
export const MAX_EPOCH_LENGTH_SECONDS = BigInt(phase1Binding.epoch.maxEpochLengthSeconds);
export const PENDING_DISPUTE_HARD_RULE = phase1Binding.epoch.hardRule;
export const UINT256_MAX = maxUint256;

export const BINDING_TYPES = {
  AgentBVBinding: [
    { name: "agentId", type: "uint256" },
    { name: "version", type: "uint256" },
    { name: "botId", type: "bytes32" },
    { name: "vault", type: "address" },
    { name: "escrow", type: "address" },
    { name: "agentWallet", type: "address" },
    { name: "issuedAt", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
  ],
};

export const DISPUTE_KINDS = ["recovery", "hostile-transfer"];

export const TIER_NAMES = ["None", "Chat", "DataTools", "Financial", "Critical"];

/**
 * @param {string} code
 * @returns {code is (typeof PHASE1_BINDING_ERROR_CODES)[number]}
 */
export function isPhase1BindingErrorCode(code) {
  return PHASE1_BINDING_ERROR_CODES.includes(code);
}
