# Agent BV Thyreos testnet web app

Test-only. This app anchors a 32-byte Agent BV stamp commitment on the live Thyreos testnet. Test tokens have no value. There is no mainnet submit path.

## Launch locally

```bash
cd apps/thyreos-test-app
npm install
npm start
```

Then open `http://127.0.0.1:4179`.

`npm start` runs `prestart`, which builds `public/app.bundle.js`. The helper binds only to loopback.

## Architecture

- `shared/thyreos-client/`: reusable Thyreos browser client, version 1.0.0. No Agent BV stamp logic.
- `src/agentBvStamp.mjs`: Agent BV stamp v1 codec. Byte layout matches `cross_chain/stamp_v1.py`. Reuses `claim-relayer/networkSeam.mjs`.
- `server.mjs`: loopback helper. Proxies fixed targets only: `https://testnet.thyreos.dev`, `https://faucet.thyreos.dev`, and TCP `5.222.133.241:19741`.
- `src/browserApp.mjs`: four-step UI bundled for the browser.

The browser signs in memory. The helper receives already-signed handshake and anchor payloads, then speaks the TCP line protocol.

## Shared layer

Other Thyreos testnet browser apps can reuse `shared/thyreos-client/` unchanged. Keep application-specific encoding outside that folder. See `shared/thyreos-client/README.md`.

## Security and testnet notes

- Throwaway ML-DSA-87 keys live only in browser memory.
- Secret keys and seeds are never logged, stored, or transmitted.
- Source chains 1 and 8453 are refused.
- The helper refuses to bind to any host other than `127.0.0.1` or `::1`.
- Client requests cannot choose an upstream host or URL.
- On chain, Thyreos stores a 32-byte `abv/stamp/v1` commitment as a zero-amount anchor. The stamp preimage stays off chain.

## Tests

```bash
npm test
```
