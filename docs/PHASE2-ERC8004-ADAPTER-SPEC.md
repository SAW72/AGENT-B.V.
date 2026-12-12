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
   - Explicitly rejects retired escrows (`0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c`, `0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d`) in both constructor and EIP-712 binding verification, and rejects the superseded Vault (`0xa1a067D2F58Ae54d4bb5Ec06d893B29E23A45CB7`, `SupersededVault`) in the constructor.
   - Constructor requires pairwise distinct `(identityRegistry, vault, escrow)` (`DuplicateAddress`), non-zero addresses, and code at each of the three.
   - Exact Phase 1 `botId` derivation: `keccak256(abi.encode(uint256(84532), address(identityRegistry), uint256(agentId), uint256(version)))` (`version >= 1`). Vector: `(10976, 1)` = `0x0bf6ee34a7f5bd619fd4a96621adf4f0595591432f72d036530fe6cfcb854330`.
   - **Re-attestation on transfer:** `isAttestationValid(agentId)` and `isActiveVerifiedBot(botId)` read live `ownerOf(agentId)` and `getAgentWallet(agentId)`. Any ERC-8004 NFT transfer or wallet change immediately invalidates attestation until the new `agentWallet` calls `reattestOnTransfer` or `reattestOnTransferWithBinding`, which increments `version`, supersedes the prior `botId` (and burns it on `Vault` when the adapter owns `Vault`), re-checks `Denylist`, and binds the new `(owner, agentWallet)`.
   - **Per-botId attestation snapshot:** `botIdAttestation[botId] = (owner, agentWallet)` is written once at enroll / re-attest and never overwritten. `HostileTransfer` authorization uses this per-`botId` snapshot (or the live owner/wallet), so a thief re-attesting to `v2` cannot lock the displaced `v1` owner out of a `HostileTransfer` dispute on `v1`. `Recovery` requires the live owner or live agentWallet.
   - **Single hard pending-dispute cap per agent:** one window per `agentId` across all versions. Opening a window sets `nextAllowedDisputeAt[agentId] = block.timestamp + epochLengthSeconds`; the next open reverts `PendingDisputeCapReached(agentId, nextAllowedAt, existingKind)` while `block.timestamp < nextAllowedDisputeAt[agentId]`. The value is monotonic, so `setEpochLengthSeconds` only affects windows opened after the change and never unlocks an active window early. Re-attesting to a new version does not reset the window. `epochLengthSeconds` defaults to `604800`s (7d) with governance bounds `[86400, 2592000]` (`[24h, 30d]`). Recovery and hostile transfer share the cap, with no arbitrator discretion on a second window. State: `nextAllowedDisputeAt`, `latestDisputeWindow` (`opened, kind, openedBy, botId, openedAt, closesAt`), `disputeWindowCount`. `canOpenPendingDisputeWindow(botId, ts)` returns `(allowed, nextAllowedAt, hasExisting, existingKind)`.
   - **Vault ownership:** the live `Vault` is `Ownable2Step`. Governance hands it to the adapter with `Vault.transferOwnership(adapter)` and then `adapter.acceptVaultOwnership()` (`onlyOwner onlyPinnedChain`). `adapter.transferVaultOwnership(newOwner)` (`onlyOwner onlyPinnedChain`, non-zero) starts a handoff away from the adapter; `newOwner` completes it with `Vault.acceptOwnership()`. Events: `VaultOwnershipAccepted`, `VaultOwnershipTransferStarted`. `contracts/Vault.sol` is not modified; the adapter calls it through `IVaultOwnable2Step`.
   - **Governance guards:** `renounceOwnership()` always reverts `RenounceOwnershipDisabled`. `setEpochLengthSeconds` and `setMaxSelfEnrollTier` are `onlyOwner onlyPinnedChain`.
3. **Open third-party enrollment:**
   - Any holder of an ERC-8004 `agentId` with a non-zero `getAgentWallet(agentId)` can self-enroll directly (`enroll`) or via a signed Phase 2 binding (`enrollWithBinding(message, signature)`), gated by fail-closed `Denylist.check(...) == None` and `maxSelfEnrollTier` (default `Tier.Financial`).

## Phase 2 EIP-712 binding

Phase 2 signatures use their own domain, so Phase 1 `AgentBVBinding` signatures (domain `"AgentBVBinding"` / `"1"`, `verifyingContract = escrow`) are never accepted by the adapter, and Phase 2 signatures are not valid for Phase 1.

- Domain: `EIP712Domain(name = "AgentBV-ERC8004VaultAdapter", version = "2", chainId = 84532, verifyingContract = address(adapter))`.
- Primary type:

```
AgentBVAdapterBinding(uint256 agentId,uint256 version,bytes32 botId,address vault,address escrow,address agentWallet,bytes32 weightHash,bytes32 behaviorSig,bytes32 promptHash,uint8 tier,uint8 actionKind,uint256 issuedAt,uint256 expiresAt)
```

- `actionKind`: `0 = Enroll` (only `enrollWithBinding`, `version == 1`), `1 = Reattest` (only `reattestOnTransferWithBinding`, `version == activeVersion + 1`). A mismatch reverts `WrongBindingAction`.
- Every `BotSpec` field (`weightHash`, `behaviorSig`, `promptHash`, `tier`) is signed and is read only from the signed message, so a relayer cannot front-run with different fingerprints (reverts `SignerMismatch`).
- Checks, in order: pinned chain, `vault == live Vault` (`UnpinnedVault`), escrow not retired (`RetiredEscrow`), `escrow == live Escrow` (`UnpinnedEscrow`), `version != 0`, `botId == deriveVersionedBotId(agentId, version)` (`BotIdMismatch`), `agentWallet == live getAgentWallet(agentId)` (`UnauthorizedAgentWallet`), `expiresAt > issuedAt` (`InvalidValidityWindow`), `block.timestamp < expiresAt` (`BindingExpired`), digest unused (`BindingAlreadyUsed`), then the signature check. The digest is marked used only after that check succeeds.
- An `agentWallet` with no code is an EOA: `ECDSA.tryRecover`. A mismatch reverts `SignerMismatch(agentWallet, recovered)`. A malformed signature does not revert inside the ECDSA library; it reverts `SignerMismatch(agentWallet, address(0))`.
- An `agentWallet` with code is a smart wallet: ERC-1271, described below.
- `hashBindingMessage(message)` returns the digest; `bindingDomainSeparator()` returns the domain separator.

## ERC-1271 smart-wallet signatures

`enrollWithBinding` and `reattestOnTransferWithBinding` take the same `bytes signature` as before. The function ABIs are unchanged. The signature may be any length. The adapter does not assume 65 bytes.

When `agentWallet` has code (Safe, a 4337 account, or any other ERC-1271 wallet), the adapter staticcalls `isValidSignature(digest, signature)` with a bounded assembly `staticcall` that copies at most 32 bytes of returndata into a 32-byte output buffer and accepts only the left-aligned magic word `0x1626ba7e`. That is the same acceptance semantics as OpenZeppelin `SignatureChecker.isValidERC1271SignatureNow` (success, at least 32 bytes returned, first word equals the magic), not that library's staticcall. The installed OpenZeppelin v5.7 source is `pragma ^0.8.24` and uses the Cancun `mcopy` opcode, which this repo cannot compile under the pinned solc `0.8.20` and `evm_version = shanghai`. A revert, a return shorter than 32 bytes, or any other first word reverts `InvalidContractSignature(agentWallet)` (`0xa20b5405`). Extra returndata after the first word is ignored. The wallet revert does not bubble. The digest is not marked used on failure, so a reverting `isValidSignature` cannot consume the binding or brick the adapter. A returndata bomb cannot force the adapter to copy more than 32 bytes.

EIP-7702 delegated EOAs have code (`0xef0100` || delegate) so they take the ERC-1271 path; their delegate must implement `isValidSignature`, otherwise use direct `enroll()` / `reattestOnTransfer()`.

Counterfactual (undeployed) smart accounts take the EOA branch and fail with `SignerMismatch`; ERC-6492 is not supported, deploy the wallet first or use direct `enroll()`.

The EIP-712 digest already binds chainId `84532`, `verifyingContract` (this adapter), `agentWallet`, and the entrypoint purpose (`actionKind`: Enroll or Reattest). A signature that is valid for one smart wallet cannot be substituted for a different `agentWallet` or a different entrypoint. Each digest is single-use (`BindingAlreadyUsed`).

A smart-wallet signer signs the digest from `hashBindingMessage` and returns `0x1626ba7e` from `isValidSignature(bytes32,bytes)`.

`apps/wallet-ux` has no adapter ABI file. `scripts/sync-abis.mjs` does not copy an adapter artifact, and the escrow ABI is unchanged. If a wallet-ux adapter ABI is added later, it must include `InvalidContractSignature(address)` so the app can decode that revert.
