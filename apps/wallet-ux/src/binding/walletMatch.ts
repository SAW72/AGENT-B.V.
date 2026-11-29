import { isZeroAddress, parseChecksumAddress, sameAddress } from "./constants"
import { Phase1BindingError } from "./errors"

export type WalletMatchGateInput = {
  erc8004AgentWallet: string | null | undefined
  vaultOperator: string | null | undefined
  connectedWallet?: string | null
}

export type WalletMatchGateResult =
  | { ok: true }
  | {
      ok: false
      code: "MISSING_OR_ZERO_WALLET" | "AGENT_VAULT_MISMATCH" | "CONNECTED_WALLET_MISMATCH"
      message: string
    }

function missingOrZero(value: string | null | undefined): boolean {
  if (value == null) return true
  if (typeof value !== "string" || value.trim() === "") return true
  const address = parseChecksumAddress(value)
  return !address || isZeroAddress(address)
}

/**
 * Fail-closed pre-sign gate: getAgentWallet(agentId) must equal
 * vault.operator(botId). A cleared or unset wallet fails closed.
 * When connectedWallet is passed, it must be that same wallet.
 */
export function checkWalletMatchGate(input: WalletMatchGateInput): WalletMatchGateResult {
  if (missingOrZero(input.erc8004AgentWallet) || missingOrZero(input.vaultOperator)) {
    return {
      ok: false,
      code: "MISSING_OR_ZERO_WALLET",
      message:
        "The ERC-8004 agent wallet and the Vault operator must both be set to a non-zero address before signing.",
    }
  }
  const agentWallet = parseChecksumAddress(input.erc8004AgentWallet as string)
  const vaultOperator = parseChecksumAddress(input.vaultOperator as string)
  if (!agentWallet || !vaultOperator || !sameAddress(agentWallet, vaultOperator)) {
    return {
      ok: false,
      code: "AGENT_VAULT_MISMATCH",
      message: "The ERC-8004 agent wallet must match the Vault operator for this botId.",
    }
  }
  if (input.connectedWallet !== undefined && input.connectedWallet !== null) {
    if (missingOrZero(input.connectedWallet) || !sameAddress(input.connectedWallet, vaultOperator)) {
      return {
        ok: false,
        code: "CONNECTED_WALLET_MISMATCH",
        message: "The connected wallet must match the Vault operator and the ERC-8004 agent wallet.",
      }
    }
  }
  return { ok: true }
}

export function assertWalletMatchGate(input: WalletMatchGateInput): void {
  const result = checkWalletMatchGate(input)
  if (!result.ok) throw new Phase1BindingError(result.code, result.message)
}
