/** Canonical stamp body. Same layout as cross_chain/stamp_v1.py. No signature is produced here. */

const textEncoder = new TextEncoder()

export const STAMP_DOMAIN = "abv/stamp/v1"
export const ALGORITHM = "ML-DSA-87"

export type StampFields = {
  thyreosChainId: Uint8Array
  sourceChainId: bigint
  fingerprintHash: Uint8Array
  botId: string
  tier: number
  insurance: number
  issuedAt: bigint
  expiresAt: bigint
  sequence: bigint
  allowlistEpoch: bigint
  attestor: Uint8Array
  erc8004?: { agentId: bigint; registry: Uint8Array }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function u64(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffffffffffffffffn) throw new Error("bad_u64")
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, value, true)
  return out
}

function exact(bytes: Uint8Array, length: number, code: string): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error(code)
  return bytes
}

export function encodeStampBody(stamp: StampFields): Uint8Array {
  const chain = exact(stamp.thyreosChainId, 32, "bad_thyreos_chain")
  if (chain.every((part) => part === 0)) throw new Error("bad_thyreos_chain")
  if (stamp.sourceChainId === 1n || stamp.sourceChainId === 8453n) throw new Error("mainnet_refused")
  const fingerprint = exact(stamp.fingerprintHash, 32, "bad_fingerprint")
  if (stamp.botId !== stamp.botId.trim() || stamp.botId.length === 0 || stamp.botId.includes("\u0000")) {
    throw new Error("bad_bot_id")
  }
  const bot = textEncoder.encode(stamp.botId)
  if (bot.length < 1 || bot.length > 64) throw new Error("bad_bot_id")
  if (!Number.isInteger(stamp.tier) || stamp.tier < 0 || stamp.tier > 255) throw new Error("bad_tier")
  if (!Number.isInteger(stamp.insurance) || stamp.insurance < 0 || stamp.insurance > 255) throw new Error("bad_insurance")
  if (stamp.expiresAt <= stamp.issuedAt) throw new Error("bad_expiry")
  if (stamp.sequence < 1n) throw new Error("bad_sequence")
  const attestor = exact(stamp.attestor, 32, "bad_attestor")
  if (attestor.every((part) => part === 0)) throw new Error("bad_attestor")
  const head = concat([
    Uint8Array.of(1),
    chain,
    u64(stamp.sourceChainId),
    fingerprint,
    Uint8Array.of(bot.length),
    bot,
    Uint8Array.of(1, 1, 0, stamp.tier, stamp.insurance),
    u64(stamp.issuedAt),
    u64(stamp.expiresAt),
    u64(stamp.sequence),
    u64(stamp.allowlistEpoch),
    attestor,
  ])
  if (!stamp.erc8004) return concat([head, Uint8Array.of(0)])
  const registry = exact(stamp.erc8004.registry, 20, "bad_erc8004")
  if (registry.every((part) => part === 0)) throw new Error("bad_erc8004")
  return concat([head, Uint8Array.of(1), u64(stamp.erc8004.agentId), registry])
}

export function signedStampMessage(body: Uint8Array): Uint8Array {
  return concat([
    textEncoder.encode(STAMP_DOMAIN),
    Uint8Array.of(0),
    textEncoder.encode(ALGORITHM),
    Uint8Array.of(0),
    body,
  ])
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((part) => part.toString(16).padStart(2, "0")).join("")
}
