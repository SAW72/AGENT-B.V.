import type { Hex } from "viem"
import {
  DEFAULT_EPOCH_LENGTH_SECONDS,
  MAX_EPOCH_LENGTH_SECONDS,
  MIN_EPOCH_LENGTH_SECONDS,
  PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH,
  assertBotId,
} from "./constants"
import { Phase1BindingError } from "./errors"

export const DISPUTE_WINDOW_KINDS = ["recovery", "hostile-transfer"] as const
export type DisputeWindowKind = (typeof DISPUTE_WINDOW_KINDS)[number]

export type OpenPendingDisputeWindow = {
  botId: Hex | string
  epochIndex: bigint
  kind: DisputeWindowKind
}

export function validateEpochLengthSeconds(seconds: bigint | number): boolean {
  const value = typeof seconds === "bigint" ? seconds : BigInt(seconds)
  return value >= MIN_EPOCH_LENGTH_SECONDS && value <= MAX_EPOCH_LENGTH_SECONDS
}

export function computeEpochIndex(
  timestampSeconds: bigint | number,
  epochLengthSeconds: bigint | number = DEFAULT_EPOCH_LENGTH_SECONDS,
): bigint {
  const length = typeof epochLengthSeconds === "bigint" ? epochLengthSeconds : BigInt(epochLengthSeconds)
  if (!validateEpochLengthSeconds(length)) {
    throw new Phase1BindingError(
      "EPOCH_LENGTH_OUT_OF_RANGE",
      "Epoch length must be between 86400 seconds (24 hours) and 2592000 seconds (30 days).",
    )
  }
  const timestamp = typeof timestampSeconds === "bigint" ? timestampSeconds : BigInt(timestampSeconds)
  if (timestamp < 0n) {
    throw new Phase1BindingError("INVALID_TIMESTAMP", "Epoch timestamp must be a non-negative unix time in seconds.")
  }
  return timestamp / length
}

function assertDisputeKind(kind: string): DisputeWindowKind {
  if (kind === "recovery" || kind === "hostile-transfer") return kind
  throw new Phase1BindingError(
    "INVALID_DISPUTE_KIND",
    "Pending dispute kind must be recovery or hostile-transfer.",
  )
}

/**
 * One pending-dispute window per bot per epoch, shared by recovery and
 * hostile-transfer. A second window is not allowed.
 */
export function canOpenPendingDisputeWindow(args: {
  botId: Hex | string
  epochIndex: bigint
  kind: DisputeWindowKind
  openWindows: readonly OpenPendingDisputeWindow[]
}): boolean {
  assertDisputeKind(args.kind)
  const botId = assertBotId(String(args.botId))
  const used = args.openWindows.reduce((count, window) => {
    const openId = assertBotId(String(window.botId))
    return openId === botId && window.epochIndex === args.epochIndex ? count + 1 : count
  }, 0)
  return used < PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH
}
