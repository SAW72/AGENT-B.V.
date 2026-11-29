/**
 * Phase 1 binding constants for Base Sepolia (84532) only.
 * Source of truth: config/phase1-binding.base-sepolia.json.
 * Phase 2 stays PROPOSAL ONLY. There is no mainnet book.
 */

import { getAddress, isAddress, maxUint256, type Address, type Hex } from "viem"
import phase1Binding from "../../../../config/phase1-binding.base-sepolia.json" with { type: "json" }
import { Phase1BindingError } from "./errors"

export const PHASE1_BINDING_CHAIN_ID = 84532n
export const PHASE1_BINDING_CHAIN_ID_NUMBER = 84532
export const MIN_BINDING_VERSION = 1n
export const UINT256_MAX = maxUint256

const PINNED_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e"
const PINNED_VAULT = "0x1463D664fA467FBCDA4B05443434494f05e565bc"
const PINNED_ESCROW = "0x3d660502D75f1e97b08c110255921b437A3C4C42"
const PINNED_RETIRED_ESCROWS = [
  "0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c",
  "0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d",
] as const

const PINNED_HARD_RULE =
  "recovery and hostile transfer share one pending dispute cap per bot per epoch, no arbitrator discretion on a second window."

function checksumList(values: readonly string[]): Address[] {
  return values.map((value) => getAddress(value))
}

function assertPhase1Config(): void {
  if (phase1Binding.chainId !== 84532 || phase1Binding.eip712.chainId !== 84532) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  if (phase1Binding.testOnly !== true || phase1Binding.mainnet !== false || phase1Binding.phase !== 1) {
    throw new Error("Phase 1 binding config must stay test-only Base Sepolia, phase 1, no mainnet.")
  }
  if (phase1Binding.phase2 !== "PROPOSAL ONLY") {
    throw new Error("Phase 2 must stay marked PROPOSAL ONLY in the Phase 1 binding config.")
  }
  if (getAddress(phase1Binding.identityRegistry) !== getAddress(PINNED_REGISTRY)) {
    throw new Phase1BindingError("UNPINNED_REGISTRY", "Phase 1 binding must pin the live ERC-8004 Identity Registry.")
  }
  if (getAddress(phase1Binding.liveVault) !== getAddress(PINNED_VAULT)) {
    throw new Phase1BindingError("WRONG_VAULT", "Phase 1 binding must pin the live Vault.")
  }
  if (getAddress(phase1Binding.liveEscrow) !== getAddress(PINNED_ESCROW)) {
    throw new Phase1BindingError("UNKNOWN_ESCROW", "Phase 1 binding must pin the live Escrow.")
  }
  if (getAddress(phase1Binding.eip712.verifyingContract) !== getAddress(PINNED_ESCROW)) {
    throw new Phase1BindingError("UNKNOWN_ESCROW", "AgentBVBinding verifyingContract must be the live Escrow.")
  }
  const retired = checksumList(phase1Binding.retiredEscrows)
  const pinnedRetired = checksumList(PINNED_RETIRED_ESCROWS)
  if (retired.length !== pinnedRetired.length || retired.some((address) => !pinnedRetired.includes(address))) {
    throw new Phase1BindingError("RETIRED_ESCROW", "Phase 1 binding must list exactly the two retired escrows.")
  }
  if (
    phase1Binding.eip712.name !== "AgentBVBinding" ||
    phase1Binding.eip712.version !== "1" ||
    phase1Binding.eip712.primaryType !== "AgentBVBinding"
  ) {
    throw new Error("Phase 1 binding domain must be AgentBVBinding version 1.")
  }
  if (phase1Binding.botIdDerivation.versionStart !== 1 || phase1Binding.botIdDerivation.zeroPadBytes32AgentId !== false) {
    throw new Error("Phase 1 botId derivation must start at version 1 and must not left-pad an agent id to 32 bytes.")
  }
  const epoch = phase1Binding.epoch
  if (
    epoch.pendingDisputeCapPerBotPerEpoch !== 1 ||
    epoch.defaultEpochLengthSeconds !== 604_800 ||
    epoch.minEpochLengthSeconds !== 86_400 ||
    epoch.maxEpochLengthSeconds !== 2_592_000 ||
    epoch.hardRule !== PINNED_HARD_RULE
  ) {
    throw new Error("Phase 1 epoch cap constants drifted from the pinned spec.")
  }
}

assertPhase1Config()

export const LIVE_IDENTITY_REGISTRY = getAddress(phase1Binding.identityRegistry)
export const LIVE_VAULT_ADDRESS = getAddress(phase1Binding.liveVault)
export const LIVE_ESCROW_ADDRESS = getAddress(phase1Binding.liveEscrow)
export const RETIRED_ESCROW_ADDRESSES = checksumList(phase1Binding.retiredEscrows)
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const

export const AGENT_BV_BINDING_NAME = phase1Binding.eip712.name
export const AGENT_BV_BINDING_VERSION = phase1Binding.eip712.version
export const AGENT_BV_BINDING_PRIMARY_TYPE = phase1Binding.eip712.primaryType
export const AGENT_BV_BINDING_TYPES = {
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
} as const

export const PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH = phase1Binding.epoch.pendingDisputeCapPerBotPerEpoch
export const DEFAULT_EPOCH_LENGTH_SECONDS = BigInt(phase1Binding.epoch.defaultEpochLengthSeconds)
export const MIN_EPOCH_LENGTH_SECONDS = BigInt(phase1Binding.epoch.minEpochLengthSeconds)
export const MAX_EPOCH_LENGTH_SECONDS = BigInt(phase1Binding.epoch.maxEpochLengthSeconds)
export const PENDING_DISPUTE_HARD_RULE = phase1Binding.epoch.hardRule

export const PHASE1_BINDING_CONFIG = phase1Binding

export function isUint256(value: bigint): boolean {
  return value >= 0n && value <= UINT256_MAX
}

export function parseChecksumAddress(value: string): Address | null {
  if (!isAddress(value)) return null
  return getAddress(value)
}

export function isZeroAddress(value: string): boolean {
  const address = parseChecksumAddress(value)
  return address === ZERO_ADDRESS
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

export function assertChainId(chainId: bigint | number): bigint {
  const value = typeof chainId === "bigint" ? chainId : BigInt(chainId)
  if (value !== PHASE1_BINDING_CHAIN_ID) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  return value
}

export function assertRegistry(registry: string): Address {
  const address = parseChecksumAddress(registry)
  if (!address || address !== LIVE_IDENTITY_REGISTRY) {
    throw new Phase1BindingError(
      "UNPINNED_REGISTRY",
      "Phase 1 botId derivation must use the pinned Base Sepolia ERC-8004 Identity Registry.",
    )
  }
  return address
}

export function assertVersion(version: bigint): bigint {
  if (!isUint256(version) || version < MIN_BINDING_VERSION) {
    throw new Phase1BindingError("VERSION_OUT_OF_RANGE", "Binding version must be a uint256 greater than or equal to 1.")
  }
  return version
}

export function assertAgentId(agentId: bigint): bigint {
  if (!isUint256(agentId)) {
    throw new Phase1BindingError("AGENT_ID_OUT_OF_RANGE", "agentId must be a uint256.")
  }
  return agentId
}

export function assertBotId(botId: string): Hex {
  const trimmed = botId.trim().toLowerCase()
  if (!/^0x[0-9a-f]{64}$/.test(trimmed)) {
    throw new Phase1BindingError("INVALID_BOT_ID", "botId must be a 32-byte hex value.")
  }
  return trimmed as Hex
}
