// Pure Phase 1 checks. Same rules as apps/wallet-ux/src/binding/.
// Derivation always uses the pinned chain and registry from the JSON config.
// There is no helper that left-pads an agent id to 32 bytes.

import { encodeAbiParameters, getAddress, isAddress, keccak256, recoverTypedDataAddress } from "viem";
import {
  BINDING_NAME,
  BINDING_TYPES,
  BINDING_VERSION,
  CHAIN_ID,
  CHAIN_ID_NUMBER,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  DISPUTE_KINDS,
  ESCROW,
  MAX_EPOCH_LENGTH_SECONDS,
  MIN_EPOCH_LENGTH_SECONDS,
  MIN_VERSION,
  PENDING_DISPUTE_CAP,
  PRIMARY_TYPE,
  REGISTRY,
  RETIRED_ESCROWS,
  UINT256_MAX,
  VAULT,
  ZERO_ADDRESS,
  Phase1BindingError,
} from "./bindingConfig.mjs";

/**
 * @param {unknown} value
 * @returns {bigint | null}
 */
export function parseUint256(value) {
  let parsed;
  if (typeof value === "bigint") parsed = value;
  else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    try {
      parsed = BigInt(value);
    } catch {
      return null;
    }
  } else return null;
  if (parsed < 0n || parsed > UINT256_MAX) return null;
  return parsed;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function parseChecksumAddress(value) {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) return null;
  return getAddress(value);
}

/**
 * @param {string} left
 * @param {string} right
 */
export function sameAddress(left, right) {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * @param {string} value
 */
export function isZeroAddress(value) {
  const address = parseChecksumAddress(value);
  return address === ZERO_ADDRESS;
}

/**
 * @param {bigint | number | string} chainId
 */
export function assertChainId(chainId) {
  const value = parseUint256(chainId);
  if (value !== CHAIN_ID) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.");
  }
  return value;
}

/**
 * @param {bigint | number | string} version
 */
export function assertVersion(version) {
  const value = typeof version === "bigint" ? version : parseUint256(version);
  if (value == null || value < MIN_VERSION || value > UINT256_MAX) {
    throw new Phase1BindingError("VERSION_OUT_OF_RANGE", "Binding version must be a uint256 greater than or equal to 1.");
  }
  return value;
}

/**
 * @param {bigint | number | string} agentId
 */
export function assertAgentId(agentId) {
  const value = typeof agentId === "bigint" ? agentId : parseUint256(agentId);
  if (value == null || value < 0n || value > UINT256_MAX) {
    throw new Phase1BindingError("AGENT_ID_OUT_OF_RANGE", "agentId must be a uint256.");
  }
  return value;
}

/**
 * @param {unknown} botId
 */
export function assertBotId(botId) {
  if (typeof botId !== "string") {
    throw new Phase1BindingError("INVALID_BOT_ID", "botId must be a 32-byte hex value.");
  }
  const trimmed = botId.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(trimmed)) {
    throw new Phase1BindingError("INVALID_BOT_ID", "botId must be a 32-byte hex value.");
  }
  return trimmed;
}

/**
 * @param {bigint} agentId
 * @param {bigint} version
 */
export function deriveVersionedBotId(agentId, version) {
  const id = assertAgentId(agentId);
  const ver = assertVersion(version);
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
      [CHAIN_ID, REGISTRY, id, ver],
    ),
  );
}

/**
 * @param {unknown} value
 */
export function assertLiveEscrowAddress(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Phase1BindingError("UNKNOWN_ESCROW", "Escrow address is required and must be the live Base Sepolia Escrow.");
  }
  const address = parseChecksumAddress(value);
  if (address && RETIRED_ESCROWS.some((retired) => sameAddress(retired, address))) {
    throw new Phase1BindingError("RETIRED_ESCROW", `Escrow ${address} is retired and is excluded from Phase 1 binding.`);
  }
  if (!address || address !== ESCROW) {
    throw new Phase1BindingError("UNKNOWN_ESCROW", `Only the live Base Sepolia Escrow ${ESCROW} is allowed.`);
  }
  return address;
}

/**
 * @param {unknown} value
 */
export function assertVault(value) {
  if (typeof value !== "string") {
    throw new Phase1BindingError("WRONG_VAULT", "Phase 1 binding must use the live Base Sepolia Vault.");
  }
  const address = parseChecksumAddress(value);
  if (!address || address !== VAULT) {
    throw new Phase1BindingError("WRONG_VAULT", `Phase 1 binding must use the live Base Sepolia Vault ${VAULT}.`);
  }
  return address;
}

/**
 * @param {unknown} value
 */
export function assertAgentWallet(value) {
  if (typeof value !== "string") {
    throw new Phase1BindingError("ZERO_AGENT_WALLET", "agentWallet must be a non-zero address.");
  }
  const address = parseChecksumAddress(value);
  if (!address || isZeroAddress(address)) {
    throw new Phase1BindingError("ZERO_AGENT_WALLET", "agentWallet must be a non-zero address.");
  }
  return address;
}

/**
 * @param {bigint} issuedAt
 * @param {bigint} expiresAt
 */
export function assertValidityWindow(issuedAt, expiresAt) {
  if (issuedAt < 0n || expiresAt < 0n || expiresAt <= issuedAt) {
    throw new Phase1BindingError("INVALID_VALIDITY_WINDOW", "expiresAt must be greater than issuedAt.");
  }
}

/**
 * @param {bigint | number | string} seconds
 */
export function assertEpochLengthSeconds(seconds) {
  const value = typeof seconds === "bigint" ? seconds : parseUint256(seconds);
  if (value == null || value < MIN_EPOCH_LENGTH_SECONDS || value > MAX_EPOCH_LENGTH_SECONDS) {
    throw new Phase1BindingError(
      "EPOCH_LENGTH_OUT_OF_RANGE",
      "Epoch length must be between 86400 seconds (24 hours) and 2592000 seconds (30 days).",
    );
  }
  return value;
}

/**
 * @param {bigint | number | string} timestampSeconds
 * @param {bigint | number | string} [epochLengthSeconds]
 */
export function computeEpochIndex(timestampSeconds, epochLengthSeconds = DEFAULT_EPOCH_LENGTH_SECONDS) {
  const length = assertEpochLengthSeconds(epochLengthSeconds);
  const timestamp = typeof timestampSeconds === "bigint" ? timestampSeconds : parseUint256(timestampSeconds);
  if (timestamp == null || timestamp < 0n) {
    throw new Phase1BindingError("INVALID_TIMESTAMP", "Epoch timestamp must be a non-negative unix time in seconds.");
  }
  return { epochIndex: timestamp / length, epochLengthSeconds: length, timestamp };
}

/**
 * @param {unknown} kind
 */
export function assertDisputeKind(kind) {
  if (kind === "recovery" || kind === "hostile-transfer") return kind;
  throw new Phase1BindingError("INVALID_DISPUTE_KIND", "Pending dispute kind must be recovery or hostile-transfer.");
}

export function bindingDomain() {
  return {
    name: BINDING_NAME,
    version: BINDING_VERSION,
    chainId: CHAIN_ID_NUMBER,
    verifyingContract: ESCROW,
  };
}

/**
 * @param {Record<string, unknown>} message
 */
export function normalizeBindingMessage(message) {
  const agentId = assertAgentId(/** @type {bigint | number | string} */ (message.agentId));
  const version = assertVersion(/** @type {bigint | number | string} */ (message.version));
  const botId = assertBotId(message.botId);
  const expected = deriveVersionedBotId(agentId, version);
  if (botId !== expected) {
    throw new Phase1BindingError(
      "BOT_ID_MISMATCH",
      "botId must equal deriveVersionedBotId(agentId, version) for the pinned Base Sepolia registry.",
    );
  }
  const issuedAt = parseUint256(message.issuedAt);
  const expiresAt = parseUint256(message.expiresAt);
  if (issuedAt == null || expiresAt == null) {
    throw new Phase1BindingError("INVALID_VALIDITY_WINDOW", "expiresAt must be greater than issuedAt.");
  }
  return {
    agentId,
    version,
    botId,
    vault: assertVault(message.vault),
    escrow: assertLiveEscrowAddress(message.escrow),
    agentWallet: assertAgentWallet(message.agentWallet),
    issuedAt,
    expiresAt,
  };
}

/**
 * @param {ReturnType<typeof normalizeBindingMessage>} message
 */
export function buildBindingTypedData(message) {
  assertValidityWindow(message.issuedAt, message.expiresAt);
  return {
    domain: bindingDomain(),
    types: BINDING_TYPES,
    primaryType: /** @type {"AgentBVBinding"} */ (PRIMARY_TYPE),
    message,
  };
}

/**
 * @typedef {{
 *   ok: true,
 *   signer: string,
 *   normalized: {
 *     agentId: bigint,
 *     version: bigint,
 *     botId: string,
 *     vault: string,
 *     escrow: string,
 *     agentWallet: string,
 *     issuedAt: bigint,
 *     expiresAt: bigint
 *   }
 * }} BindingVerifyOk
 */

/**
 * @typedef {{ ok: false, code: string, message: string }} BindingVerifyFail
 */

/**
 * @param {{ message: Record<string, unknown>, signature: string, nowSeconds: bigint, chainId?: bigint | number | string }} args
 * @returns {Promise<BindingVerifyOk | BindingVerifyFail>}
 */
export async function verifyBindingSignature(args) {
  try {
    if (args.chainId !== undefined) assertChainId(args.chainId);
    const normalized = normalizeBindingMessage(args.message);
    const typed = buildBindingTypedData(normalized);
    if (args.nowSeconds >= typed.message.expiresAt) {
      return { ok: false, code: "EXPIRED", message: "The binding signature has expired." };
    }
    if (typeof args.signature !== "string" || !/^0x[0-9a-fA-F]{128}$|^0x[0-9a-fA-F]{130}$/.test(args.signature)) {
      return { ok: false, code: "BAD_SIGNATURE", message: "The binding signature could not be recovered." };
    }
    const signer = await recoverTypedDataAddress({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
      signature: /** @type {`0x${string}`} */ (args.signature),
    });
    if (getAddress(signer) !== getAddress(typed.message.agentWallet)) {
      return { ok: false, code: "SIGNER_MISMATCH", message: "The recovered signer does not match agentWallet." };
    }
    return { ok: true, signer: getAddress(signer), normalized: typed.message };
  } catch (error) {
    if (error instanceof Phase1BindingError) {
      return { ok: false, code: error.code, message: error.message };
    }
    return { ok: false, code: "BAD_SIGNATURE", message: "The binding signature could not be recovered." };
  }
}

/**
 * @param {string | null | undefined} value
 */
function missingOrZero(value) {
  if (value == null) return true;
  if (typeof value !== "string" || value.trim() === "") return true;
  const address = parseChecksumAddress(value);
  return !address || isZeroAddress(address);
}

/**
 * Fail closed: getAgentWallet(agentId) must equal Vault.operator(botId).
 * When connectedWallet is passed, it must be that same wallet.
 * @param {{ erc8004AgentWallet: string | null | undefined, vaultOperator: string | null | undefined, connectedWallet?: string | null }} input
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
export function checkWalletMatchGate(input) {
  if (missingOrZero(input.erc8004AgentWallet) || missingOrZero(input.vaultOperator)) {
    return {
      ok: false,
      code: "MISSING_OR_ZERO_WALLET",
      message: "The ERC-8004 agent wallet and the Vault operator must both be set to a non-zero address before signing.",
    };
  }
  const agentWallet = parseChecksumAddress(/** @type {string} */ (input.erc8004AgentWallet));
  const vaultOperator = parseChecksumAddress(/** @type {string} */ (input.vaultOperator));
  if (!agentWallet || !vaultOperator || !sameAddress(agentWallet, vaultOperator)) {
    return {
      ok: false,
      code: "AGENT_VAULT_MISMATCH",
      message: "The ERC-8004 agent wallet must match the Vault operator for this botId.",
    };
  }
  if (input.connectedWallet !== undefined && input.connectedWallet !== null) {
    if (missingOrZero(input.connectedWallet) || !sameAddress(input.connectedWallet, vaultOperator)) {
      return {
        ok: false,
        code: "CONNECTED_WALLET_MISMATCH",
        message: "The connected wallet must match the Vault operator and the ERC-8004 agent wallet.",
      };
    }
  }
  return { ok: true };
}

export function disputeKinds() {
  return DISPUTE_KINDS;
}

export function pendingDisputeCap() {
  return PENDING_DISPUTE_CAP;
}
