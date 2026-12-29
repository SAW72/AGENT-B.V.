# Thyreos Testnet Rewards Payout Service

Testnet only. These tokens have no monetary value. No conversion to a future mainnet token is promised.

Implements sections 1 to 6 of `/workspace/plans/thyreos-testnet-rewards-plan.md` and the HTTP/JSON API contract in `/workspace/plans/thyreos-rewards-api.md`.

Pinned network (fail closed on any mismatch):
- Network id: `19741`
- Chain id: `c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6`
- Read endpoint allowlist: `https://testnet.thyreos.dev` only

## Architecture

- **Cloudflare Worker + Durable Object** (`worker.mjs`, `wrangler.jsonc`): single-writer `RewardsLedgerDO` serializes all reservations, limit checks, nonces, and payout state transitions, with a 10-minute `alarm()` for verification, expiration sweeps, and batched payouts.
- **Portable core** (`src/`): pure ES modules using `@noble/hashes` and `@noble/post-quantum` with no Node-only runtime dependencies in `src/ledger.mjs`, `src/http.mjs`, `src/auth.mjs`, `src/crypto.mjs`, `src/signer.mjs`, and `src/chainClient.mjs`.
- **Offline tests**: `npm test` runs `node --test test/*.test.mjs` completely offline using throwaway generated ML-DSA-87 keys and mock chain/broadcaster adapters.

## Safety defaults (all active out of the box)

1. **Paused by default**: starts with `paused: true` and `season.status: "closed"`. No registrations or payouts occur until an operator records funded pool balances, opens a season, and unpauses.
2. **POS and migration disabled by default**: `pos` and `migration` stay disabled until an operator records verification that those apps produce Thyreos testnet transactions and enables them via `POST /v1/admin/apps`.
3. **Live payout broadcast disabled by default**: `createDisabledLiveBroadcaster()` refuses to broadcast with `live_payout_disabled` until the `POST https://testnet.thyreos.dev/v1/submit` JSON wire format is directly verified against the node and `LIVE_PAYOUT_ENABLED` is explicitly turned on. The ML-DSA-87 transfer signer itself (`src/signer.mjs`) is cryptographically verified against live testnet transfer `ebe8b063ad1cd728fa6d2ce56cce83de01e465fe2de0977a4b5294fbc43e7b35` (120-byte payload, `l1f/tx-id/v1`, context `l1f/tx/v1`, 1:1 whole-integer u128 token units).
4. **No keys in repo**: signer keys and HMAC secrets are injected via Cloudflare Worker secrets (`wrangler secret put`) and never logged.

## Value-at-Risk List

Every outflow path, who can trigger it, and its enforced limit:

| Outflow path | Who can trigger it | Hard limits and gates |
| --- | --- | --- |
| Routine usage rewards (A1, A2, P1, P2, M1, M2) | Authenticated app server (`agent-bv`, `pos`, or `migration`) with a valid builder session, pre-registered before broadcast, verified on `testnet.thyreos.dev` as `NODE-CLAIMED FINAL`, paid automatically in 10-minute batches | Per-rule caps (A1/P1/M1 once; A2 3/24h; P2 4/24h; M2 2/24h); 15,000 test tokens per builder per rolling 24h across all apps; 300,000 per builder per season; global 2,000,000 per rolling 24h; bounded by funded pool solvency invariant; POS and migration disabled until operator-verified |
| Cross-app bonus (B5: 5,000) | Triggered automatically by the service when a builder registers the first qualifying action completing all 3 apps | Once per builder; requires all 3 apps enabled and first actions verified; counted in 300,000 season cap, 2,000,000 global 24h cap, and pool solvency |
| Building milestones (B1: 10,000, B2: 10,000, B3: 20,000) | App server requests milestone with registered agent; enters `review` only after 100 confirmations + verified agent & milestone evidence; **cannot pay without human operator approval** via `POST /v1/admin/reviews/{rewardId}` | At most one of B1/B2/B3 per project; 2 projects per builder per rolling 7d; 24-hour mandatory review hold; reviewer cannot be builder; trusted Agent BV attestation + denylist re-checked immediately before payment; counted in 300,000 season cap, global 24h cap, and pool solvency |
| Independent reuse milestone (B4: 50,000) | App server (`agent-bv`) requests B4 with registered agent; requires 100 confirmations + 2 other independent builders' verified reuse anchors + **human operator approval** | Once per project; 1 per builder per rolling 30d; 24-hour mandatory review hold; reviewer cannot be builder; trusted Agent BV attestation + denylist re-checked immediately before payment; counted in 300,000 season cap, global 24h cap, and pool solvency |
| Operator pool withdrawal (reserve / hot wallet top-down) | Authenticated operator only (`POST /v1/admin/season` with `withdrawAmount`) | Refused if withdrawal would reduce `reserveBalance + payoutWalletBalance` below `outstandingRewards + outstandingFees` |
| Appeal restoration | Builder submits 1 appeal via `POST /v1/actions/{actionId}/appeal`; **only operator** can uphold via `POST /v1/admin/reviews/{rewardId}` | At most 1 appeal per reward; paid rewards are never clawed back; if funds were released, restoration requires atomic re-reservation within funded pool solvency |

## Pool Funding Needs and Operator Funding Steps

Nothing is funded by this repository. Do not add minting; fund strictly from an existing Thyreos testnet token allocation.

### Funding needs (PROPOSAL, test-only)
- **Illustrative season budget**: `10,000,000` Thyreos test tokens (70% / `7,000,000` targeted for Agent BV and agent-driven rewards; 30% / `3,000,000` for other rewards).
- **Scale check**: 100 builders earning the first manual reward in all 3 apps uses `450,000` test tokens.
- **Open only with what is funded**: if a smaller amount is funded, open the season with that actual funded balance. Only tokens already received on-chain count.
- **Split storage**: keep the majority (for example 80% to 90%) in an operator-controlled Thyreos testnet reserve wallet, and move smaller tranches (for example 10% to 20%) into the service's dedicated testnet payout hot wallet.
- **Low-pool alert**: `GET /v1/admin/status` and `tick()` raise `lowPoolAlert: true` when available unreserved funds fall below 20% of `seasonFunding`.

### How an operator funds the pool (do not run until approved for deploy)
1. Provision two dedicated Thyreos testnet ML-DSA-87 wallets (no mainnet use, no shared keys): an **operator reserve wallet** and a **service payout wallet**.
2. Fund the operator reserve wallet from an existing Thyreos testnet allocation (for example via the operator-approved builder grant route) and verify its balance on `GET https://testnet.thyreos.dev/v1/balance/{reserveAddress}`.
3. Transfer an initial hot tranche from the reserve wallet to the service payout wallet and verify inclusion + `NODE-CLAIMED FINAL` on `https://testnet.thyreos.dev`.
4. Store the payout wallet keypair and HMAC secrets in Cloudflare Worker secrets (`wrangler secret put`, never committed or logged).
5. Call `POST /v1/admin/season` with the verified `reserveBalance`, `payoutWalletBalance`, `maxFeePerPayout` (currently `"0"` observed on testnet), and `status: "open"`.
6. Call `POST /v1/admin/pause` with `{"paused": false, "reason": "season_01_open"}` once ready to accept pre-registrations.
7. When `hotWalletNeedsTopUp` or `lowPoolAlert` triggers, transfer another tranche from reserve to payout wallet and update balances via `POST /v1/admin/season`.

## Running tests offline

```bash
cd services/thyreos-rewards
npm install
npm test
```
