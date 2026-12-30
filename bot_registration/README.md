# Agent BV bot registration

Test-only. This folder registers bots with a Thyreos ML-DSA-87 stamp and runs a gated testnet relay. Test tokens have no value. There is no mainnet path, no Base Sepolia transaction, and no deploy step.

This folder has zero dependency on `apps/thyreos-test-app/`.

## Layout

- `shared/thyreos-client/`: unmodified shared Thyreos client 1.3.0. Manifest `d611d1ae3f0d591508dfe8d4471aa977d6f5fc7a4f80af7da0f8c9b8278abdae`.
- `src/stampCodec.mjs`: stamp v1 encoder and decoder. Byte layout matches `cross_chain/stamp_v1.py`.
- `src/botIdentity.mjs`: identity fingerprint.
- `src/stampStore.mjs`: snapshot store and KV adapter. Verify-only. This module has no `node:` imports and is the Worker-safe stamp store path. Existing v1 files without a `denylist` field stay readable and are treated as an empty denylist. A present but corrupt denylist fails closed. Each bot has one current record. An identity change replaces the previous record and keeps old fingerprints and addresses in history. Duplicate records for one bot are resolved on read by the highest sequence, and ambiguous duplicates fail closed. KV writes initialize only when the layout marker is absent and the namespace has no `fp:`, `bot:`, `addr:`, `denylist:`, or legacy `agentbv-stamp-store` keys.
- `src/stampFileStore.mjs`: Node-only atomic file store. A missing file path is a new store for the library API. An existing empty, truncated, or unreadable file is refused and left unchanged. The file store keeps a `denylist` array. Import `createFileStampStore` from this module. Do not import it from `stampStore.mjs`.
- `src/stampKvSync.mjs` and `scripts/sync-stamp-store-kv.mjs`: export the file store to the Worker KV layout, including the stored denylist. The CLI writes a bulk JSON file and does not contact Cloudflare. A missing source store is refused.
- `src/replayStore.mjs`: single-use proof replay store.
- `src/botGate.mjs`: `verifyRegisteredBot` and `checkRegisteredBotStatus`. The rewards service can import this module. The static and dynamic import graph from `bot_registration/src/botGate.mjs` has no `node:` builtins.
- `src/botBatchIssuer.mjs` and `scripts/issue-bot-stamps.mjs`: idempotent batch issuer. Denied bots stay denied. `--denylist` unions fingerprints into the stored denylist. Later reruns and `--renew` apply that stored list even when `--denylist` is omitted. Reinstatement requires `--reinstate <profileId> --operator-confirm reinstating-<profileId>`. Removing a denylist entry requires `--remove-denylist <fingerprint> --operator-confirm removing-<fingerprint>` and does not need attestor secrets. The CLI refuses a missing `--store` file unless `--init-store` is set.
- `src/botAnchorClient.mjs`: `submitGatedBotAnchor`. Keys stay in caller memory.
- `worker.mjs`: gated Cloudflare Worker wrapping unmodified shared 1.3.0.

## Tests

```bash
cd bot_registration
npm install
npm test
```

Tests use synthetic bots and ephemeral in-memory keys only.

## Gate

Registered bots open `/api/agentbv/bot/session`. The first WebSocket frame must be `bot_auth`. The Worker calls `verifyRegisteredBot` before any Thyreos node TCP connection. `verifyRegisteredBot` requires a usable replay store and refuses a missing store with `replay_store_required`. A deployed Worker must bind `AGENTBV_REPLAY_GUARD`. If that binding is absent, `/api/agentbv/bot/session` and `POST /api/agentbv/gate/verify` fail closed with `gate_unconfigured` and do not use an in-memory replay store.

Payment-time status uses `checkRegisteredBotStatus` from `bot_registration/src/botGate.mjs`. It accepts `profileId`, a bot Thyreos address, or the current `fingerprintHash`, plus `store`, `trustedAttestorVkHex`, `denylist`, and `now`. It verifies the stored stamp body, attestor signature, expiry, denial and revocation markers, the stored denylist unioned with the supplied denylist, and that the record is the current identity. It does not require or consume a bot proof or replay store. It returns `kind: "status"` and `sessionEligible: false`. That result cannot open a bot session. The bot session route still requires a fresh bot proof. There is no Worker route that opens a session from a status result.

The gate and the status check accept only source chain 84532. Chains 1, 8453, and any other source chain are refused. Revocation is `denied = 1` on the stamp, `record.denied`, `record.revoked`, `stamp.revoked`, or a current or historical fingerprint on the denylist. A denied flag that remains only in history after reinstatement is not current revocation.

Human testers use `/api/thyreos/session`. Set `REQUIRE_HUMAN_CHECK` to `true` to require Cloudflare Turnstile on that route. The Worker refuses a submit whose authenticated `publicKey` is a known bot key, including denied, expired, and historical bot keys. The wrapper checks that key, then forwards canonical JSON so AUTH and SUBMIT use the same normalized `publicKey`. Session messages are processed serially. The check applies when `ENFORCE_BOT_GATE` is true and whenever a stamp store is configured. A missing store or lookup error fails closed.

Deployed Workers read `AGENTBV_STAMP_STORE` using layout marker `layout:agentbv-stamp-kv` plus `denylist:agentbv-stamp-kv`, `fp:`, `bot:`, and `addr:` keys. Sync with `node scripts/sync-stamp-store-kv.mjs --store <file> --out <bulk.json>`. Human lookup reads the marker and one `addr:` key. Gate reads also load the denylist key and do not list KV keys. A missing or inconsistent layout fails closed. Layouts written as `agentbv-stamp-kv/v1` stay readable and are treated as an empty stored denylist. New writes use `agentbv-stamp-kv/v2`, which requires the denylist to be present. `AGENTBV_STAMP_STORE_JSON` remains a full snapshot object for small rosters. Snapshot `null`, empty string, or unrecognized JSON is refused rather than treated as an empty roster. The Worker unions the stored denylist with `AGENTBV_DENYLIST_JSON`. Neither list can cancel the other.

Denied bots stay denied on issuer rerun, `--renew`, the renewal window, and expiry, including when the next registration changes identity. Historical `fingerprintHash` values in record history are checked too. Use `--reinstate <profileId> --operator-confirm reinstating-<profileId>` to issue a new `denied = 0` stamp. A denylist match still blocks reinstatement until that entry is removed with `--remove-denylist`. After an identity change, only the current fingerprint and current bot address authenticate. Old bot keys stay refused on `/api/thyreos/session`.

See `docs/agent_bv_bot_registration.md`.
