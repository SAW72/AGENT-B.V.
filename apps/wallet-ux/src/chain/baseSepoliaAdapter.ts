import type { ChainAdapter } from "./types"

/** Default spoke. Unchanged Base Sepolia wallet behavior lives outside this adapter. */
export const baseSepoliaAdapter: ChainAdapter = {
  id: "base-sepolia",
  enabled: true,
  addressLength: 20,
  stampAlgorithm: "ECDSA",
  chainId: 84532,
}
