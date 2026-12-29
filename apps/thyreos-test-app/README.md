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

- `shared/thyreos-client/`: reusable Thyreos browser client and Worker relay, version 1.1.0. No application-specific logic.
- `src/agentBvStamp.mjs`: Agent BV stamp v1 codec. Byte layout matches `cross_chain/stamp_v1.py`. Reuses `claim-relayer/networkSeam.mjs`.
- `worker.mjs`: Cloudflare Worker entrypoint. `/api/*` uses the shared relay. Other requests serve Static Assets from `public/`.
- `src/browserApp.mjs`: four-step UI bundled for the browser.

The browser signs in memory. The Worker relay receives already-signed handshake and anchor payloads, then speaks the TCP line protocol through `cloudflare:sockets` to `5.222.133.241:19741`.

## Hosting and deploy requirements

This app is a Cloudflare Worker with Static Assets:

- Build command: `npm run build`
- Output directory: `public`
- Worker entry: `worker.mjs`
- Binding: `ASSETS` for Static Assets
- Binding: `RELAY_RATE_LIMITER` (Workers Rate Limiting, 30 requests per 60 seconds)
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

## Tests

```bash
npm test
```
