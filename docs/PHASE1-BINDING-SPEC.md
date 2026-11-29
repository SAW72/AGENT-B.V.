# Phase 1 Binding Spec for Agent B.V.

**Status:** Phase 1 implementation on this branch. Test-only. Base Sepolia (`84532`) only.

**Issue:** [#160](https://github.com/SAW72/AGENT-B.V./issues/160)

**Not in scope:** no mainnet, no real money, no contract changes, no deploy. Relayer Backend and Wallet UX build sequentially on this branch after Step 1 lands.

**Phase 2 is PROPOSAL ONLY.** Do not implement a Vault adapter with re-attestation on transfer, a 2-of-3 Safe config change, or open third-party enrollment in this phase.

This document is the concrete Phase 1 contract between Binding (this package), Relayer Backend, and Wallet UX. Canonical machine-readable constants live in `config/phase1-binding.base-sepolia.json`. TypeScript helpers and tests live in `apps/wallet-ux/src/binding/`. Relayer Backend must import the JSON (or the same exported constants) and must not copy magic addresses or numbers.

## 1. Domain-separated, versioned `botId`

Bare zero-pad `bytes32(agentId)` is dropped completely. There is no helper for it.

```
botId = keccak256(abi.encode(uint256 chainId, address registry, uint256 agentId, uint256 version))
```

Pinned inputs:

| Field | Value |
|---|---|
| `chainId` | `84532` (Base Sepolia). Any other chain id is rejected. |
| `registry` | `0x8004A818BFB912233c491871b3d84c89A494BD9e` (ERC-8004 Identity Registry). Any other registry is rejected. |
| `agentId` | ERC-8004 `uint256` agent id. |
| `version` | Starts at `1`. Values `< 1` or outside `uint256` are rejected. |

TypeScript uses `viem`:

```
keccak256(encodeAbiParameters(
  [{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
  [chainId, registry, agentId, version]
))
```

Solidity must use the same `abi.encode` types, not `abi.encodePacked`. The fixture `deriveVersionedBotId(10976, 1)` must match:

```
cast keccak $(cast abi-encode "f(uint256,address,uint256,uint256)" \
  84532 0x8004A818BFB912233c491871b3d84c89A494BD9e 10976 1)
```

Expected digest: `0x0bf6ee34a7f5bd619fd4a96621adf4f0595591432f72d036530fe6cfcb854330`. That value is not the 32-byte zero-pad of `10976` (`0x...2ae0`).

## 2. Signed binding message and wallet-match gate

The agent wallet signs EIP-712 typed data that binds `agentId + version` to the Vault/Escrow `botId`.

**Domain (`AgentBVBinding` version `1`):**

| Field | Value |
|---|---|
| `name` | `AgentBVBinding` |
| `version` | `1` |
| `chainId` | `84532` |
| `verifyingContract` | live Escrow `0x3d660502D75f1e97b08c110255921b437A3C4C42` |

**Message fields:**

| Field | Type |
|---|---|
| `agentId` | `uint256` |
| `version` | `uint256` |
| `botId` | `bytes32` |
| `vault` | `address` |
| `escrow` | `address` |
| `agentWallet` | `address` |
| `issuedAt` | `uint256` |
| `expiresAt` | `uint256` |

`buildBindingTypedData` and `verifyBindingSignature` fail closed when:

- `chainId !== 84532`
- `vault` is not the live Vault `0x1463D664fA467FBCDA4B05443434494f05e565bc`
- `escrow` is not the live Escrow (retired escrows get a distinct retired-escrow error; unknown addresses are rejected)
- `version < 1`
- `botId !== deriveVersionedBotId(agentId, version)`
- `agentWallet` is the zero address
- `expiresAt <= issuedAt`
- the message is expired (`now >= expiresAt`)
- the recovered signer is not `agentWallet`

### Fail-closed pre-sign wallet-match gate

`checkWalletMatchGate({ erc8004AgentWallet, vaultOperator, connectedWallet? })` must pass before a wallet is asked to sign.

- Fail closed if `erc8004AgentWallet` or `vaultOperator` is null, undefined, empty, or the zero address (including a wallet cleared after an ERC-8004 NFT transfer, or a bot not enrolled in the Vault).
- Require `erc8004AgentWallet` and `vaultOperator` to match, case-insensitively.
- If `connectedWallet` is passed, it must also match `vaultOperator`, case-insensitively.

In words: `getAgentWallet(agentId) == vault.operator(botId)`, and the connected signer, when present, is that same wallet.

## 3. Epoch pending-dispute cap

| Constant | Value |
|---|---|
| `PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH` | `1` |
| `DEFAULT_EPOCH_LENGTH_SECONDS` | `604800` (7 days) |
| `MIN_EPOCH_LENGTH_SECONDS` | `86400` (24 hours) |
| `MAX_EPOCH_LENGTH_SECONDS` | `2592000` (30 days) |

The epoch length can be changed later, but only inside `[24h, 30d]`. `validateEpochLengthSeconds` rejects `86399` and `2592001`. The starting value is 7 days.

Hard rule, verbatim:

> recovery and hostile transfer share one pending dispute cap per bot per epoch, no arbitrator discretion on a second window.

`canOpenPendingDisputeWindow` enforces that rule. Recovery and hostile-transfer share the one window. There is no arbitrator override parameter or path. A used window in epoch `N` blocks the other kind in the same epoch. Epoch `N+1` resets the cap. Relayer Backend is the enforcement point for the live cap; this package is the shared spec and the pure helpers.

## 4. Escrow allowlist and retired exclusion

Allowlist only (Base Sepolia, live):

| Role | Address |
|---|---|
| Live Escrow | `0x3d660502D75f1e97b08c110255921b437A3C4C42` |
| Live Vault | `0x1463D664fA467FBCDA4B05443434494f05e565bc` |
| Live ERC-8004 Registry | `0x8004A818BFB912233c491871b3d84c89A494BD9e` |

Retired escrows, explicitly excluded:

- `0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c`
- `0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d`

`assertLiveEscrowAddress` accepts only the live Escrow. Retired addresses fail with a distinct retired reason. Unknown addresses are rejected.

## Out of scope (Phase 2, PROPOSAL ONLY)

Do not ship in Phase 1:

- A Vault adapter, including re-attestation on ERC-8004 transfer
- Moving the existing Safe to a 2-of-3 config with a hardware wallet on one slot
- Open third-party enrollment
- Any Solidity change in `contracts/`
- Wallet UX pages or claim-relayer runtime (those lanes build next, on this branch)
- Mainnet wiring or any production deploy
