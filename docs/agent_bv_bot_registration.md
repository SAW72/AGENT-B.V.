# Agent BV bot registration

Test-only. This document describes how Agent BV registers bots with a Thyreos ML-DSA-87 stamp. Test tokens have no value. There is no mainnet path, no Base Sepolia transaction, and no deploy step in this change.

## Architecture

Thyreos testnet (network 19741, chain id `c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6`) holds the authoritative bot record. Each record is a stamp v1 body signed with ML-DSA-87 under context `abv/stamp/v1`, then anchored as a 32-byte `abv/stamp/v1` commitment.

Each stamp carries an `Erc8004Link` to that bot's Base Sepolia ERC-8004 agent id on registry `0x8004A818BFB912233c491871b3d84c89A494BD9e` (`sourceChainId` 84532). The Base entry is a linked test copy only. Relayers and the gate must never trust Base Sepolia ERC-8004 on its own.

The shared Thyreos client in `apps/thyreos-test-app/shared/thyreos-client/` stays neutral. Application modules live in `apps/thyreos-test-app/src/`.

## Fingerprint

`computeBotIdentityFingerprint` in `apps/thyreos-test-app/src/botIdentity.mjs` computes:

`taggedSha3("abv/bot-identity/v1", utf8(canonicalJson))`

`canonicalJson` uses sorted keys:

- `botAddress`: lowercase 64-hex Thyreos address, no `0x`
- `erc8004AgentId`: decimal string
- `erc8004Registry`: lowercase 40-hex, no `0x`
- `profileId`
- `sourceChainId`

This binds the bot profile id, the ML-DSA-87 Thyreos address, and the Base Sepolia ERC-8004 link. It does not invent an audit score and does not call xAI. Stamp v1 still requires `scoring_mode = 1` and `attestation_grade = 1`. Those bytes are codec constants for this identity stamp, not an audit result.

## Expiry, renewal, and revocation

- Stamp lifetime: 30 days (`STAMP_TTL_SECONDS = 2592000`).
- Renewal window: the last 7 days (`STAMP_RENEWAL_WINDOW_SECONDS = 604800`), or an explicit renew.
- Renewal writes `sequence = priorSequence + 1` and stores the previous sequence as `priorSequence`.
- The gate fails closed when `issuedAt <= now < expiresAt` is false (`expired`).
- Revocation is `denied = 1` on the stamp, or a fingerprint on the denylist. Both return `denied`.

## Key custody

- The attestor ML-DSA-87 signing key stays offline. The batch issuer receives signatures only through a `signStamp(messageBytes, contextLabel)` callback.
- Each bot keeps its own ML-DSA-87 key. The relayer, gate, and durable store accept verifying keys only.
- `assertVerifyOnly` refuses any field named `seed`, `signing_key`, `private_key`, `sk`, or `secret_key`.
- Tests use ephemeral in-memory keys. This repository does not create persistent keys or wallets.
- Live issuance needs, before any anchor: each bot's 2592-byte verifying key, each minted Base Sepolia agent id, the trusted attestor verifying key, an offline attestor signer, and a funded Thyreos testnet anchor wallet held in memory.

## Human testers and registered bots

Public routes `/`, `/api/thyreos/*`, and `/api/faucet/*` stay available to unauthenticated human testers who use throwaway wallets. Those routes do not grant registered-bot status.

Registered bots must pass `verifyRegisteredBot` or `POST /api/agentbv/gate/verify`. Worker responses carry `X-AgentBV-Actor-Policy` so callers can tell the two paths apart.

## Relayer backend gate interface

JavaScript module: `apps/thyreos-test-app/src/botGate.mjs`

```js
verifyRegisteredBot({
  botPublicKeyHex,
  botProof,
  now,
  store,
  trustedAttestorVkHex,
  denylist,
  verifyOnChain,
  fetchImpl,
  proofSkewSeconds,
})
```

HTTP:

`POST /api/agentbv/gate/verify`

Request JSON:

```json
{
  "botPublicKeyHex": "<2592-byte ML-DSA-87 verifying key hex>",
  "botProof": {
    "action": "gate",
    "nonce": "<8 to 64 byte hex>",
    "timestamp": 1700000000,
    "signatureHex": "<4627-byte ML-DSA-87 signature hex>"
  },
  "verifyOnChain": false
}
```

The bot signs `buildBotAuthMessage(...)` with context `abv/bot-auth/v1`. The Worker reads `env.TRUSTED_ATTESTOR_VK_HEX` and the store from `env.AGENTBV_STAMP_STORE` or `env.AGENTBV_STAMP_STORE_JSON`. Optional `env.AGENTBV_DENYLIST_JSON` is a JSON array of fingerprints. If the attestor verifying key or store is missing, the Worker returns 503.

Success (`200`):

```json
{
  "ok": true,
  "actorType": "registered_bot",
  "botId": "synth-bot-1",
  "botAddress": "<64 hex>",
  "fingerprintHash": "<64 hex>",
  "txHash": "<64 hex>",
  "commitmentHex": "<64 hex>",
  "erc8004": {
    "agentId": 1,
    "registry": "8004a818bfb912233c491871b3d84c89a494bd9e",
    "sourceChainId": 84532,
    "trustedAlone": false
  },
  "issuedAt": 1700000000,
  "expiresAt": 1702592000,
  "sequence": 1
}
```

Failure returns `{ "ok": false, "code": "...", "reason": "..." }` with HTTP 403, or 400 for a malformed body or a secret-key field.

Error codes include: `stamp_not_found`, `expired`, `denied`, `sequence_regressed`, `bot_key_mismatch`, `proof_expired`, `bad_bot_signature`, `algorithm_refused`, `attestor_mismatch`, `tampered_body`, `tx_not_anchored`, `commitment_mismatch`, `mainnet_refused`, `signing_key_refused`, `gate_unconfigured`.

When `verifyOnChain` is true, the gate reads only `https://testnet.thyreos.dev/v1/tx/<txHash>` and checks `included === true` plus the 32-byte commitment.

Python independent source: `cross_chain/stamp_store.py` `DurableStampStore(path).load_stamp(fingerprint)` reads the same JSON file written by `stampStore.mjs` and can be passed as `source=` to `cross_chain.stamp_v1.verify_stamp`.

## Batch issuer CLI

```bash
cd apps/thyreos-test-app
node scripts/issue-bot-stamps.mjs \
  --registrations /path/to/synthetic-registrations.json \
  --base-agent-ids /path/to/agent-ids.json \
  --bot-verifying-keys /path/to/bot-vks.json \
  --attestor-vk-hex <vk hex> \
  --store /tmp/agentbv-stamp-store.json \
  --dry-run
```

Default is dry-run. `--anchor` submits zero-amount Thyreos testnet anchors through the shared client session path. `--broadcast` is refused.

The issuer is idempotent:

- An unexpired, non-denied stamp whose Thyreos tx is included with a matching commitment is skipped as `skipped_already_anchored`.
- A stored tx that is not yet included is reported as `pending_on_chain` and is not submitted again.
- Each successful anchor is written to the durable store immediately, so a partial batch can resume without duplicate anchors.
- Missing minted agent ids are refused. `dryRun.call.provisionalAgentId` is refused unless `--allow-provisional-for-test` is set.
- Chain ids 1 and 8453 are refused. Registration `chainId` must be 84532 and `to` must be the Base Sepolia ERC-8004 registry.

Do not copy real bot roster files into this repository. Tests and fixtures use synthetic bots only.
