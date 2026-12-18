export type ChainAdapterId = "base-sepolia" | "thyreos"

export type ChainAdapter = {
  id: ChainAdapterId
  enabled: boolean
  addressLength: 20 | 32
  /** Base actions stay ECDSA. Thyreos stamps are ML-DSA-87. */
  stampAlgorithm: "ECDSA" | "ML-DSA-87"
  chainId?: number
  checkpointFinalityBlocks?: number
  quorumThreshold?: number
  quorumSeats?: number
  governanceDelaySeconds?: number
}
