import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem"
import {
  LIVE_IDENTITY_REGISTRY,
  PHASE1_BINDING_CHAIN_ID,
  assertAgentId,
  assertChainId,
  assertRegistry,
  assertVersion,
} from "./constants"

export type DeriveVersionedBotIdOptions = {
  chainId?: bigint | number
  registry?: Address | string
}

/**
 * Domain-separated, versioned botId for Base Sepolia.
 * keccak256(abi.encode(84532, live ERC-8004 registry, agentId, version)).
 * There is no helper that left-pads an agent id to 32 bytes.
 */
export function deriveVersionedBotId(
  agentId: bigint,
  version: bigint,
  options: DeriveVersionedBotIdOptions = {},
): Hex {
  const chainId = assertChainId(options.chainId ?? PHASE1_BINDING_CHAIN_ID)
  const registry = assertRegistry(options.registry ?? LIVE_IDENTITY_REGISTRY)
  const id = assertAgentId(agentId)
  const ver = assertVersion(version)
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
      [chainId, registry, id, ver],
    ),
  )
}
