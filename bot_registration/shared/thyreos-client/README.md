# Thyreos shared browser client 1.3.0

This folder is a self-contained Thyreos testnet client with no application-specific logic. Other Thyreos testnet browser apps can copy or import this folder unchanged.

## Version

`THYREOS_SHARED_LAYER_VERSION` is `1.3.0`.

## Pinned testnet

- Network id: `19741`
- Chain id: `c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6`
- HTTP API: `https://testnet.thyreos.dev`
- Faucet: `POST https://faucet.thyreos.dev/api/drip`
- TCP node: `5.222.133.241:19741`

Signing helpers refuse any chain id other than the pinned testnet chain id.

## Public API

Import from `index.mjs`.

Constants: version, pinned ids, HTTP and faucet URLs, TCP host and port, session path, rate-limit defaults, and domain tags `l1f/addr/v1`, `l1f/tx-id/v1`, `l1f/p2p/v1`, `l1f/anchor/v1`, `l1f/tx/v1`, `l1f/block-sig/v1`.

Wallet helpers:

- `taggedSha3(domain, data)`
- `bytesToHex` / `hexToBytes`
- `deriveThyreosAddress(publicKey)`
- `createThrowawayWallet()` keeps ML-DSA-87 keys in memory only
- `buildAnchorMessage`, `signAnchor`, `signHandshake`
- `buildTransferMessage`, `signTransfer`
- `verifyBlockLine(blockLine, chainIdHex)`
- `extractCommitmentFromTxPayload`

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
- Fixed upstreams only: TCP `5.222.133.241:19741`, HTTP `https://testnet.thyreos.dev`, faucet `https://faucet.thyreos.dev/api/drip`
- Rejects JSON bodies that include `host`, `url`, `target`, or `node`
- Per-IP rate limiting through `env.RELAY_RATE_LIMITER` when bound, with an in-isolate sliding-window fallback
- Fallback defaults are 1200 requests per 60 seconds, overridden by `RELAY_RATE_LIMIT` and `RELAY_RATE_PERIOD_MS`
- Node `REJECT` lines are mapped to a friendly `error` while the raw line stays in `code`
- `POST /api/thyreos/transfer` is refused. Browsers must submit transfers on `/api/thyreos/session`
- `GET /api/thyreos/block/<height>` sends `BLOCKAT <height>` and returns the BLOCK line
- The split-connection `POST /api/thyreos/anchor` route remains for the same reason it remains in 1.2.0. Browser anchors and transfers use the session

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
