# Phase 2: ERC-8004-Aware Vault Adapter Spec (Base Sepolia Test-Only)

**Status:** PROPOSAL implementation on draft branch. Base Sepolia (`84532`) test-only. No mainnet, no real money, no deploy.

**Issue:** [#160](https://github.com/SAW72/AGENT-B.V./issues/160)

## Scope

1. **2-of-3 Safe migration prerequisite (`script/UpgradeSafeTo2Of3.s.sol`, `docs/PHASE2-SAFE-2OF3-PREREQUISITE.md`):**
   - Verified prerequisite gate (`verifyPreCutoverPrerequisite`) enforced inside `script/DeployERC8004VaultAdapter.s.sol` before the adapter can deploy.
   - Zero autonomous signing or broadcast.
2. **ERC-8004-aware Vault adapter (`contracts/ERC8004VaultAdapter.sol`):**
   - Additive contract; live `contracts/Vault.sol`, `contracts/Denylist.sol`, and `contracts/BotAttestationEscrow.sol` remain untouched.
   - Pinned strictly to Base Sepolia (`chainId == 84532`), live ERC-8004 Identity Registry (`0x8004A818BFB912233c491871b3d84c89A494BD9e`), live Vault (`0x1463D664fA467FBCDA4B05443434494f05e565bc`), and live Escrow (`0x3d660502D75f1e97b08c110255921b437A3C4C42`).
   - Explicitly rejects retired escrows (`0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c`, `0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d`) in both constructor and EIP-712 binding verification.
   - Exact Phase 1 `botId` derivation: `keccak256(abi.encode(uint256(84532), address(identityRegistry), uint256(agentId), uint256(version)))` (`version >= 1`).
   - **Re-attestation on transfer:** `isAttestationValid(agentId)` and `isActiveVerifiedBot(botId)` read live `ownerOf(agentId)` and `getAgentWallet(agentId)`. Any ERC-8004 NFT transfer or wallet change immediately invalidates attestation until the new `agentWallet` calls `reattestOnTransfer` or `reattestOnTransferWithBinding`, which increments `version`, supersedes the prior `botId` (and burns it on `Vault` when the adapter owns `Vault`), re-checks `Denylist`, and binds the new `(owner, agentWallet)`.
   - **Single hard pending-dispute cap per bot per epoch:** `1` per bot per epoch, `604800`s (7d) default, governance bounds `[86400, 2592000]` (`[24h, 30d]`). Recovery and hostile transfer share one pending dispute cap per bot per epoch, with no arbitrator discretion on a second window.
3. **Open third-party enrollment:**
   - Any holder of an ERC-8004 `agentId` with a non-zero `getAgentWallet(agentId)` can self-enroll directly (`enroll`) or via EIP-712 `AgentBVBinding` signature (`enrollWithBinding`), gated by fail-closed `Denylist.check(...) == None` and `maxSelfEnrollTier` (default `Tier.Financial`).
