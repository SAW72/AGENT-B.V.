import type { Address } from "viem"
import {
  LIVE_ESCROW_ADDRESS,
  RETIRED_ESCROW_ADDRESSES,
  parseChecksumAddress,
  sameAddress,
} from "./constants"
import { Phase1BindingError } from "./errors"

export function isRetiredEscrowAddress(value: string | null | undefined): boolean {
  if (typeof value !== "string" || value.trim() === "") return false
  const address = parseChecksumAddress(value)
  if (!address) return false
  return RETIRED_ESCROW_ADDRESSES.some((retired) => sameAddress(retired, address))
}

export function isAllowedEscrowAddress(value: string | null | undefined): boolean {
  if (typeof value !== "string" || value.trim() === "") return false
  const address = parseChecksumAddress(value)
  return address === LIVE_ESCROW_ADDRESS
}

export function assertLiveEscrowAddress(value: string | null | undefined): Address {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Phase1BindingError("UNKNOWN_ESCROW", "Escrow address is required and must be the live Base Sepolia Escrow.")
  }
  if (isRetiredEscrowAddress(value)) {
    const address = parseChecksumAddress(value)
    throw new Phase1BindingError(
      "RETIRED_ESCROW",
      `Escrow ${address} is retired and is excluded from Phase 1 binding.`,
    )
  }
  const address = parseChecksumAddress(value)
  if (!address || address !== LIVE_ESCROW_ADDRESS) {
    throw new Phase1BindingError(
      "UNKNOWN_ESCROW",
      "Only the live Base Sepolia Escrow 0x3d660502D75f1e97b08c110255921b437A3C4C42 is allowed.",
    )
  }
  return address
}
