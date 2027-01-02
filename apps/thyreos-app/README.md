# Agent BV Thyreos testnet web app

Test-only. This app anchors a 32-byte Agent BV stamp commitment on the live Thyreos testnet. Test tokens have no value. There is no mainnet submit path.

## Launch locally

```bash
cd apps/thyreos-app
npm install
npm start
```

Then open `http://127.0.0.1:4179`.

`npm start` runs `prestart`, which builds `public/app.bundle.js`, then starts Wrangler with `wrangler dev --ip 127.0.0.1 --port 4179`.

## Architecture

- `shared/thyreos-client/`: reusable Thyreos browser client and Worker relay, version 1.4.1. No application-specific logic.
- `src/agentBvStamp.mjs`: Agent BV stamp v1 codec. Byte layout matches the vendored `vendor/stamp_v1.py`. Reuses the vendored `vendor/networkSeam.mjs`.
- `vendor/`: byte-identical copies of `claim-relayer/networkSeam.mjs` and `cross_chain/stamp_v1.py` so a scoped checkout of this folder can test and build.
- shared/thyreos-client/network.mjs: the single network configuration. Only the Thyreos testnet is configured. The Worker reads THYREOS_NETWORK and the page reads data-thyreos-network; any unknown value refuses to start.
- `worker.mjs`: Cloudflare Worker entrypoint. `/api/*` uses the shared relay. `/api/thyreos/session` upgrades to a Durable Object WebSocket that holds one node TCP connection. Other requests serve Static Assets from `public/`.
- `src/browserApp.mjs`: four-step UI bundled for the browser.

The browser signs in memory. The Worker relay receives already-signed handshake and anchor payloads, then speaks the TCP line protocol through `cloudflare:sockets` to the TCP host and port in shared/thyreos-client/network.mjs. The session keeps that TCP connection open for CHALLENGE, AUTH, and SUBMIT. Secret keys never leave the browser.

## Hosting and deploy requirements

This app is a Cloudflare Worker with Static Assets:

- Build command: `npm run build`
- Output directory: `public`
- Worker entry: `worker.mjs`
- Binding: `ASSETS` for Static Assets
- Binding: `RELAY_RATE_LIMITER` (Workers Rate Limiting, 1200 requests per 60 seconds)
- Binding: `FAUCET_RATE_LIMITER` (Workers Rate Limiting, 30 requests per 60 seconds)
- Binding: `SESSION_RATE_LIMITER` (Workers Rate Limiting, 60 requests per 60 seconds)
- Binding: `THYREOS_NODE_SESSION` Durable Object for anchor sessions
- Binding: `SESSION_GATE` Durable Object for the global concurrent session cap
- Vars: `RELAY_RATE_LIMIT=1200`, `RELAY_RATE_PERIOD_MS=60000`, `RELAY_FAUCET_RATE_LIMIT=30`, `RELAY_SESSION_RATE_LIMIT=60`, `SESSION_IDLE_TIMEOUT_MS=30000`, `MAX_CONCURRENT_SESSIONS=64`, `REWARDS_ENABLED=false`, `REWARDS_API_BASE=`, `REWARDS_ALLOW_LOCALHOST_HTTP=false`
- Secret: `REWARDS_APP_SECRET` is a Worker secret only. It is never placed in `wrangler.jsonc`, the browser bundle, or logs.
- Secret: `IP_HASH_SALT` is a Worker secret only. Set it with `wrangler secret put IP_HASH_SALT`. It is never placed in `wrangler.jsonc`, the browser bundle, or logs. The relay hashes client IPs with HMAC-SHA-256 keyed by this salt before session leases, Durable Object storage, and rate-limit keys. The special `local` key stays literal. If the secret is missing on a non-local request, session and faucet routes return 503. Local and `.test` hosts use a fixed fake development salt when the secret is absent.
- TCP: `cloudflare:sockets` to the TCP host and port in shared/thyreos-client/network.mjs
- Planned custom domain: `agentbv.thyreos.dev`

Configure the custom domain through the Cloudflare dashboard or routes when Spencer approves deployment. Do not auto-deploy from this repository.

## Shared layer

Other Thyreos testnet browser apps can reuse `shared/thyreos-client/` unchanged. Keep application-specific encoding outside that folder. See `shared/thyreos-client/README.md`.

## Security and testnet notes

- Throwaway ML-DSA-87 keys live only in browser memory by default.
- Secret keys and seeds are never logged or transmitted. An optional encrypted rewards wallet may be saved locally and unlocked with a password.
- Rewards stay off unless `REWARDS_ENABLED` is `"true"`. The rewards panel stays hidden while rewards are disabled.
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

## Rewards recovery tests

`npm test` needs only this repo. `npm run test:service` runs the reservation recovery tests against the real rewards service code, so it needs a checkout of SAW72/AGENT-B.V. From apps/thyreos-app, npm run test:service finds ../../services/thyreos-rewards automatically. To use another checkout, point it at that service folder:

```
THYREOS_REWARDS_SERVICE_DIR=/path/to/AGENT-B.V./services/thyreos-rewards npm run test:service
```

It fails, and does not skip, when that folder is missing. The chain is simulated.
