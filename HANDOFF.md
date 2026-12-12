# HANDOFF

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
