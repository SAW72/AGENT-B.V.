export { deriveVersionedBotId, type DeriveVersionedBotIdOptions } from "./botId"
export {
  AGENT_BV_BINDING_NAME,
  AGENT_BV_BINDING_PRIMARY_TYPE,
  AGENT_BV_BINDING_TYPES,
  AGENT_BV_BINDING_VERSION,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  LIVE_ESCROW_ADDRESS,
  LIVE_IDENTITY_REGISTRY,
  LIVE_VAULT_ADDRESS,
  MAX_EPOCH_LENGTH_SECONDS,
  MIN_BINDING_VERSION,
  MIN_EPOCH_LENGTH_SECONDS,
  PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH,
  PENDING_DISPUTE_HARD_RULE,
  PHASE1_BINDING_CHAIN_ID,
  PHASE1_BINDING_CHAIN_ID_NUMBER,
  PHASE1_BINDING_CONFIG,
  RETIRED_ESCROW_ADDRESSES,
  UINT256_MAX,
  ZERO_ADDRESS,
  assertAgentId,
  assertBotId,
  assertChainId,
  assertRegistry,
  assertVersion,
} from "./constants"
export {
  computeEpochIndex,
  canOpenPendingDisputeWindow,
  DISPUTE_WINDOW_KINDS,
  validateEpochLengthSeconds,
  type DisputeWindowKind,
  type OpenPendingDisputeWindow,
} from "./epoch"
export { isPhase1BindingError, Phase1BindingError, type Phase1BindingErrorCode } from "./errors"
export {
  assertLiveEscrowAddress,
  isAllowedEscrowAddress,
  isRetiredEscrowAddress,
} from "./escrowAllowlist"
export {
  bindingDomain,
  buildBindingTypedData,
  normalizeBindingMessage,
  verifyBindingSignature,
  type BindingMessage,
  type BindingTypedData,
  type VerifyBindingResult,
} from "./typedData"
export {
  assertWalletMatchGate,
  checkWalletMatchGate,
  type WalletMatchGateInput,
  type WalletMatchGateResult,
} from "./walletMatch"

export {
  BindingRequestError,
  bindingLookupUrl,
  bindingRoot,
  bindingVerifyUrl,
  lookupBindingAgents,
  parseAgentQuery,
  parseLookupResponse,
  parseVerifyResponse,
  verifyBindingOnWorker,
  type BindingAgentRecord,
  type BindingLookupResult,
  type BindingVerifyResult,
  type BindingVaultHashes,
} from "./client"
export {
  ADVANCED_VAULT_HASHES_LABEL,
  BindingCard,
  BINDING_WORKER_NOTE,
  EMPTY_BINDING_STATE,
  LOOKUP_HINT,
  SIGN_BINDING_LABEL,
  type BindingCardState,
} from "./BindingCard"
export {
  BINDING_SIGNATURE_TTL_SECONDS,
  bindingMessageWindow,
  bindingRpcBody,
  requestBindingSignature,
  type Eip1193Provider,
} from "./signBinding"

