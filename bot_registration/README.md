# Agent BV bot registration

Test-only. This folder registers bots with a Thyreos ML-DSA-87 stamp and runs a gated testnet relay. Test tokens have no value. There is no mainnet path, no Base Sepolia transaction, and no deploy step.

This folder has zero dependency on `apps/thyreos-test-app/`.

## Layout

- `shared/thyreos-client/`: unmodified shared Thyreos client 1.3.0. Manifest `d611d1ae3f0d591508dfe8d4471aa977d6f5fc7a4f80af7da0f8c9b8278abdae`.
- `src/stampCodec.mjs`: stamp v1 encoder and decoder. Byte layout matches `cross_chain/stamp_v1.py`.
- `src/botIdentity.mjs`: identity fingerprint.
- `src/stampStore.mjs`: atomic file store, snapshot store, and KV adapter. Verify-only. A missing file path is a new store for the library API. An existing empty, truncated, or unreadable file is refused and left unchanged. KV writes initialize only when the layout marker is absent and the namespace has no `fp:`, `bot:`, `addr:`, or legacy `agentbv-stamp-store` keys.
- `src/stampKvSync.mjs` and `scripts/sync-stamp-store-kv.mjs`: export the file store to the Worker KV layout. The CLI writes a bulk JSON file and does not contact Cloudflare. A missing source store is refused.
- `src/replayStore.mjs`: single-use proof replay store.
- `src/botGate.mjs`: `verifyRegisteredBot`.
- `src/botBatchIssuer.mjs` and `scripts/issue-bot-stamps.mjs`: idempotent batch issuer. Denied bots stay denied. Reinstatement requires `--reinstate <profileId> --operator-confirm reinstating-<profileId>`. The CLI refuses a missing `--store` file unless `--init-store` is set.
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

Registered bots open `/api/agentbv/bot/session`. The first WebSocket frame must be `bot_auth`. The Worker calls `verifyRegisteredBot` before any Thyreos node TCP connection.

Human testers use `/api/thyreos/session`. Set `REQUIRE_HUMAN_CHECK` to `true` to require Cloudflare Turnstile on that route. The Worker refuses a submit whose authenticated `publicKey` is a known bot key, including denied, expired, and historical bot keys. The wrapper checks that key, then forwards canonical JSON so AUTH and SUBMIT use the same normalized `publicKey`. Session messages are processed serially. The check applies when `ENFORCE_BOT_GATE` is true and whenever a stamp store is configured. A missing store or lookup error fails closed.

Deployed Workers read `AGENTBV_STAMP_STORE` using layout marker `layout:agentbv-stamp-kv` plus `fp:`, `bot:`, and `addr:` keys. Sync with `node scripts/sync-stamp-store-kv.mjs --store <file> --out <bulk.json>`. Human lookup reads the marker and one `addr:` key. A missing or inconsistent layout fails closed. `AGENTBV_STAMP_STORE_JSON` remains a full snapshot object for small rosters. Snapshot `null`, empty string, or unrecognized JSON is refused rather than treated as an empty roster.

Denied bots stay denied on issuer rerun, `--renew`, the renewal window, and expiry. Use `--reinstate <profileId> --operator-confirm reinstating-<profileId>` to issue a new `denied = 0` stamp.

See `docs/agent_bv_bot_registration.md`.
