# Agent BV bot registration

Test-only. This document describes how Agent BV registers bots with a Thyreos ML-DSA-87 stamp. Test tokens have no value. There is no mainnet path, no Base Sepolia transaction, and no deploy step in this change.

All registration code lives in `bot_registration/`. That folder has zero dependency on `apps/thyreos-test-app/`.

## Architecture

Thyreos testnet (network 19741, chain id `c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6`) holds the authoritative bot record. Each record is a stamp v1 body signed with ML-DSA-87 under context `abv/stamp/v1`, then anchored as a 32-byte `abv/stamp/v1` commitment.

Each stamp carries an `Erc8004Link` to that bot's Base Sepolia ERC-8004 agent id on registry `0x8004A818BFB912233c491871b3d84c89A494BD9e` (`sourceChainId` 84532). The Base entry is a linked test copy only. Relayers and the gate must never trust Base Sepolia ERC-8004 on its own.

The shared Thyreos client in `bot_registration/shared/thyreos-client/` is the unmodified 1.3.0 copy. Manifest `d611d1ae3f0d591508dfe8d4471aa977d6f5fc7a4f80af7da0f8c9b8278abdae`. Application modules live in `bot_registration/src/`. Stamp bytes are encoded by `bot_registration/src/stampCodec.mjs`.

## Honest identification model

A relay cannot tell a bot from a human on an unauthenticated route. Identification uses three separate controls:

1. Registered bots use the dedicated cryptographic route `/api/agentbv/bot/session`. The first WebSocket frame is `bot_auth`. `verifyRegisteredBot` runs before any Thyreos node TCP connection.
2. Human testers use `/api/thyreos/session`. When `REQUIRE_HUMAN_CHECK` is `true`, that route requires Cloudflare Turnstile. The Worker inspects the `publicKey` in the client submit frame on that WebSocket session. If that key is a known bot key, the submit is refused and is not forwarded to the node.
3. Split-connection submit endpoints `GET /api/thyreos/challenge`, `POST /api/thyreos/anchor`, and `POST /api/thyreos/transfer` are disabled while `ENFORCE_BOT_GATE` is `true`.

Human testers never obtain registered-bot status.

## Human route bot-key refusal

`/api/thyreos/session` still uses unmodified shared 1.3.0 `attachThyreosSessionWebSocket`. The Worker wraps the server-side WebSocket, holds the client submit frame until the bot-key lookup finishes, and forwards the frame only when the authenticated key is not a known bot key.

The lookup uses the `publicKey` that actually authenticated on that session: the key in the submit frame used for AUTH and SUBMIT. Other claimed identities are ignored.

The Worker wrapper decodes the client frame as UTF-8 JSON, including string, `ArrayBuffer`, typed-array, and `Blob` messages. Invalid UTF-8 is refused. JSON.parse keeps the last value when a key is repeated, including escaped names such as `public\u004bey`. The wrapper then forwards a canonical JSON serialization of that parsed object, with `publicKey` normalized to lowercase hex and no `0x` prefix. Shared 1.3.0 AUTH and SUBMIT therefore use the same key that was checked. Messages on one session are processed serially so a later frame cannot overtake an earlier lookup.

A key is known when its Thyreos address appears in any stored record for that bot, including denied, expired, revoked, and historical records. History entries keep `botAddress` so a replaced key stays known.

The check applies when `ENFORCE_BOT_GATE` is true (the default) and whenever a stamp store is configured. If the store is missing, the lookup errors, or a record is unreadable, the Worker fails closed: it refuses the submit with `stamp_store_unconfigured` or `bot_key_lookup_failed` and does not forward AUTH or SUBMIT. A submit frame whose `publicKey` cannot be determined is refused with `bad_request`. A known bot key is refused with `known_bot_key`.

Humans whose keys are not known bot keys still use this route. Turnstile behavior is unchanged.

## What remains bypassable

These paths still exist:

- Direct TCP to `5.222.133.241:19741`, until a node firewall or a Phase 2 native chain check.
- Turnstile solver bypasses on the human route. Those callers still never obtain registered-bot status or agent rewards.
- Disabling `ENFORCE_BOT_GATE` or `REQUIRE_HUMAN_CHECK`.

## Durable stamp store for a deployed Worker

A deployed Worker reaches the durable stamp store in one of two ways:

- Cloudflare KV binding `AGENTBV_STAMP_STORE`, synced from the batch issuer's atomic JSON store. The Worker is verify-only and stores no secrets.
- `AGENTBV_STAMP_STORE_JSON` static snapshot for small rosters such as 65 bots. That snapshot is the full `{ version, records }` JSON object, not the KV key layout. Snapshot lookup scans stored records, including history.

### KV layout

`node bot_registration/scripts/sync-stamp-store-kv.mjs --store <file> --out <bulk.json>` reads the durable file store and writes a `wrangler kv bulk put` JSON array. The command does not deploy, does not run wrangler, and does not contact Cloudflare. A missing source store file is refused and is not exported as an empty roster. An operator may later upload that file. The same layout is written by `createKvStampStore.putRecord`.

Keys:

- `layout:agentbv-stamp-kv`: versioned marker. New writes use `version` (`2`) and `layout` (`agentbv-stamp-kv/v2`). Fields are `generation`, `recordCount`, `addressCount`, `denylistCount`, `fingerprints`, `botIds`, `addresses`, and `denylist`. The marker is written last.
- `denylist:agentbv-stamp-kv`: stored denylist envelope with the same `generation` as the marker.
- `fp:<fingerprint>`: current stamp record for that fingerprint.
- `bot:<botId>`: current stamp record for that bot id.
- `addr:<normalized 64-hex address>`: one entry for every current bot address and every historical `botAddress` in that bot's history.

Existing v1 file stores written as `{ version, records }` without a `denylist` field stay readable. A missing `denylist` is treated as an empty stored denylist, and no records are dropped. After the next write, the file store always includes `denylist`. If `denylist` is present but is not an array of 64-hex fingerprints, the store fails closed.

Existing KV layouts written as `agentbv-stamp-kv/v1` stay readable. A v1 marker has no denylist, so the stored denylist is empty. A leftover `denylist:agentbv-stamp-kv` key beside a v1 marker fails closed. New writes upgrade the namespace to `agentbv-stamp-kv/v2`. A v2 layout must include a valid denylist on both the marker and the denylist key. A missing or corrupt v2 denylist fails closed. Per-request Worker reads load the layout marker and the denylist key. They do not call KV `list()`.

Each `fp:`, `bot:`, and `addr:` value is a JSON envelope with `version`, `layout`, `generation`, `fingerprintHash`, `botId`, and the full `record`. An `addr:` envelope also stores `address` and `addressRole` (`current` or `history`). The Worker rejects an entry whose generation, key, or embedded address does not match.

Human-route lookup reads the layout marker and the single `addr:<address>` key. It does not call KV `list()` and does not read a whole-store blob. A missing marker, unknown version, count mismatch, missing listed key, unlisted extra key, or address mismatch fails closed with `bot_key_lookup_failed`. An absent marker is not treated as an empty store. A valid empty roster still has a marker with `recordCount` 0.

`createKvStampStore.putRecord` refuses to write when the layout is missing, inconsistent, or unreadable. It initializes a namespace only when the marker is absent and KV `list()` shows no `fp:`, `bot:`, `addr:`, `denylist:`, or legacy `agentbv-stamp-store` keys. If `list()` is unavailable, the write is refused unless `allowInitialize` is set. A corrupt marker is refused. Per-request Worker reads still do not call `list()`.

The file store treats a nonexistent path as a new store for the library API used by tests. An existing empty file, truncated JSON, or unrecognized structure is refused and left unchanged. `scripts/issue-bot-stamps.mjs` refuses a missing `--store` file unless `--init-store` is set, so deleting the issuer store cannot silently reissue denied bots.

Cloudflare KV is eventually consistent. A bulk put is not atomic, and a Worker PoP may briefly see a new marker without every `addr:` key, or the reverse. The Worker fails closed on that inconsistency rather than treating a missing address as a human. After upload, wait for KV propagation before serving traffic. Two different bots that share one address cause sync to refuse.

`/api/agentbv/bot/session` and `POST /api/agentbv/gate/verify` use the same KV layout. `loadStampByBotAddress` returns a record only for a current `addr:` entry. Historical addresses stay known on the human route and do not authenticate as the current bot key. Both gate routes union the stored denylist with optional `AGENTBV_DENYLIST_JSON`. An entry on either list denies the bot. Neither list can cancel the other.

`AgentBvReplayGuard` Durable Object provides global single-use `(botAddressHex, proofNonce)` consumption with TTL at least `2 * proofSkewSeconds` across PoPs. `verifyRegisteredBot` requires a usable replay store. A missing store is refused with `replay_store_required`. A deployed Worker must bind `AGENTBV_REPLAY_GUARD`. If that binding is absent, `/api/agentbv/bot/session` and `POST /api/agentbv/gate/verify` fail closed with `gate_unconfigured`. The Worker does not fall back to a module-level in-memory replay store.

## Fingerprint

`computeBotIdentityFingerprint` in `bot_registration/src/botIdentity.mjs` computes:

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
- Revocation is `denied = 1` on the stamp, `record.denied`, `record.revoked`, `stamp.revoked`, or a fingerprint on the denylist. `verifyRegisteredBot`, `checkRegisteredBotStatus`, and Python `load_stamp` all honor those current-record markers. A denied flag that remains only in history after reinstatement is not current revocation. Historical fingerprints on the denylist still deny the current record.
- The issuer denylist is stored in the stamp store. Passing `--denylist` unions those fingerprints into the stored list. It never replaces or removes stored entries. Every supplied fingerprint is persisted, even when no current bot matches it. Later reruns and `--renew` apply the stored denylist even when `--denylist` is omitted. A dry run does not write denylist entries or stamp records.
- `putRecord`, renewal, reinstatement, and denylist add or remove all preserve the stored denylist. Those writes are atomic for the file store. KV writes keep the denylist key and write the layout marker last.
- Removing a denylist entry is a separate operator action: CLI `--remove-denylist <fingerprint> --operator-confirm removing-<fingerprint>`. Without that confirmation the issuer refuses. Removal does not need attestor secrets. Removal deletes only that denylist entry. It does not by itself turn a denied stamp into a valid stamp.
- A denied bot stays denied. A batch rerun, `--renew`, the renewal window, and expiry do not issue, renew, sign, or anchor a denied bot. The issuer looks up the bot by `profileId`, Thyreos address, current fingerprint, and historical `fingerprintHash` values, so a changed Base agent id cannot bypass denial. The per-bot status is `skipped_denied`, counted separately as `skippedDenied`. The stored `bodyHex`, `commitmentHex`, `txHash`, and `denied = 1` stay unchanged.
- `identityIsDenied`, reinstatement, and `verifyRegisteredBot` check the current fingerprint, the decoded stamp fingerprint when it differs, and every `fingerprintHash` in record history. A historical fingerprint on the denylist blocks rerun, renewal, reinstatement, and the gate.
- Reinstatement is a separate operator action: `reinstateBotStamp` or CLI `--reinstate <profileId> --operator-confirm reinstating-<profileId>`. Without that confirmation the issuer refuses. Reinstatement writes a new stamp with `denied = 0`, `sequence = priorSequence + 1`, keeps history, records the reinstatement in history, and anchors or dry-runs. A later rerun then skips as already anchored. A fingerprint that is still on the stored denylist cannot be reinstated.

## Identity change

A bot identity changes when the Thyreos bot key or address changes, or when the Base Sepolia ERC-8004 agent id changes. Issuance, renewal, and reinstatement keep exactly one current record per bot. The previous record is replaced atomically. History keeps the union of every prior fingerprint and bot address. The stored denylist and unrelated bots stay in place.

`loadStamp`, `loadStampByBotAddress`, `loadStampByBotId`, and `DurableStampStore.load_stamp` accept only the current fingerprint and current address. A superseded fingerprint or old bot address does not authenticate. `verifyRegisteredBot` refuses a superseded record even if a custom store returns one. It compares the loaded record with `loadStampByBotId` and does not list KV keys on each request.

If a store already holds more than one record for the same bot, reads pick the unique record with the highest `stamp.sequence` and merge history from every record of that bot. JavaScript and Python use that same order. Two distinct records that share the latest sequence fail closed. Reads do not rewrite the store. The next non-dry write persists the consolidated record. A dry run writes nothing.

KV sync succeeds after an identity change, whether or not the bot key changed. Historical addresses stay in the layout so `/api/thyreos/session` still refuses old bot keys. Leftover `fp:`, `bot:`, or `addr:` values from an earlier sync are ignored unless the current layout lists them. A listed key that is missing or inconsistent still fails closed.

If a bot returns to a previous identity, the newest stamp is the accepted record. History is kept, and the older stamp is not revived. Different bots still cannot share an address.

A denied current bot stays denied on rerun and renewal, including when the next registration changes identity. Denylisting any current or historical fingerprint blocks issuance, renewal, reinstatement, and the gate. When legacy records are consolidated, a superseded old record does not override a newer denial or a newer reinstatement. Explicit reinstatement works after denylist entries are removed, including reinstatement to a changed identity, and old identities stay invalid.

## Key custody

- The attestor ML-DSA-87 signing key stays offline. The batch issuer receives signatures only through a `signStamp(messageBytes, contextLabel)` callback.
- Each bot keeps its own ML-DSA-87 key. The relayer, gate, and durable store accept verifying keys only.
- `assertVerifyOnly` refuses any field named `seed`, `signing_key`, `private_key`, `sk`, or `secret_key`.
- Tests use ephemeral in-memory keys. This repository does not create persistent keys or wallets.
- Live issuance needs, before any anchor: each bot's 2592-byte verifying key, each minted Base Sepolia agent id, the trusted attestor verifying key, an offline attestor signer, and a funded Thyreos testnet anchor wallet held in memory.

## Relayer backend gate interface

JavaScript module: `bot_registration/src/botGate.mjs`

The rewards service imports the gate from `bot_registration/src/botGate.mjs`. That module and its static and dynamic import graph have no `node:` builtins. Snapshot and KV stores come from `bot_registration/src/stampStore.mjs`. The Node file store is `createFileStampStore` in `bot_registration/src/stampFileStore.mjs`.

```js
verifyRegisteredBot({
  botPublicKeyHex,
  botProof,
  expectedAction,
  expectedCommitment,
  expectedNonce,
  now,
  store,
  replayStore,
  trustedAttestorVkHex,
  denylist,
  verifyOnChain,
  fetchImpl,
  proofSkewSeconds,
})
```

Payment-time status, with no fresh bot proof:

```js
checkRegisteredBotStatus({
  profileId,
  botAddress,
  fingerprintHash,
  store,
  trustedAttestorVkHex,
  denylist,
  now,
})
```

`checkRegisteredBotStatus` is exported from `bot_registration/src/botGate.mjs`. It accepts a bot identifier (`profileId`, bot Thyreos address, or current `fingerprintHash`), `store`, `trustedAttestorVkHex`, `denylist`, and `now`. It verifies the stored stamp body, the attestor signature against the trusted attestor, the expiry window, denial and revocation markers, the stored denylist unioned with the supplied denylist including historical fingerprints, and that the record is the current identity for that bot. It does not require or consume a bot proof or replay store. A successful result has `kind: "status"` and `sessionEligible: false`. The bot session path never accepts that result. `/api/agentbv/bot/session` still requires a fresh bot proof. There is no Worker route that opens a session from a status check.

`verifyRegisteredBot` and `checkRegisteredBotStatus` share one stored-stamp validation. Both accept only source chain 84532. Any other source chain, including 1 and 8453, is refused.

Anchor proofs bind `action`, `commitment`, submit `nonce`, and single-use `proofNonce`. A reused proof returns `proof_replayed`.

HTTP:

`POST /api/agentbv/gate/verify`

Dedicated bot anchor:

WebSocket `/api/agentbv/bot/session`

First frame:

```json
{
  "type": "bot_auth",
  "botPublicKeyHex": "<2592-byte ML-DSA-87 verifying key hex>",
  "commitment": "<64 hex>",
  "nonce": 0,
  "botProof": {
    "action": "anchor",
    "commitment": "<64 hex>",
    "nonce": 0,
    "proofNonce": "<8 to 64 byte hex>",
    "timestamp": 1700000000,
    "signatureHex": "<4627-byte ML-DSA-87 signature hex>"
  }
}
```

The bot signs `buildBotAuthMessage(...)` with context `abv/bot-auth/v1`. The Worker reads `env.TRUSTED_ATTESTOR_VK_HEX` and the store from `env.AGENTBV_STAMP_STORE` or `env.AGENTBV_STAMP_STORE_JSON`. The gate loads the stored denylist from that store and unions it with optional `env.AGENTBV_DENYLIST_JSON`, a JSON array of fingerprints. If the attestor verifying key or store is missing, or if a present denylist is corrupt, the gate fails closed and opens zero node TCP connections.

After `verifyRegisteredBot` succeeds, the Worker calls unmodified shared 1.3.0 `runThyreosAnchorSession`. The submit frame must match the verified public key, commitment, and nonce, or the session fails with `bot_submit_mismatch` before AUTH or SUBMIT reaches the node.

Success (`200`) for the HTTP gate:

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

Error codes include: `stamp_not_found`, `expired`, `denied`, `sequence_regressed`, `bot_key_mismatch`, `proof_expired`, `proof_replayed`, `bad_bot_signature`, `algorithm_refused`, `attestor_mismatch`, `tampered_body`, `tx_not_anchored`, `commitment_mismatch`, `mainnet_refused`, `signing_key_refused`, `gate_unconfigured`, `bot_submit_mismatch`, `split_anchor_disabled`, `human_check_required`, `human_check_failed`, `human_check_unconfigured`.

When `verifyOnChain` is true, the gate reads only `https://testnet.thyreos.dev/v1/tx/<txHash>` and checks `included === true` plus the 32-byte commitment.

Python independent source: `cross_chain/stamp_store.py` `DurableStampStore(path).load_stamp(fingerprint)` reads the same JSON file written by `bot_registration/src/stampFileStore.mjs` and can be passed as `source=` to `cross_chain.stamp_v1.verify_stamp`. A missing, empty, truncated, or shapeless store file is refused with `bad_store` rather than treated as an empty roster. A store that also carries a `denylist` array remains readable. A present denylist that is not a list of 64-hex fingerprints is refused with `bad_store`. `load_stamp` applies that stored denylist, including historical fingerprints, and refuses a current record with `record.revoked`, `record.denied`, `stamp.revoked`, or `stamp.denied` by raising `StampRejected("denied")`. A denied flag that remains only in history is not current revocation. `load_record` still returns the raw current record, including a denied or denylisted record, so an operator can inspect it. The reader returns only the current stamp for a bot. A superseded fingerprint is not accepted. Duplicate records for one bot are resolved by the highest sequence, and ambiguous duplicates fail closed with `bad_store`.

## Batch issuer CLI

```bash
cd bot_registration
node scripts/issue-bot-stamps.mjs \
  --registrations /path/to/synthetic-registrations.json \
  --base-agent-ids /path/to/agent-ids.json \
  --bot-verifying-keys /path/to/bot-vks.json \
  --attestor-vk-hex <vk hex> \
  --store /tmp/agentbv-stamp-store.json \
  --init-store \
  --dry-run
```

Default is dry-run. `--anchor` submits zero-amount Thyreos testnet anchors through the shared client session path. `--broadcast` is refused. `--renew` does not reinstate a denied bot. `--denylist <file>` unions fingerprints into the stored denylist. Reinstate with `--reinstate <profileId> --operator-confirm reinstating-<profileId>`. Remove one denylist entry with `--remove-denylist <fingerprint> --operator-confirm removing-<fingerprint>`. Pass `--init-store` only when creating a new store file. A missing store without that flag is refused.

The issuer is idempotent:

- An unexpired, non-denied stamp whose Thyreos tx is included with a matching commitment is skipped as `skipped_already_anchored`.
- A denied or denylisted bot is skipped as `skipped_denied` and is not signed or anchored. The stored denylist still applies on a later rerun that omits `--denylist`.
- A stored tx that is not yet included is reported as `pending_on_chain` and is not submitted again.
- Each successful anchor is written to the durable store immediately, so a partial batch can resume without duplicate anchors.
- Missing minted agent ids are refused. `dryRun.call.provisionalAgentId` is refused unless `--allow-provisional-for-test` is set.
- Chain ids 1 and 8453 are refused. Registration `chainId` must be 84532 and `to` must be the Base Sepolia ERC-8004 registry.

Do not copy real bot roster files into this repository. Tests and fixtures use synthetic bots only.
