# Thyreos shared browser client 1.0.0

This folder is a self-contained Thyreos testnet client with no application-specific logic. Other browser apps can copy or import this folder unchanged.

## Version

`THYREOS_SHARED_LAYER_VERSION` is `1.0.0`.

## Pinned testnet

- Network id: `19741`
- Chain id: `c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6`
- HTTP API: `https://testnet.thyreos.dev`
- Faucet: `POST https://faucet.thyreos.dev/api/drip`
- TCP node: `5.222.133.241:19741`

Signing helpers refuse any chain id other than the pinned testnet chain id.

## Public API

Import from `index.mjs`.

Constants: version, pinned ids, HTTP and faucet URLs, TCP host and port, and domain tags `l1f/addr/v1`, `l1f/tx-id/v1`, `l1f/p2p/v1`, `l1f/anchor/v1`.

Wallet helpers:

- `taggedSha3(domain, data)`
- `bytesToHex` / `hexToBytes`
- `deriveThyreosAddress(publicKey)`
- `createThrowawayWallet()` keeps ML-DSA-87 keys in memory only
- `buildAnchorMessage`, `signAnchor`, `signHandshake`
- `extractCommitmentFromTxPayload`

`signAnchor` self-verifies the ML-DSA-87 signature before returning.

Client:

```js
const client = createThyreosClient({ apiBase, relayBase, fetchImpl });
```

Methods: `getHeight`, `getBalance`, `getNonce`, `requestFaucetDrip`, `submitZeroAmountAnchor`, `getTransaction`, `getFinality`, `waitForInclusion`.

`getHeight` pins chain id and network id. `submitZeroAmountAnchor` checks height first, signs the 104-byte anchor in memory, fetches a fresh challenge, signs the handshake in memory, posts the already-signed payload, and checks that the returned tx id matches the local id.

## Reuse

Another browser app reusing this client should:

1. Copy `shared/thyreos-client/` as-is.
2. Keep application-specific encoding outside this folder.
3. Point `relayBase` at a loopback helper that speaks the same `/api/thyreos/challenge` and `/api/thyreos/anchor` routes, because browsers cannot open the TCP node directly.
4. Never persist throwaway secret keys.

Do not add application-specific fields or encoding to this folder. Keep those in the app that consumes the client.
