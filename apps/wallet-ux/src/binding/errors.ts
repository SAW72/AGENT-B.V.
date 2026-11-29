export type Phase1BindingErrorCode =
  | "WRONG_CHAIN"
  | "UNPINNED_REGISTRY"
  | "VERSION_OUT_OF_RANGE"
  | "AGENT_ID_OUT_OF_RANGE"
  | "RETIRED_ESCROW"
  | "UNKNOWN_ESCROW"
  | "WRONG_VAULT"
  | "BOT_ID_MISMATCH"
  | "ZERO_AGENT_WALLET"
  | "INVALID_VALIDITY_WINDOW"
  | "EXPIRED"
  | "SIGNER_MISMATCH"
  | "BAD_SIGNATURE"
  | "MISSING_OR_ZERO_WALLET"
  | "AGENT_VAULT_MISMATCH"
  | "CONNECTED_WALLET_MISMATCH"
  | "EPOCH_LENGTH_OUT_OF_RANGE"
  | "INVALID_TIMESTAMP"
  | "INVALID_DISPUTE_KIND"
  | "INVALID_ADDRESS"
  | "INVALID_BOT_ID"

export class Phase1BindingError extends Error {
  readonly code: Phase1BindingErrorCode

  constructor(code: Phase1BindingErrorCode, message: string) {
    super(message)
    this.name = "Phase1BindingError"
    this.code = code
  }
}

export function isPhase1BindingError(value: unknown): value is Phase1BindingError {
  return value instanceof Phase1BindingError
}
