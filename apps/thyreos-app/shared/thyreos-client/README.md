# Thyreos shared browser client 1.4.1

This folder is a self-contained Thyreos testnet client with no application-specific logic. Other Thyreos testnet browser apps can copy or import this folder unchanged.

## Version

`THYREOS_SHARED_LAYER_VERSION` is `1.4.1`.

## Pinned testnet

- Network id: networkId from network.mjs
- Chain id: chainId from network.mjs
- HTTP API: httpBase from network.mjs
- Faucet: POST to faucetUrl from network.mjs
- TCP node: the TCP host and port in network.mjs

Signing helpers refuse any chain id other than the pinned testnet chain id.

## Public API

Import from `index.mjs`.

Constants: version, pinned ids, HTTP and faucet URLs, TCP host and port, session path, rate-limit defaults, session caps, and domain tags `l1f/addr/v1`, `l1f/tx-id/v1`, `l1f/p2p/v1`, `l1f/anchor/v1`, `l1f/tx/v1`, `l1f/block-sig/v1`.

Wallet helpers:

- `taggedSha3(domain, data)`
- `bytesToHex` / `hexToBytes`
- `deriveThyreosAddress(publicKey)`
- `createThrowawayWallet()` keeps ML-DSA-87 keys in memory only
- `buildAnchorMessage`, `signAnchor`, `signHandshake`
- `buildTransferMessage`, `signTransfer`
- `verifyBlockLine(blockLine, chainIdHex)`
- `extractCommitmentFromTxPayload`
- `wipeWallet(wallet)` zeros the in-memory secret key

`signAnchor` self-verifies the ML-DSA-87 signature before returning.
`signTransfer` refuses amount zero, refuses any chain id other than the pinned testnet chain id, signs the 120-byte transfer under `l1f/tx/v1`, and self-verifies before returning.

Client:

```js
const client = createThyreosClient({ apiBase, relayBase, fetchImpl });
```

Methods: `getHeight`, `getBalance`, `getNonce`, `requestFaucetDrip`, `submitZeroAmountAnchor`, `submitTransfer`, `getBlock`, `getTransaction`, `getFinality`, `waitForInclusion`.

`getHeight` pins chain id and network id. `submitZeroAmountAnchor` checks height first, signs the 104-byte anchor in memory, opens `/api/thyreos/session`, signs the handshake in memory after the challenge arrives, sends the already-signed payload on that same session, and checks that the returned tx id matches the local id.

`submitTransfer` checks height first, reads the nonce if not given, signs the 120-byte transfer in memory, opens `/api/thyreos/session`, signs the handshake in memory after the challenge arrives, sends the signed transfer (recipient, amount, nonce, signatures, public key) on that same session, and checks that the returned tx id matches the local id (`taggedSha3` of `l1f/tx-id/v1` over the transfer message).

Relay (`relay.mjs`):

- `SECURITY_HEADERS` and `withSecurityHeaders(response, { isApi })`
- `createThyreosRelayHandler({ connectTcp, fetchImpl, fallbackRateLimit })` returns `handleApiRequest(request, env)` for Cloudflare Workers
- `runThyreosAnchorSession` keeps one TCP connection open for CHALLENGE, AUTH, and SUBMIT of a zero-amount anchor
- `runThyreosNodeSession` and `attachThyreosSessionWebSocket` keep one TCP connection open for CHALLENGE, AUTH, and SUBMIT of either an anchor or a transfer
- `isAllowedSessionOrigin(request)` requires an `Origin` header equal to the request URL origin
- `createSessionConcurrencyGate()` tracks concurrent session upgrades against `MAX_CONCURRENT_SESSIONS` (default 64)
- `ThyreosSessionGate` Durable Object tracks active session leases across Worker isolates through `env.SESSION_GATE.idFromName("global")`
- `acquireGlobalSessionSlot(env, sessionId, maxSessions)` and `releaseGlobalSessionSlot(env, sessionId)` use that Durable Object when bound, and an in-memory fallback only when `SESSION_GATE` is absent
- Fixed upstreams only: TCP the TCP host and port in network.mjs, HTTP httpBase from network.mjs, faucet faucetUrl from network.mjs
- Upstream fetches use `redirect: "manual"` and reject `opaqueredirect` or HTTP 3xx responses, plus bodies larger than 256 KiB, with HTTP 502
- Rejects JSON bodies that include `host`, `url`, `target`, or `node`
- Client IP is `CF-Connecting-IP` when present, otherwise `local`. `X-Forwarded-For` is ignored
- Client IPs are hashed with HMAC-SHA-256 keyed by the Worker secret `IP_HASH_SALT` before they are leased, stored, or used as rate-limit keys. Set the secret with `wrangler secret put IP_HASH_SALT`. The special `local` key stays literal. A missing secret on a non-local request makes session and faucet routes return 503. Local and `.test` hosts use a fixed fake development salt when the secret is absent
- Per-IP rate limiting through `env.FAUCET_RATE_LIMITER` for faucet, `env.SESSION_RATE_LIMITER` for session upgrades, and `env.RELAY_RATE_LIMITER` for other API routes when those bindings exist, with an in-isolate sliding-window fallback only when the matching binding is absent
- Fallback defaults are 1200 requests per 60 seconds, overridden by `RELAY_RATE_LIMIT` and `RELAY_RATE_PERIOD_MS`
- Faucet and session routes use lower defaults: `RELAY_FAUCET_RATE_LIMIT` 30 and `RELAY_SESSION_RATE_LIMIT` 60
- Session WebSocket messages are capped at 64 KiB, queued messages at 4, and unexpected non-submit types close the socket
- Node `REJECT` lines are mapped to a friendly `error` while the raw line stays in `code`
- `POST /api/thyreos/transfer` is refused. Browsers must submit transfers on `/api/thyreos/session`
- `GET /api/thyreos/block/<height>` sends `BLOCKAT <height>` and returns the BLOCK line
- The split-connection `GET /api/thyreos/challenge` and `POST /api/thyreos/anchor` routes are disabled. Browsers use `/api/thyreos/session`

## Changes from 1.4.0 to 1.4.1

- Version constant, README, and relay user agent string are `1.4.1`.
- Upstream fetches use `redirect: "manual"` because Cloudflare Workers reject `redirect: "error"`. Redirect responses, including `opaqueredirect` and HTTP 3xx, return HTTP 502.
- Added `ThyreosSessionGate` so concurrent session leases are capped globally across isolates.
- Added `acquireGlobalSessionSlot` and `releaseGlobalSessionSlot`.
- Faucet, session, and general API routes use dedicated Cloudflare rate-limit bindings when present.

## Changes from 1.3.0 to 1.4.0

- Version constant, README, and relay user agent string are `1.4.0`.
- Added `Strict-Transport-Security` to the shared security headers.
- Rate-limit client IP uses only `CF-Connecting-IP`, otherwise `local`.
- Upstream HTTP and faucet fetches refuse redirects and cap response bodies at 256 KiB.
- Session upgrades require a matching `Origin` header.
- Session WebSocket messages are size-capped, queue-capped, and unexpected types close the socket.
- Concurrent session upgrades are capped, default 64, configurable with `MAX_CONCURRENT_SESSIONS`.
- Faucet and session routes have lower configurable per-IP limits.
- The in-isolate fallback rate limiter prunes expired keys.
- `wipeWallet` remains exported from `wallet.mjs` and `index.mjs`.

## Changes from 1.2.0 to 1.3.0

- Version constant, README, and relay user agent string are `1.3.0`.
- Added `TRANSFER_CONTEXT` (`l1f/tx/v1`), `BLOCK_CONTEXT` (`l1f/block-sig/v1`), and `TRANSFER_MESSAGE_LEN` (`120`).
- Added `buildTransferMessage` and `signTransfer` for the canonical 120-byte transfer.
- Added `verifyBlockLine` for ML-DSA-87 verification of a BLOCK line under `l1f/block-sig/v1`.
- Added client `submitTransfer` and `getBlock`.
- Extended the WebSocket session so a transfer keeps CHALLENGE, AUTH, and SUBMIT on one TCP connection.
- Refused the split-connection `POST /api/thyreos/transfer` path.
- Added relay `GET /api/thyreos/block/<height>`, with rate-limit bucket `block`.
- Existing 1.2.0 anchor session behavior is unchanged.

## Reuse

Another Thyreos testnet browser app reusing this client should:

1. Copy `shared/thyreos-client/` as-is.
2. Keep application-specific encoding outside this folder.
3. Point `relayBase` at a same-origin Worker relay that speaks `/api/thyreos/session`, because browsers cannot open the TCP node directly.
4. Never persist throwaway secret keys.

Do not add application-specific fields or encoding to this folder. Keep those in the app that consumes the client.

## Sending an anchor once across tabs

Create a guard with createAnchorGuard from index.mjs:
createAnchorGuard({ namespace, client, storage, locks, confirm, nouns }).
storage defaults to localStorage and locks defaults to navigator.locks.
Use the same namespace for tabs that should share state. Each item is keyed by
the sender wallet and a stable stamp or item identifier.

- begin({ wallet, stamp, commitment, label }) takes the lock, reads saved state,
  checks the chain and asks before a repeat. It saves a sending record before returning.
- lease.beforeSubmit({ tx, nonce, commitment }) saves the transaction hash before sending.
  Pass it as beforeSubmit to client.submitZeroAmountAnchor.
- lease.sent(tx) records the accepted transaction and releases the lock.
- lease.failed(err) keeps an uncertain send, or restores the previous state only when
  the error proves nothing was sent.
- run(options, send) wraps that sequence.
- settle(wallet, stamp, tx) removes a confirmed transaction from the pending display list.
- restorePending() checks saved pending transactions without needing a wallet.

checkAnchorOnChain and checkAnchorPresence are also exported for callers that need
only a chain check. A missing transaction does not prove that an earlier send failed.
