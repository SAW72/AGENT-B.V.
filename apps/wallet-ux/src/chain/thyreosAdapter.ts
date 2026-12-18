import type { ChainAdapter } from "./types"

/**
 * Off by default. Address and signature sizes match SAW72/thyreos-wallet:
 * 32-byte addresses, ML-DSA-87, 100-block checkpoint finality, 3-of-5.
 */
export const thyreosAdapter: ChainAdapter = {
  id: "thyreos",
  enabled: false,
  addressLength: 32,
  stampAlgorithm: "ML-DSA-87",
  checkpointFinalityBlocks: 100,
  quorumThreshold: 3,
  quorumSeats: 5,
  governanceDelaySeconds: 172800,
}
