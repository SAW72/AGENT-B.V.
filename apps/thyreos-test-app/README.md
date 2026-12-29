# Agent BV Thyreos testnet web app

Test-only. This app anchors a 32-byte Agent BV stamp commitment on the live Thyreos testnet. Test tokens have no value. There is no mainnet submit path.

## Launch locally

```bash
cd apps/thyreos-test-app
npm install
npm start
```

Then open `http://127.0.0.1:4179`.

`npm start` runs `prestart`, which builds `public/app.bundle.js`, then starts Wrangler with `wrangler dev --ip 127.0.0.1 --port 4179`.

## Architecture

- `shared/thyreos-client/`: reusable Thyreos browser client and Worker relay, version 1.2.0. No application-specific logic.
- `src/agentBvStamp.mjs`: Agent BV stamp v1 codec. Byte layout matches the vendored `vendor/stamp_v1.py`. Reuses the vendored `vendor/networkSeam.mjs`.
- `src/botIdentity.mjs`, `src/stampStore.mjs`, `src/botBatchIssuer.mjs`, and `src/botGate.mjs`: registered-bot identity, durable stamp store, idempotent batch issuer, and verify-only gate. See `docs/agent_bv_bot_registration.md`.
- `vendor/`: byte-identical copies of `claim-relayer/networkSeam.mjs` and `cross_chain/stamp_v1.py` so a scoped checkout of this folder can test and build.
- `worker.mjs`: Cloudflare Worker entrypoint. `/api/*` uses the shared relay. `/api/thyreos/session` upgrades to a Durable Object WebSocket that holds one node TCP connection. Other requests serve Static Assets from `public/`.
- `src/browserApp.mjs`: four-step UI bundled for the browser.

The browser signs in memory. The Worker relay receives already-signed handshake and anchor payloads, then speaks the TCP line protocol through `cloudflare:sockets` to `5.222.133.241:19741`. The session keeps that TCP connection open for CHALLENGE, AUTH, and SUBMIT. Secret keys never leave the browser.

## Hosting and deploy requirements

This app is a Cloudflare Worker with Static Assets:

- Build command: `npm run build`
- Output directory: `public`
- Worker entry: `worker.mjs`
- Binding: `ASSETS` for Static Assets
- Binding: `RELAY_RATE_LIMITER` (Workers Rate Limiting, 1200 requests per 60 seconds)
- Binding: `THYREOS_NODE_SESSION` Durable Object for anchor sessions
- Vars: `RELAY_RATE_LIMIT=1200`, `RELAY_RATE_PERIOD_MS=60000`, `SESSION_IDLE_TIMEOUT_MS=30000`
- TCP: `cloudflare:sockets` to `5.222.133.241:19741`
- Planned custom domain: `agentbv.thyreos.dev`

Configure the custom domain through the Cloudflare dashboard or routes when Spencer approves deployment. Do not auto-deploy from this repository.

## Shared layer

Other Thyreos testnet browser apps can reuse `shared/thyreos-client/` unchanged. Keep application-specific encoding outside that folder. See `shared/thyreos-client/README.md`.

## Security and testnet notes

- Throwaway ML-DSA-87 keys live only in browser memory.
- Secret keys and seeds are never logged, stored, or transmitted.
- Source chains 1 and 8453 are refused.
- Client requests cannot choose an upstream host or URL.
- API responses send `Cache-Control: no-store` and the shared security headers, including Content-Security-Policy.
- On chain, Thyreos stores a 32-byte `abv/stamp/v1` commitment as a zero-amount anchor. The stamp preimage stays off chain.

## ERC-8004 link

The stamp step has two optional fields for a Base Sepolia ERC-8004 agent:

- **ERC-8004 agent id (optional)**: a non-negative integer that fits in 64 bits. Decimal is accepted. A `0x` hex value is also accepted.
- **ERC-8004 registry address (optional, 20-byte 0x address)**: exactly 20 bytes of hex, with an optional `0x` prefix. The zero address is refused.

Leave both fields empty to keep the current stamp with no link. Fill both fields to include the link in the encoded stamp body and in the 32-byte commitment. Filling only one field is an error.

The receipt and a verified lookup show the stored link. Session lookup by Bot ID and fingerprint reuses the stored link. A pasted stamp preimage JSON can include an `erc8004` object with `agentId` and `registry`.

This page never contacts Base Sepolia and never sends a Base Sepolia transaction. The Thyreos chain stores only the resulting commitment.

## Tests

```bash
npm test
```
