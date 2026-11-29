import {
  getAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type TypedDataDefinition,
} from "viem"
import { deriveVersionedBotId } from "./botId"
import {
  AGENT_BV_BINDING_NAME,
  AGENT_BV_BINDING_TYPES,
  AGENT_BV_BINDING_VERSION,
  LIVE_ESCROW_ADDRESS,
  LIVE_VAULT_ADDRESS,
  PHASE1_BINDING_CHAIN_ID,
  PHASE1_BINDING_CHAIN_ID_NUMBER,
  assertAgentId,
  assertBotId,
  assertChainId,
  assertVersion,
  isZeroAddress,
  parseChecksumAddress,
} from "./constants"
import { Phase1BindingError } from "./errors"
import { assertLiveEscrowAddress } from "./escrowAllowlist"

export type BindingMessage = {
  agentId: bigint
  version: bigint
  botId: Hex | string
  vault: Address | string
  escrow: Address | string
  agentWallet: Address | string
  issuedAt: bigint
  expiresAt: bigint
}

export type BindingTypedData = TypedDataDefinition<typeof AGENT_BV_BINDING_TYPES, "AgentBVBinding">

export type VerifyBindingResult =
  | { ok: true; signer: Address }
  | { ok: false; code: Phase1BindingError["code"]; message: string }

export function bindingDomain() {
  return {
    name: AGENT_BV_BINDING_NAME,
    version: AGENT_BV_BINDING_VERSION,
    chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
    verifyingContract: LIVE_ESCROW_ADDRESS,
  } as const
}

function assertVault(value: string): Address {
  const address = parseChecksumAddress(value)
  if (!address || address !== LIVE_VAULT_ADDRESS) {
    throw new Phase1BindingError(
      "WRONG_VAULT",
      "Phase 1 binding must use the live Base Sepolia Vault 0x1463D664fA467FBCDA4B05443434494f05e565bc.",
    )
  }
  return address
}

function assertAgentWallet(value: string): Address {
  const address = parseChecksumAddress(value)
  if (!address || isZeroAddress(address)) {
    throw new Phase1BindingError("ZERO_AGENT_WALLET", "agentWallet must be a non-zero address.")
  }
  return address
}

function assertValidityWindow(issuedAt: bigint, expiresAt: bigint): void {
  if (issuedAt < 0n || expiresAt < 0n || expiresAt <= issuedAt) {
    throw new Phase1BindingError("INVALID_VALIDITY_WINDOW", "expiresAt must be greater than issuedAt.")
  }
}

export function normalizeBindingMessage(message: BindingMessage): {
  agentId: bigint
  version: bigint
  botId: Hex
  vault: Address
  escrow: Address
  agentWallet: Address
  issuedAt: bigint
  expiresAt: bigint
} {
  const agentId = assertAgentId(message.agentId)
  const version = assertVersion(message.version)
  const botId = assertBotId(String(message.botId))
  const expected = deriveVersionedBotId(agentId, version)
  if (botId !== expected) {
    throw new Phase1BindingError(
      "BOT_ID_MISMATCH",
      "botId must equal deriveVersionedBotId(agentId, version) for the pinned Base Sepolia registry.",
    )
  }
  return {
    agentId,
    version,
    botId,
    vault: assertVault(String(message.vault)),
    escrow: assertLiveEscrowAddress(String(message.escrow)),
    agentWallet: assertAgentWallet(String(message.agentWallet)),
    issuedAt: message.issuedAt,
    expiresAt: message.expiresAt,
  }
}

export function buildBindingTypedData(
  message: BindingMessage,
  options: { chainId?: bigint | number } = {},
): BindingTypedData {
  assertChainId(options.chainId ?? PHASE1_BINDING_CHAIN_ID)
  const normalized = normalizeBindingMessage(message)
  assertValidityWindow(normalized.issuedAt, normalized.expiresAt)
  return {
    domain: bindingDomain(),
    types: AGENT_BV_BINDING_TYPES,
    primaryType: "AgentBVBinding",
    message: normalized,
  }
}

export async function verifyBindingSignature(args: {
  message: BindingMessage
  signature: Hex
  nowSeconds: bigint | number
  chainId?: bigint | number
}): Promise<VerifyBindingResult> {
  try {
    assertChainId(args.chainId ?? PHASE1_BINDING_CHAIN_ID)
    const typed = buildBindingTypedData(args.message, { chainId: args.chainId })
    const now = typeof args.nowSeconds === "bigint" ? args.nowSeconds : BigInt(args.nowSeconds)
    if (now >= typed.message.expiresAt) {
      return {
        ok: false,
        code: "EXPIRED",
        message: "The binding signature has expired.",
      }
    }
    const signer = await recoverTypedDataAddress({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
      signature: args.signature,
    })
    if (getAddress(signer) !== getAddress(typed.message.agentWallet)) {
      return {
        ok: false,
        code: "SIGNER_MISMATCH",
        message: "The recovered signer does not match agentWallet.",
      }
    }
    return { ok: true, signer: getAddress(signer) }
  } catch (error) {
    if (error instanceof Phase1BindingError) {
      return { ok: false, code: error.code, message: error.message }
    }
    return {
      ok: false,
      code: "BAD_SIGNATURE",
      message: "The binding signature could not be recovered.",
    }
  }
}
