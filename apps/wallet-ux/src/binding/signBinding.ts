/**
 * EIP-712 AgentBVBinding signing. Fail closed if the wallet chain is not
 * 84532 or if accountsChanged / chainChanged fires during the prompt.
 */

import { getAddress, type Address, type Hex } from "viem"
import { AGENT_BV_BINDING_TYPES, PHASE1_BINDING_CHAIN_ID, PHASE1_BINDING_CHAIN_ID_NUMBER } from "./constants"
import { Phase1BindingError } from "./errors"
import { bindingDomain, buildBindingTypedData, type BindingMessage, type BindingTypedData } from "./typedData"

export const BINDING_SIGNATURE_TTL_SECONDS = 600n

export type Eip1193Provider = {
  request: (args: { method: string; params?: readonly unknown[] }) => Promise<unknown>
  on?: (event: string, handler: (...args: unknown[]) => void) => void
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void
}

export function bindingRpcBody(typed: BindingTypedData): string {
  const domain = typed.domain
  const message = typed.message
  if (!domain || !message) {
    throw new Phase1BindingError("BAD_SIGNATURE", "Binding typed data is missing the domain or message.")
  }
  return JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      AgentBVBinding: AGENT_BV_BINDING_TYPES.AgentBVBinding,
    },
    primaryType: "AgentBVBinding",
    domain: {
      name: domain.name,
      version: domain.version,
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    },
    message: {
      agentId: message.agentId.toString(10),
      version: message.version.toString(10),
      botId: message.botId,
      vault: message.vault,
      escrow: message.escrow,
      agentWallet: message.agentWallet,
      issuedAt: message.issuedAt.toString(10),
      expiresAt: message.expiresAt.toString(10),
    },
  })
}

export function bindingMessageWindow(nowSeconds: number, ttlSeconds: bigint = BINDING_SIGNATURE_TTL_SECONDS): {
  issuedAt: bigint
  expiresAt: bigint
} {
  if (!Number.isInteger(nowSeconds) || nowSeconds < 0) {
    throw new Phase1BindingError("INVALID_TIMESTAMP", "Binding time must be a unix second.")
  }
  const issuedAt = BigInt(nowSeconds)
  return { issuedAt, expiresAt: issuedAt + ttlSeconds }
}

async function readChainId(provider: Eip1193Provider): Promise<bigint> {
  const raw = await provider.request({ method: "eth_chainId" })
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "bigint") {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  try {
    return typeof raw === "bigint" ? raw : BigInt(raw)
  } catch {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
}

export function expectedBindingDomain() {
  return bindingDomain()
}

export async function requestBindingSignature(input: {
  provider: Eip1193Provider
  account: Address
  message: BindingMessage
  nowSeconds?: number
  chainId?: bigint | number
}): Promise<{ signature: Hex; typed: BindingTypedData }> {
  const chainId = input.chainId ?? PHASE1_BINDING_CHAIN_ID
  const typed = buildBindingTypedData(input.message, { chainId })
  if (!typed.domain || Number(typed.domain.chainId) !== PHASE1_BINDING_CHAIN_ID_NUMBER) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  const account = getAddress(input.account)
  let aborted = false
  const abort = () => {
    aborted = true
  }
  const eth = input.provider
  eth.on?.("accountsChanged", abort)
  eth.on?.("chainChanged", abort)
  try {
    const before = await readChainId(eth)
    if (aborted || before !== PHASE1_BINDING_CHAIN_ID) {
      throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
    }
    const signature = await eth.request({
      method: "eth_signTypedData_v4",
      params: [account, bindingRpcBody(typed)],
    })
    if (aborted) {
      throw new Phase1BindingError(
        "CONNECTED_WALLET_MISMATCH",
        "The connected wallet or network changed during the binding signature prompt. Nothing was signed.",
      )
    }
    const after = await readChainId(eth)
    if (aborted || after !== PHASE1_BINDING_CHAIN_ID) {
      throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
    }
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) {
      throw new Phase1BindingError("BAD_SIGNATURE", "The wallet did not return a signature.")
    }
    return { signature: signature as Hex, typed }
  } finally {
    eth.removeListener?.("accountsChanged", abort)
    eth.removeListener?.("chainChanged", abort)
  }
}

export { bindingDomain }
