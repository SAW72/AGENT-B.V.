import { baseSepoliaAdapter } from "./baseSepoliaAdapter"
import { thyreosAdapter } from "./thyreosAdapter"
import type { ChainAdapter, ChainAdapterId } from "./types"

export { decodeAddress, encodeAddress, parseAddressHex, addressHex } from "./addressCodec"
export { encodeStampBody, signedStampMessage, STAMP_DOMAIN, ALGORITHM } from "./canonical"
export { createMlDsa87PreviewSigner } from "./signerAdapter"
export { baseSepoliaAdapter, thyreosAdapter }
export type { ChainAdapter, ChainAdapterId }

const MAINNET_IDS = new Set(["1", "8453", "ethereum", "base"])

export function selectChainAdapter(id?: ChainAdapterId, opts?: { allowThyreos?: boolean }): ChainAdapter {
  if (id === undefined || id === "base-sepolia") return baseSepoliaAdapter
  if (id === "thyreos") {
    if (opts?.allowThyreos !== true) throw new Error("thyreos_adapter_disabled")
    return { ...thyreosAdapter, enabled: true }
  }
  throw new Error("unknown_chain")
}

export function refuseMainnetChain(chainId: number | string): void {
  if (MAINNET_IDS.has(String(chainId))) throw new Error("mainnet_refused")
}
