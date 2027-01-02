# Agent BV stamp-store Worker (testnet preview)

GET-only Cloudflare Worker. It serves the Agent BV v2 stamp store from KV and
publishes the attestor VERIFY (public) key. Testnet only. No production deploy,
no custom domain, no routes on any zone.

## Routes

Only `GET` and `HEAD` are allowed. Any other method returns `405` with
`Allow: GET, HEAD`. Unknown paths return `404`. Bad input returns `400`.
A missing or inconsistent store fails closed with `503`.

| Route | Response |
| --- | --- |
| `GET /.well-known/agentbv-attestor.json` | `{version, keyId, keyIdAlgorithm, algorithm, encoding, publicKeyBytes, publicKey}` or `503 {"error":"not_provisioned"}` |
| `GET /v2/export` | `{version: 2, generation, records, denylist, recordCount, nextCursor}`. Optional `limit` (1 to 500, default 100) and `cursor`. A cursor from an older generation returns `409 generation_changed`. |
| `GET /v2/addr/<64 lowercase hex>` | `{version, generation, envelope, status}` |
| `GET /v2/bot/<botId>` | same |
| `GET /v2/fp/<64 lowercase hex>` | same |
| `GET /v2/denylist` | `{version, generation, denylist, denylistCount}` |

`status` follows `docs/agent_bv_bot_registration.md` (Expiry, renewal, and
revocation): `denied` when `stamp.denied = 1`, `record.denied`, `record.revoked`,
`stamp.revoked`, or a current or historical fingerprint is on the stored
denylist; `expired` when `issuedAt <= now < expiresAt` is false. `status` is one
of `active`, `denied`, `revoked`, `expired`, `not_yet_valid`. This is a stored
status only. It does not verify the attestor ML-DSA-87 signature; verifiers
must still check the stamp signature against the published key.

Responses carry `Cache-Control: public, max-age=60, stale-while-revalidate=300`
and an `ETag` derived from the layout generation. CORS allows GET and HEAD only.
Errors are `no-store`. No secrets are returned.

## Attestor key

The key comes from `ATTESTOR_VK_B64` (Worker secret or var). It must be canonical
standard base64 decoding to exactly 2592 bytes. `keyId` is the hex SHA-256 of
those bytes. When unset or invalid, the endpoint returns
`503 {"error":"not_provisioned"}`. The code never reads a private or signing key.

## Upload path (operator only, no public write)

There is no HTTP write route. An operator uploads with the account token:

```
node bot_registration/scripts/sync-stamp-store-kv.mjs --store <stamp-store.json> --out <bulk.json>
node bot_registration/scripts/upload-stamp-store-kv.mjs --bulk <bulk.json> --namespace-id <id>
node bot_registration/scripts/upload-stamp-store-kv.mjs --bulk <bulk.json> --namespace-id <id> --upload --operator-confirm upload-<id>
```

The upload script validates the bulk file, refuses any field whose name looks
like a secret (secret, private, seed, mnemonic), and is a dry run unless
`--upload` and the matching confirmation are given. It runs
`wrangler kv bulk put --remote`. Wait for KV propagation after upload.

## Tests

```
cd bot_registration && npm test
```
