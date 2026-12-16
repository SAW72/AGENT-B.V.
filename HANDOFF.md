# HANDOFF

## Status (2026-12-16)

Stage 1 is complete. The first live attested Grok audit used the software scorer for bot `grok-001`. The local stamp API returned that stamp (`attestation_grade` true, `scoring_mode` software, fingerprint hash `18d0a18869260463b8c4fc894fde313ed5c05fa299e7cff22cbaf754ee37c581`). Record: `docs/stage1-live-audit-2026-12-16.md`. Merged in PR #168 (`5512c5a`).

Stage 2 adapter fork-test is complete on Base Sepolia (chain 84532). PR #169 (`8ca0bff`) added `test/ERC8004VaultAdapter1271Fork.t.sol`. The fork enrolls an ERC-1271 wallet against the live Vault and the live escrow. The enrollment is not written to the live Vault, because the adapter is not the Vault owner. Nothing was broadcast.

The two-of-three Safe upgrade remains a manual Spencer step before the adapter can be enrolled as a Vault owner. Safe `0x12b3683A30De9845767c1f27a5D23591cA83dD54` still has 2 owners and threshold 2. `DeployERC8004VaultAdapter` refuses `--broadcast`, and `simulateDeploy` reverts until that Safe is 2-of-3. Do not change the live Safe owners or threshold from this handoff.

`LIVE_SUBMIT`, `SPENCER_RUN_AUTH`, `KILL_SWITCH`, and `POINTS_ENABLED` stay unchanged. Design drafts PR #170 and PR #171 stay unmerged.

## ERC-1271 vault adapter (2026-12-11)

Adapter-side only, on branch `grok/pq-erc1271-vault-adapter`. Base Sepolia (`84532`) test-only. `contracts/Vault.sol` and `contracts/BotAttestationEscrow.sol` are unchanged.

- New error: `InvalidContractSignature(address)`. Selector: `0xa20b5405` (`cast sig "InvalidContractSignature(address)"`).
- `enrollWithBinding(AgentBindingMessage,bytes)` and `reattestOnTransferWithBinding(AgentBindingMessage,bytes)` ABIs are unchanged. `signature` stays `bytes` and may be any length.
- A smart-wallet signer signs the same EIP-712 digest `hashBindingMessage` returns (domain `AgentBV-ERC8004VaultAdapter` / `2`, `chainId` 84532, `verifyingContract` = the adapter). `isValidSignature(bytes32,bytes)` must return `0x1626ba7e`.
- The digest binds chainId, verifyingContract, agentWallet, and the entrypoint purpose (`BindingAction`). It is single-use (`BindingAlreadyUsed`), and it is marked used only after the signature check succeeds.
- An `agentWallet` with no code still uses `ECDSA.tryRecover` and reverts `SignerMismatch(address,address)` on mismatch. A malformed EOA signature reverts `SignerMismatch(agentWallet, address(0))` instead of OpenZeppelin `ECDSAInvalidSignature*` errors. An `agentWallet` with code that fails ERC-1271 reverts `InvalidContractSignature`. A wallet revert does not bubble.
- OpenZeppelin `SignatureChecker` v5.7 is `pragma ^0.8.24` and uses Cancun `mcopy`. This repo pins solc `0.8.20` and `evm_version = shanghai`, so the adapter does not import that library and does not perform its staticcall. `_isValidERC1271SignatureNow` is a bounded assembly `staticcall` with a 32-byte output buffer (at most 32 bytes of returndata are copied) and the same acceptance semantics: success, `returndatasize >= 32`, and the first word equal to the left-aligned magic `0x1626ba7e`.
- EIP-7702 delegated EOAs have code (`0xef0100` || delegate) so they take the ERC-1271 path; their delegate must implement `isValidSignature`, otherwise use direct `enroll()` / `reattestOnTransfer()`.
- Counterfactual (undeployed) smart accounts take the EOA branch and fail with `SignerMismatch`; ERC-6492 is not supported, deploy the wallet first or use direct `enroll()`.
- Wallet UX: `apps/wallet-ux` has no ERC8004VaultAdapter ABI file. `apps/wallet-ux/scripts/sync-abis.mjs` does not copy an adapter artifact. The escrow ABI file was not touched and was not regenerated. If the app later decodes adapter errors, that ABI JSON must include `InvalidContractSignature(address)`.

## Base Sepolia readiness (2026-12-16)

The adapter from this branch is on main at `f865f7f` (PR #166). Offline unit tests for `ERC8004VaultAdapter`, the ERC-1271 suite, and the invariant suite passed.

Read-only Base Sepolia (chain 84532). Nothing was broadcast.

- Safe `0x12b3683A30De9845767c1f27a5D23591cA83dD54` has 2 owners and threshold 2. It is not yet 2-of-3.
- Timelock `0xa1abD23Ae5A3aaAfda29345Df64F9Aa45ac6ca33` still grants `PROPOSER_ROLE`, `EXECUTOR_ROLE`, and `CANCELLER_ROLE` to that Safe. `address(0)` does not have `EXECUTOR_ROLE`.
- Vault `0x1463D664fA467FBCDA4B05443434494f05e565bc` owner is that timelock. Escrow `0x3d660502D75f1e97b08c110255921b437A3C4C42` has code.
- `DeployERC8004VaultAdapter` still reverts on `--broadcast`. `simulateDeploy` reverts until the Safe is 2-of-3. Spencer broadcasts after that prerequisite. This session did not.

`test/ERC8004VaultAdapter1271Fork.t.sol` forks Base Sepolia, checks that gate, and enrolls an ERC-1271 wallet against the live Vault and the live escrow. The adapter is not the Vault owner, so the enrollment is not written to the live Vault. The fork test does not broadcast.
