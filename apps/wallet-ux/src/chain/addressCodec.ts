/** Fail closed on address width. 20 bytes is an EVM spoke. 32 bytes is Thyreos. */

export type AddressFamily = "evm" | "thyreos"

export type DecodedAddress = {
  family: AddressFamily
  bytes: Uint8Array
}

const ZERO_20 = new Uint8Array(20)
const ZERO_32 = new Uint8Array(32)

function copy(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes)
}

function isZero(bytes: Uint8Array): boolean {
  return bytes.every((part) => part === 0)
}

export function decodeAddress(bytes: Uint8Array): DecodedAddress {
  if (!(bytes instanceof Uint8Array)) throw new Error("address_length_refused")
  if (bytes.length === 20) {
    if (isZero(bytes)) throw new Error("address_length_refused")
    return { family: "evm", bytes: copy(bytes) }
  }
  if (bytes.length === 32) {
    if (isZero(bytes)) throw new Error("address_length_refused")
    return { family: "thyreos", bytes: copy(bytes) }
  }
  throw new Error("address_length_refused")
}

export function encodeAddress(address: DecodedAddress): Uint8Array {
  const decoded = decodeAddress(address.bytes)
  if (decoded.family !== address.family) throw new Error("address_length_refused")
  return decoded.bytes
}

/** Hex in, bytes out. Refuses padding a 20-byte address up to 32 and the reverse. */
export function parseAddressHex(text: string): DecodedAddress {
  const trimmed = text.trim()
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed
  if (hex.length !== 40 && hex.length !== 64) throw new Error("address_length_refused")
  if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error("address_length_refused")
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return decodeAddress(bytes)
}

export function addressHex(address: DecodedAddress): string {
  const bytes = encodeAddress(address)
  return `0x${[...bytes].map((part) => part.toString(16).padStart(2, "0")).join("")}`
}

export const zeroAddressesRefused = { evm: ZERO_20, thyreos: ZERO_32 }
