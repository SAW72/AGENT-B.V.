# Cross-chain stamp bridge v1

Test-only. This is the hub-and-spoke bridge for `docs/cross_chain_security_stamp_v1.md`. The reference implementation is `cross_chain/stamp_bridge.py`. It does not deploy, broadcast, open a live socket, or read wall clock time.

PR 171 was an earlier stub. It reversed the trust direction, allowed SPHINCS+, and signed roots under the stamp domain. It was closed without merging. This document replaces it.

## Roles and trust boundaries

| Role | Holds | Trust boundary |
| --- | --- | --- |
| Hub | Agent identity, trust stamp, denylist, sequence per fingerprint | Only the hub is a source of truth. A Base software stamp, `api/stamp_api.py`, and any `is_demo_memory` store are refused. |
| Spoke | Cached allowlist root on Base Sepolia (84532) | The spoke may serve a membership proof only while the signed root and the heartbeat are both live. It does not mint stamps. Mainnet 1 and 8453 are refused. |
| Relayer | Transport of a stamp body and an ML-DSA-87 signature | The relayer is untrusted for truth. It may retry. It must not treat ACCEPT, DEFER, or TIP as stored or final. It holds verifying keys only. |
| Attestor | Offline or hardware ML-DSA-87 key, one of five quorum seats | The attestor signs `abv/stamp/v1` or `abv/allowroot/v1`. `attestorAddress` is the `l1f/addr/v1` SHA3-256 of the 2592-byte verifying key. The key must be an active seat and must not be in the revoked-key set. Roots need 3 of 5. |
| Follower | Independent checkpoint observer | Finality is the observer checkpoint distance, at least 100 blocks. Tip-hash equality across nodes is not finality. The follower reports chain time. It does not use the host clock. |

The software scorer that writes the hub record must be distinct from the attested `bot_id`. An agent cannot score itself.

## Carried stamp fields

The stamp body is the v1 little-endian encoding, version byte 1. Solidity widths match that body: `bytes32` chain id, `uint64` source chain, `bytes32` fingerprint, `bytes` bot id of 1 to 64, `uint8` scoring mode, grade, denied, tier, and insurance, `uint64` issued_at, expires_at, sequence, and allowlist epoch, `bytes32` attestor.

Required carried fields: 32-byte Thyreos chain id, `bot_id`, scoring mode, `issued_at`, sequence, tier, insurance, denylist status.

Sequence starts at 1 and must equal `prior_sequence + 1` for that fingerprint. A jump or a repeat fails closed.

Expiry is `issued_at <= chain_time < expires_at`. Equality with `expires_at` fails. `chain_time` is the carrying block time or the checkpoint observer time. A Thyreos block timestamp in milliseconds is divided by 1000. Wall clock is refused.

## Algorithm and domains

ML-DSA-87 only. Verifying key 2592 bytes. Signature 4627 bytes. Context `abv/stamp/v1`. No prehash.

Allowlist roots use context `abv/allowroot/v1`. A stamp signature does not verify as a root, and a root signature does not verify as a stamp.

## Heartbeat, revocation window, checkpoint

The spoke cache is live only while `chain_time < heartbeat_at + ttl` and `chain_time < root_expires_at`. Equality is a missed heartbeat and fails closed. Default heartbeat TTL is 30 seconds.

A revoked agent can remain in a spoke cache for at most that window: the earlier of heartbeat expiry and signed root expiry. After either bound the cache fails closed.

A root is installed only when the independent observer checkpoint distance is at least 100 and equals the distance named in the root. Depth 2 is not final.

## Transport

Ordinary path: one framed line

`STAMP <body hex> <signature hex>`

The verifying key is omitted. The verifier resolves it from the quorum registry by `attestorAddress`. An ML-DSA-87 stamp line is under the framed-line cap of 14865 bytes. A 49856-byte SPHINCS+ signature is refused and would not fit that line.

If a framed line would exceed 14865 bytes, the same body and signature travel as a BLOCK payload capped at 947092 bytes. A payload over that cap is refused.

Block lookup uses `GET /v1/blocks` pages of at most 40. A search past that page walks the next page until the range is covered.

## DEFER, TIP, ACCEPT

The follower-paced pull path can answer DEFER when a block is not applied. DEFER means not applied. The relayer retries the same line on the open socket. It does not record the stamp as stored. It does not treat DEFER as REJECT, and it does not reconnect into the loopback pre-auth cap.

A wait longer than 30 seconds sends TIP on the same socket so the 120 second idle close does not fire. TIP is a keepalive. It is not finality. The relayer retries after TIP.

ACCEPT means the node took the submission. The stamp is still `accepted_not_stored`. Stored status follows only after the independent observer reports checkpoint distance of at least 100.

REJECT fails the submit. The session does not open a new socket to retry.

## What this does not do

It does not generate keys, does not put a seed in the relayer, does not change live claim gates, and does not touch a running Thyreos node. Local tests must pass before any box change.
