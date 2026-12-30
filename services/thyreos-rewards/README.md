# Thyreos Testnet Rewards Payout Service

Testnet only. These tokens have no monetary value. No conversion to a future mainnet token is promised.

Implements sections 1 to 6 of `/workspace/plans/thyreos-testnet-rewards-plan.md` and the HTTP/JSON API contract in `/workspace/plans/thyreos-rewards-api.md`.

Pinned network (fail closed on any mismatch):
- Network id: `19741`
- Chain id: `c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6`
- Read endpoint allowlist: `https://testnet.thyreos.dev` only
- HTTPS payout submit: `POST https://testnet.thyreos.dev/v1/submit` only (used only when `LIVE_PAYOUT_ENABLED="true"`)

## Architecture

- **Cloudflare Worker + Durable Object** (`worker.mjs`, `wrangler.jsonc`): single-writer `RewardsLedgerDO` serializes all reservations, limit checks, nonces, and payout state transitions, with a 10-minute `alarm()` for verification, expiration sweeps, live pool refresh, and batched payouts.
- **On-chain pool solvency** (`src/ledger.mjs`, `src/chainClient.mjs`): reserve and payout wallet balances are read live from `GET https://testnet.thyreos.dev/v1/balance/{address}` before opening a season, before every reservation, before appeal re-reservation, and before every payout batch. Operator-typed balances are not accepted. In-flight `paying` batches are checked against `/v1/tx/{tx}` during refresh so tokens already debited on chain are neither double-counted nor under-counted, while uncertain reads stay conservative.
- **70/30 season split and 20% low-pool alert**: 70% of season funding is reserved for Agent BV and agent-driven/milestone rewards (`priority70`), and 30% for other manual/bonus rewards (`other30`). `lowPoolAlert: true` triggers whenever available unreserved funds drop below 20% of `seasonFunding`.
- **Testnet HTTPS payout broadcaster** (`src/broadcaster.mjs`): posts the stored signed transfer to the pinned `https://testnet.thyreos.dev/v1/submit` with `to` (64 lowercase hex), `amount` (decimal string), `nonce` (number, the nonce already stored on that signed transfer), `signature`, and `verifyingKey`. It checks `/v1/height` for the pinned network and chain, refuses redirects, uses a timeout, and treats only HTTP 2xx with `admitted: true` and a matching tx id as admitted. HTTP 429 and `admitted: false` with reason `cap` stay held and back off. Submissions are paced at least 10 seconds apart. A tick sends at most one payout because the tick timestamp is fixed, and at most 3 submissions are attempted in one tick. If more eligible payouts remain because of that pacing, the Durable Object schedules a follow-up alarm about 10 seconds later, or at the end of a 429/cap backoff. The regular 10-minute alarm is kept. Follow-up alarms are not scheduled while paused, while LIVE_PAYOUT_ENABLED is false, or when the only remaining payouts are held or refused. Recovery and rebroadcast reuse the same stored signed transfer.
- **Offline tests**: `npm test` runs `node --test test/*.test.mjs` completely offline using throwaway generated ML-DSA-87 keys, a fake HTTPS gateway, and a mock chain client.

## Safety defaults (all active out of the box)

1. **Paused by default**: starts with `paused: true` and `season.status: "closed"`.
2. **POS and migration disabled by default**: `pos` and `migration` stay disabled until an operator records verification that those apps produce Thyreos testnet transactions and enables them via `POST /v1/admin/apps`.
3. **Live payout broadcast disabled by default**: `LIVE_PAYOUT_ENABLED` defaults to `"false"` in `wrangler.jsonc`. `createHttpsSubmitBroadcaster` refuses to submit until an operator explicitly sets `LIVE_PAYOUT_ENABLED="true"`.
4. **No keys in repo**: signer keys and HMAC secrets are injected via Cloudflare Worker secrets (`wrangler secret put`) and never logged.

## Value-at-Risk List

Every on-chain outflow path triggered by this service, who can trigger it, and its enforced limit:

| Outflow path | Who can trigger it | Hard limits and gates |
| --- | --- | --- |
| Routine usage rewards (A1, A2, P1, P2, M1, M2) | Authenticated app server (`agent-bv`, `pos`, or `migration`) with a valid builder session, pre-registered before broadcast, verified on `testnet.thyreos.dev` as `NODE-CLAIMED FINAL`, paid automatically in 10-minute batches when `LIVE_PAYOUT_ENABLED="true"` | Per-rule caps (A1/P1/M1 once; A2 3/24h; P2 4/24h; M2 2/24h); 15,000 test tokens per builder per rolling 24h across all apps; 300,000 per builder per season; global 2,000,000 per rolling 24h; 70/30 season bucket split; live on-chain `/v1/balance` solvency check; POS and migration disabled until operator-verified |
| Cross-app bonus (B5: 5,000) | Triggered automatically by the service when a builder registers the first qualifying action completing all 3 apps | Once per builder; requires all 3 apps enabled and first actions verified; counted in `other30` bucket, 300,000 season cap, 2,000,000 global 24h cap, and live on-chain pool solvency |
| Building milestones (B1: 10,000, B2: 10,000, B3: 20,000) | App server requests milestone with registered agent; enters `review` only after 100 confirmations + verified agent and milestone evidence; **cannot pay without human operator approval** via `POST /v1/admin/reviews/{rewardId}` | At most one of B1/B2/B3 per project; 2 projects per builder per rolling 7d; 24-hour mandatory review hold; reviewer cannot be builder; trusted Agent BV attestation + denylist re-checked immediately before payment; `priority70` bucket, 300,000 season cap, global 24h cap, and live on-chain pool solvency |
| Independent reuse milestone (B4: 50,000) | App server (`agent-bv`) requests B4 with registered agent; requires 100 confirmations + 2 other independent builders' verified reuse anchors + **human operator approval** | Once per project; 1 per builder per rolling 30d; 24-hour mandatory review hold; reviewer cannot be builder; trusted Agent BV attestation + denylist re-checked immediately before payment; `priority70` bucket, 300,000 season cap, global 24h cap, and live on-chain pool solvency |
| Appeal restoration | Builder submits 1 appeal via `POST /v1/actions/{actionId}/appeal`; **only operator** can uphold via `POST /v1/admin/reviews/{rewardId}` | At most 1 appeal per reward; paid rewards are never clawed back; if funds were released, restoration requires atomic re-reservation against live on-chain `/v1/balance` and season bucket caps |

**Non-outflow accounting check (not triggered by this service):**
- **Operator reserve withdrawal check** (`POST /v1/admin/pool/withdrawal-check`): this service never holds the reserve wallet key and cannot move reserve tokens on chain. Operators may withdraw surplus tokens from the pool only while the service is paused. Before an operator withdraws surplus tokens from the reserve wallet out-of-band, this endpoint refreshes live on-chain balances and reports `allowed`, `maxSafeWithdrawal`, `servicePaused`, and `withdrawOnlyWhilePaused` so the operator does not drop total pool funds below `effectiveOutstanding`.

## Pool Funding Needs and Operator Funding Steps

Nothing is funded by this repository. Do not add minting; fund strictly from an existing Thyreos testnet token allocation.

### Funding needs (PROPOSAL, test-only)
- **Illustrative season budget**: `10,000,000` Thyreos test tokens (70% / `7,000,000` reserved for Agent BV and agent-driven/milestone rewards; 30% / `3,000,000` for other rewards).
- **Scale check**: 100 builders earning the first manual reward in all 3 apps uses `450,000` test tokens.
- **Open only with what is funded on chain**: `POST /v1/admin/season` reads live on-chain `/v1/balance` for both wallets and refuses to open a season if total on-chain balance is zero.
- **Split storage**: keep ~80% to 90% in an operator-controlled Thyreos testnet reserve wallet and ~10% to 20% in the service's dedicated testnet payout hot wallet.
- **Low-pool alert**: `GET /v1/admin/status` and `tick()` raise `lowPoolAlert: true` when available unreserved funds fall below 20% of `seasonFunding`.

### How an operator funds the pool (do not run until approved for deploy)
1. Provision two dedicated Thyreos testnet ML-DSA-87 wallets (no mainnet use, no shared keys): an **operator reserve wallet** and a **service payout wallet**.
2. Fund the operator reserve wallet from an existing Thyreos testnet allocation (for example via the operator-approved builder grant route) and confirm on `GET https://testnet.thyreos.dev/v1/balance/{reserveAddress}`.
3. Transfer an initial hot tranche from the reserve wallet to the service payout wallet and confirm `NODE-CLAIMED FINAL` on `https://testnet.thyreos.dev`.
4. Store the 32-byte payout signer seed as `THYREOS_PAYOUT_SIGNER_SEED_HEX` and the HMAC secrets via `wrangler secret put` (never committed or logged). Optionally pin `THYREOS_PAYOUT_EXPECTED_ADDRESS`. Do not store expanded ML-DSA-87 key hex: the public key is 5184 characters and the secret key is 9792 characters, above the 5 KB Worker secret limit. Keep `LIVE_PAYOUT_ENABLED="false"` until ready to enable live HTTPS broadcasts.
5. Call `POST /v1/admin/season` with `reserveAddress`, `payoutWalletAddress`, `maxFeePerPayout` (`"0"` currently observed), and `status: "open"`. The service reads both balances live from `https://testnet.thyreos.dev/v1/balance` and sets `seasonFunding` from that verified on-chain total.
6. Call `POST /v1/admin/pause` with `{"paused": false, "reason": "season_01_open"}` when ready to accept pre-registrations.
7. When `hotWalletNeedsTopUp` or `lowPoolAlert` triggers, transfer another tranche on chain; the next live balance refresh automatically reflects it. Withdraw surplus tokens from the reserve wallet only while the service is paused. Before withdrawing, call `POST /v1/admin/pool/withdrawal-check` to confirm `maxSafeWithdrawal` and that the service is paused.

## Running tests offline

```bash
cd services/thyreos-rewards
npm install --prefix ../../bot_registration
npm install
npm test
```

## Operator credentials

Configure `REWARDS_OPERATOR_CREDENTIALS` as a Worker secret containing a JSON object that maps each operator id to its own secret, for example `{"reviewer-alice":"<secret>"}`. The whole secret must stay under 5 KB. A request is accepted only when `X-Rewards-Operator` names a configured operator and the HMAC was made with that operator's secret. The old shared `REWARDS_OPERATOR_SECRET` is not used, so one shared secret cannot choose an arbitrary operator id.

Builder session tokens are stored under SHA-256 hashes. Every request hashes the presented token before lookup; presenting a stored hash does not authenticate a session or scope an idempotent replay. The session token returned by session completion is sealed in the idempotency record with a key derived from that app's HMAC secret, so a storage export does not contain the live token, while an idempotent replay can still return the original token.

## Reservation expiry

A reservation expires 1 hour after registration. A first submission at exactly the expiration time is still accepted. After that, submitting returns `410 expired` with `retryable: false`, and the message says: "This reservation expired. This reward can no longer be earned from that stamp. Create a new reservation and anchor its new stamp."

For an expired reservation with no submitted transaction, the next tick releases the reserved reward and maximum fee, sets the reward to `expired` with reason `reservation_expired`, and clears its reserved amounts. The Durable Object ticks every 10 minutes, and an operator can run an immediate tick. This release happens whether or not the sender's nonce changed. If it changed, the service records `uncertain_expiry_nonce_advanced`. If the chain read fails or the nonce response is malformed, the reservation remains held with `uncertain_expiry_chain_unavailable`, and later ticks retry. A transaction submitted in time keeps its reservation during verification and review.

A stamp not submitted within the hour loses its reward and must be anchored again under a new reservation.

Both `confirmed` and `pending` in a `GET /v1/nonce/{address}` response are required and must each be a non-negative safe integer or a string of ASCII digits representing a safe integer. A missing or invalid value fails the read with `chain_unavailable`.

Authenticated operators can see flagged reservations with `GET /v1/admin/status`:
- `flaggedExpiryReservations` contains `total` (the number of all flagged expiry reservations) and `items` (at most 100). Held reservations come first, and each group is ordered newest first by expiration time. Entries are reservations flagged with a moved sender nonce or a failed chain read during expiry. Normally expired reservations without a flag are omitted.
- Each item has only `actionId`, `app`, `builderId`, `rewardIds`, `rewardStatuses` (in the same order as `rewardIds`), `expiresAt` (UTC timestamp), `reason`, and `reservationState`. `reason` is `uncertain_expiry_chain_unavailable` or `uncertain_expiry_nonce_advanced`. `reservationState` is `held` while any reward is still `reserved`, otherwise `released`. This list is returned only by this signed admin route.

Paging uses the same signed route. The admin signature covers the path and query string. Without query parameters, the response stays the default newest 100, held first, with `total`, and does not include `nextCursor`. Optional `limit` is an integer from 1 to 100. Optional `cursor` is a non-negative integer offset. When either parameter is present, the list also includes `nextCursor`, the next offset as a string, or `null` when there are no more entries. Invalid parameters return `400 invalid_request`. The cursor is a position in the list, so rows can be missed or repeated if the list changes between pages.

In enforce mode, action registration verifies the bot proof, including refusing a proof that was already used, before the pool balance, height, and sender nonce reads. The proof is recorded as used only after those reads and the other registration checks succeed, immediately before the reservation is saved. A failed chain read therefore returns its retryable `503` without using up the proof, and the same proof can be retried. Recording the proof is the existing check-and-write, serialized by the Durable Object queue, so two simultaneous requests cannot both use one proof. If recording the proof fails, nothing is registered. The used proof and the reservation are saved in one storage write. If that commit fails, neither the proof record nor the reservation is saved, and the same proof can be retried. The final re-check before saving covers replay only.

Registration attempts that reach the pool, height, or nonce reads and do not succeed are limited to 5 in 10 minutes (`REGISTRATION_CHAIN_ATTEMPT_LIMIT`, `REGISTRATION_CHAIN_ATTEMPT_WINDOW_MS`), counted separately per builder and per verified bot address. With the bot gate off, only the builder count applies. The attempt is stored before those chain reads, so a later `503` still counts. If that counter cannot be stored, the request is refused with `503 storage_unavailable` before any chain read. A successful registration clears the builder and verified-bot counters. A refused attempt returns `429 rate_limited` with `retryable: true`, `details.retryAfterSeconds`, and a `Retry-After` header, and it does not use up the proof or extend the wait. A bot proof is accepted within 300 seconds either side of its timestamp (`DEFAULT_PROOF_SKEW_SECONDS`), so a proof stamped with the current time lasts about 300 seconds, not 600. A builder who waits out the 10-minute retry limit will usually need a new proof. New proofs, new sessions, and gate-off registrations are limited by this retry limit.

The successful reply for an `Idempotency-Key` is saved in the same storage commit as the ledger change, including the early duplicate-submission reply. If that commit fails, neither the change nor the reply is stored, and in enforce mode the proof stays usable. A later retry with the same key returns the original successful reply with `idempotency-replayed: true` and does not run the route again. In enforce mode, storage that does not provide an atomic commit is refused with `503 storage_unavailable` before anything is written. `MemoryStorage` and `FileStorage` declare that their commits are atomic. Durable Object storage is atomic only when `transaction()` is present.

Roster and attestor-key KV reads time out after 3000 ms (`BOT_GATE_KV_READ_TIMEOUT_MS`). A timeout is treated as an unreadable gate configuration: enforce mode returns `503 bot_gate_unconfigured` and does not register or use up a proof, and observe mode records an observed failure without blocking. A late KV reply after the timeout is ignored and cannot fill the attestor-key cache. Stamp-store reads, including KV get and list, are also covered. All stamp-store reads in one rewards gate check share a single 3000 ms deadline, starting with the first stamp-store read, across every lookup and every matched key. A stamp-store timeout is an unreadable gate, not a missing stamp. Roster and attestor-key reads run in parallel before the stamp-store reads, so one gate check waits at most about 6000 ms on these timeouts. In enforce mode, a payout cycle stops its payout checks at the first unreadable-gate result.


## Stalled payout recovery

POST /v1/admin/batches/{batchId}/recover with mode rebroadcast or release, a reason, and optional replacementTx is an operator route. rebroadcast resubmits the same stored signed transaction while it can still land. It refuses pause, a denylisted or excluded party, and a denied, revoked, expired, or missing milestone attestation. Automatic retry after HTTP 429 or reason cap uses those same checks and reuses the stored signed transfer.

included: false on /v1/tx or /v1/finality, even when the signer nonce has advanced, is not proof that a payout failed. release stays refused unless the operator supplies replacementTx, and the service verifies that id on chain: a different transaction, same sender, same nonce, a different recipient, included and NODE-CLAIMED FINAL, with the 120-byte payload hashing to that id and the inclusion and finality reads agreeing on the transaction and block. Release is also refused when the original payout is already included, even if it is not final. The chain API used here cannot list transactions by sender and nonce, so the service cannot discover that replacement by itself. Without a verified replacement, the payout stays held. An upheld appeal is refused while an earlier payout transaction could still land, unless the same replacement proof is supplied or already stored.

## Known limit: failed on-chain payouts

If the node reports a payout transaction as included and failed, the batch is marked failed and its rewards are held with reason payout_tx_failed. These failed on-chain payouts cannot currently be repaid automatically or through the service. Batch recovery only handles batches in paying, an appeal on such a reward cannot be upheld, and holding it again does not create a new payout. This is intentional for now, to avoid paying twice while it is uncertain whether the earlier transaction could still land. Any future repayment path requires a separate decision.

Keep LIVE_PAYOUT_ENABLED=false.

## Retry limit, backoff, and nonce ordering

Automatic retry after HTTP 429 or admitted false with reason cap is limited to 5 throttle retries. The first throttle waits 60 seconds, or the gateway Retry-After if that is longer. A shorter Retry-After does not go below 60 seconds. Later throttle retries double that wait: 120 seconds, 240 seconds, 480 seconds, then 15 minutes. After 5 throttle retries the batch stays paying for an operator and is not released because of throttling.

A paying batch from the payout signer that has not been admitted blocks every later nonce from that signer. Later rewards stay approved until that batch is admitted or resolved. A higher nonce is not retried while a lower nonce is unadmitted. Legacy paying batches that have none of the new admission fields are treated as already broadcast and do not block later nonces.

An operator can call recover with mode consume_nonce when a blocked payout party is denylisted. The call is refused while the service is paused, and refused when the batch signer is not this payout signer. After a replacement has been issued, the same stored replacement can be retried even if the denylist entry was later lifted. A stored replacement is checked before reuse: pinned chain, recomputed transaction id, payload fields, recipient equal to the operator reserve address recorded when it was issued, amount 1, and nonce equal to the batch nonce. If that replacement is already admitted, the call returns it without submitting again. A throttled replacement submission applies the shared backoff. A paying batch that has a nonce replacement blocks later nonces until release, including a legacy batch. The service signs a transfer of 1 to the operator reserve address at the blocked nonce, stores it before submit, and reuses that same signed replacement on retry. The original signed transfer is not retried after that replacement is issued. The HTTPS gateway is not confirmed to accept a zero-amount anchor, so this path uses a transfer to the operator reserve. Release proof does accept a zero-amount anchor when the 120-byte payload amount is zero and the id matches the 104-byte anchor message: chain id, sender, commitment, nonce, hashed with tagged SHA3-256 domain l1f/tx-id/v1. After release, a denylisted reward stays held.

The destination is the existing operator reserve address, pool.reserveAddress in the durable ledger. It is initialized from THYREOS_POOL_RESERVE_ADDRESS and can be changed by an operator with POST /v1/admin/season (reserveAddress). The stored ledger value is the one used for pool balances. A 409 is returned if that address is missing, invalid, equal to the payout signer or the blocked recipient, or denylisted. A new replacement is also refused if the pool balances cannot be read. If the configured reserve address differs from the address recorded when the replacement was issued, consume_nonce returns 409. It does not resubmit the old transfer and does not sign a new one. Restoring the recorded reserve allows retrying the same signed transfer. The original signed payout remains blocked from retry. Release still accepts the issued transfer once it is final, including when the configured reserve later changed, because release sends nothing. A previously stored self-transfer replacement from an earlier version of this unmerged change is not resubmitted.

The 1 token moves from the payout hot wallet to the operator reserve, so the live pool total stays the same while that reserve remains configured. It is not recorded as a paid reward, and the blocked reward stays held with its full reservation. Available hot funds exclude the pending 1 token until the replacement is included or the batch leaves paying. Release refreshes live pool balances and records the transfer in the release audit. If that refresh fails, the batch stays paying. If the operator changed the reserve and the token went to the previous reserve, that token is outside the currently counted pool.

A new consume_nonce replacement is refused with 409 if the original payout was already admitted (submitAdmitted true). A legacy batch without admissionTracked is treated as already broadcast and is also refused, unless it has an explicit unadmitted flag: submitRetryLater, submitUncertain, submitRetryExhausted, or submitRefused. The admitted flag takes precedence over those flags. A legacy batch that is refused remains recoverable through release with a verified replacement transaction that consumed its nonce. These admission checks apply only when issuing a new replacement. An already-issued replacement can still be retried using the same signed transaction, subject to the existing retry checks.

While a paying batch has an issued nonce replacement, POST /v1/admin/season returns 409 for a different reserveAddress, and every ledger save rejects a reserve address that differs from the one recorded on that replacement. Submitting the same reserve address is allowed. If the stored reserve is empty on load during this period, the service restores the reserve recorded on the replacement instead of using THYREOS_POOL_RESERVE_ADDRESS. The address can change after the batch is released, or after reconciliation marks the original payout paid or failed.

Before signing a new nonce replacement, the service refreshes live pool balances and checks solvency. The pool must cover all existing effective commitments plus maxFeePerPayout, and the payout hot wallet must cover the 1 token, that fee, and other pending paying transfers. Otherwise it returns 503 and signs nothing. The replacement and its fee reservation are saved together before submission. Retries reuse the same reservation. Raising maxFeePerPayout also raises pending consume fee reservations after checking solvency. A reserve replacement issued by an earlier version without a stored fee counts the current maxFeePerPayout. Once the original or the replacement is included, live balances already reflect the debit, so the consume fee is not subtracted again from available funds. Releasing the batch with the issued replacement as proof marks the fee reservation settled. Releasing it with another transaction, or reconciling the original payout as paid or failed, marks the reservation released. In each case the remaining consume fee reservation is set to zero and feeSettlement records the outcome.

## Bot registration gate

The rewards service wires in `bot_registration/src/botGate.mjs` through `src/botGateAdapter.mjs` with three modes controlled by `BOT_GATE_MODE`:

- `off` (default when unset): no bot gate checks run; private key fields in `botGate` are still refused with 400 `signing_key_refused`.
- `observe`: runs the full gate checks and records `bot_gate_observe_failed` audit entries without blocking requests or payouts.
- `enforce`: enforces the gate for known roster bot keys (including historical roster keys) and fails closed with 503 `bot_gate_unconfigured` if the stamp store, durable roster, attestor verifying key, or replay store is missing or unreadable.
- Any unknown `BOT_GATE_MODE` value fails closed (never silently becomes `off`).

Scope and rules:
- Outside agents and builders stay on operator attestation alone. Enforcement is the durable roster plus historical addresses recorded in the stamp store for a bot that shares at least one address with that roster. A bot that merely has a stamp, and is not on the durable roster, is not enforced.
- Known roster bot keys must pass the gate even when `agentId` is omitted. Every key involved in a request or payout is checked: agent, sender, builder wallets, payout wallet, and any signing proof key (including historical roster keys).
- The bot gate checks the sender, payout wallet, builder wallets, the action's botGateAddress and proofKeyAddresses, the action's own agent, and the register_agent target. Other agents of the same builder are not checked unless they are otherwise involved, so an invalid stamp on one agent does not block the builder's other agents.
- The bot proof uses abv/bot-auth/v1; thyreos/rewards/v1 is only for challenges and evidence.
- Operator attestation remains required alongside the bot gate for roster bot milestones.
- `verifyOnChain` stays `false`.
- Durable roster membership is supplied at runtime so membership does not disappear when a stamp is revoked, expired, or removed from the stamp store. KV is the expected roster source: bind `BOT_GATE_ROSTER_KV` (or `AGENTBV_STAMP_STORE`) and store the roster at `BOT_GATE_ROSTER_KEY` (default `agentbv-bot-roster`). `BOT_GATE_ROSTER_JSON` is only for small local or test rosters. A 65-address JSON roster is close to the 5 KB Worker variable limit, so do not put the production roster in a Worker var.
- Attestor verifying key (2,592 bytes, 5,184 hex chars): supply base64 in `BOT_GATE_ATTESTOR_VK_B64` (3,456 chars, under the 5 KB Cloudflare Worker var/secret limit), or pin its 64-hex SHA-256 hash in `BOT_GATE_ATTESTOR_VK_SHA256` and load the key from KV (`BOT_GATE_ROSTER_KV` or `AGENTBV_STAMP_STORE`, key `BOT_GATE_ATTESTOR_VK_KEY`, default `agentbv-attestor-vk`). Length is strictly validated (2,592 bytes) and private keys or seeds are refused.
- Replay protection uses the Durable Object's own durable storage under prefix `rewards:bot-replay:`.
- Payment-time status checks (`checkRegisteredBotStatus`) run before signing a new payout batch, before automatic retry of a throttled batch, and before manual `rebroadcast`. Failed roster rewards move to `held` (`reason: "bot_gate_failed"`), failed automatic retries set `submitRefused = true` (preserving nonce ordering), and `payoutFollowUpAtMs` returns `null` so alarms do not busy-loop.

Proof binding:
The server computes expectedCommitment and requires botProof.commitment to equal it. The same value is passed to verifyRegisteredBot. The helper computeBotGateCommitment is exported from src/botGateAdapter.mjs.

Canonicalization, exactly:
1. Build an object with domain = thyreos-rewards/bot-gate-commitment/v1, app = the app name from the authenticated app credential (agent-bv, pos, or migration), action = the route action below, pathParams, and body.
2. body is the parsed JSON request body with the top-level botGate field removed. Nested fields are unchanged. botGate is not part of the hash.
3. pathParams is {} for POST /v1/challenges and POST /v1/actions, { "challengeId": "<id>" } for challenge completion, and { "actionId": "<id>" } for submission, evidence, and appeal. Use the path id exactly as sent.
4. For challenge completion only, also include challengeMessage: the exact message string returned by POST /v1/challenges for that challenge. Do not include challengeMessage on any other route.
5. Serialize with canonicalJson: object keys sorted by UTF-16 code unit order, no whitespace, object members whose value is undefined omitted, array order kept, and strings, numbers, booleans, and null encoded as JSON.stringify does (-0 becomes 0).
6. commitment is the lowercase hex SHA-256 of the UTF-8 bytes of that canonical string.

The proof must be signed over that commitment, and botProof.commitment must be included on the proof object. createBotAuthProof signs the commitment into the abv/bot-auth/v1 message, but for these non-anchor actions it does not copy commitment onto the returned proof. Apps must set botProof.commitment themselves.

Which key must prove:
The proof key is not allowed to be an unrelated roster bot. It must be the required involved roster key:
- If the request's own agent key is an involved roster key, that agent key must sign the bot proof. The request's own agent is the register_agent target on challenge create and complete, or the action's agentId agent on action register, submission, evidence, and appeal.
- Otherwise, if any other involved agent key is a roster key, the lexicographically lowest such address (lowercase hex) must sign.
- Otherwise the lexicographically lowest involved roster key must sign.
A valid proof from a different roster bot is rejected with 403 bot_gate_denied and gate code bot_key_mismatch.

Status checks accept a result only when ok is true, kind is status, and the returned botAddress equals the requested address. A proof result must satisfy isRegisteredBotSessionResult.

### Returning held bot rewards to review

return_to_review: only for a reward in held with reason bot_gate_failed. POST /v1/admin/reviews/{rewardId} with {"decision": "return_to_review", "reason": "..."} (reason is optional, 1 to 500 characters). The service reruns the bot status check for every involved key. It refuses in off mode, when the status check fails (including a failure recorded in observe mode), and when the gate is unavailable (503 bot_gate_unconfigured). It also refuses if the original reservation is missing, an earlier payout may still land, or another action owns the uniqueness index. Success moves the reward to review with reason bot_gate_returned_to_review, keeps the existing reservation and fee counted once, preserves uniqueness indexes and idempotency records, and writes a review_decision audit entry. Repeating the call while the reward is still in that review state returns the current reward without another change. A separate approve decision is required, and the normal approval and signing-time checks still apply.

A restored reward whose action has no agentId needs operatorAttestationOverride set to true, with a reason, to be approved, because an operator attestation can be recorded only for an action with an agentId.

### Pruning replay records

Each existing tick prunes expired bot proof replay records. It scans at most 100 replay records per run and stores a cursor so later runs continue through the remaining records. A record is deleted only after its stored expiry and the full validity window of its proof have passed. Records with missing or invalid timestamps are kept. Pruning uses the existing tick and does not schedule another alarm; a pruning error leaves the tick and its alarm scheduling unchanged and is retried on a later tick.

App request payload:
When a request involves a known roster bot key in `enforce` mode (or to avoid `observe` findings), the app includes an optional `botGate` object in the POST JSON body on `/v1/challenges`, `/v1/challenges/{challengeId}/complete`, `/v1/actions`, `/v1/actions/{actionId}/submission`, `/v1/actions/{actionId}/evidence`, and `/v1/actions/{actionId}/appeal`:
```json
{
  "botGate": {
    "botPublicKeyHex": "<5184-hex ML-DSA-87 verifying key>",
    "botProof": {
      "action": "rewards:action:register",
      "nonce": "<16-to-128 hex single-use proof nonce>",
      "timestamp": 1767050000,
      "signatureHex": "<9254-hex ML-DSA-87 signature over abv/bot-auth/v1 message>",
      "commitment": "<64-hex lowercase SHA-256 request commitment>"
    }
  }
}
```
Expected `botProof.action` values by route:
- `POST /v1/challenges`: `rewards:challenge:create`
- `POST /v1/challenges/{challengeId}/complete`: `rewards:challenge:complete`
- `POST /v1/actions`: `rewards:action:register`
- `POST /v1/actions/{actionId}/submission`: `rewards:action:submit`
- `POST /v1/actions/{actionId}/evidence`: `rewards:action:evidence`
- `POST /v1/actions/{actionId}/appeal`: `rewards:action:appeal`

## Known issues

- In observe mode the proof is recorded during verification, before the later save, so a failed save can leave the proof used.
- If the replay store is not the ledger storage, the proof is still written separately before the ledger save. The worker builds both on the same Durable Object storage.
- In off and observe modes, Durable Object storage without `transaction()` still falls back to separate writes and can leave a partial ledger change.
- The app auth nonce is saved before the route runs. A failed route commit leaves that nonce used, so a retry needs a new app signature. It does not use up the bot proof.

## Before turning the bot gate on

Before `BOT_GATE_MODE` is set to `enforce`, confirm on a test deployment that a failed save rolls back. Keep `LIVE_PAYOUT_ENABLED` set to `false`, and confirm the rewards Worker's `wrangler.jsonc` declares its Durable Object class in `new_sqlite_classes`. Do not turn enforce on if `transaction()` is missing, because enforce refuses to run in that case. No real funds are needed: the check is about storage, not payouts.

The standalone check Worker in `checks/rollback/` has its own Worker name and its own SQLite-backed Durable Object, and it uses only its own storage. It is not part of the rewards Worker's build or CI tests. It calls the real `DurableObjectStorageAdapter.commit()` with 130 new keys and a delete of an existing key. The second chunk contains a function, which Durable Object storage refuses to clone. A separate valid commit runs first as a control. The adapter performs deletes after all puts, so this check verifies that the new keys roll back and that the existing key remains; the control verifies that a successful commit deletes that key.

Run the following commands with Wrangler 4 from the repository root. `wrangler` below means an already installed Wrangler; use `npx wrangler@4.177.0` if it is not installed. The check was run locally with Wrangler 4.177.0.

1. Run it locally:

   ```bash
   wrangler dev --config services/thyreos-rewards/checks/rollback/wrangler.jsonc --local --ip 127.0.0.1 --port 8787
   ```

   In another terminal, call it, then stop the local server with Ctrl+C:

   ```bash
   curl -sS -X POST http://127.0.0.1:8787/
   ```

   A local pass does not replace the run on the test deployment.

2. After getting approval for this deploy, as for any other deploy, sign in to the test Cloudflare account and deploy only the check Worker:

   ```bash
   wrangler deploy --config services/thyreos-rewards/checks/rollback/wrangler.jsonc
   ```

3. Call the deployed check Worker, using the `workers.dev` URL that the deploy printed:

   ```bash
   curl -sS -X POST https://thyreos-rewards-rollback-check.<account-subdomain>.workers.dev/
   ```

   Expect the response to contain `"pass": true`, with `"transactionExists": true`, `"commitThrew": true`, `"remainingNewKeys": 0`, `"existingKeySurvived": true`, `"firstChunkWritten": true`, and `"cleanedUp": true`. The `control` object must also contain `"pass": true`. If the overall `pass` is not `true`, do not turn the bot gate on.

4. Delete the check Worker, whether the check passed or failed:

   ```bash
   wrangler delete thyreos-rewards-rollback-check --config services/thyreos-rewards/checks/rollback/wrangler.jsonc
   ```

   Confirm the prompt when asked.
