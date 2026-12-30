# Cross-chain security stamp v1

Test-only. This is the canonical stamp for a Thyreos hub and external-chain spokes. The reference codec is `cross_chain/stamp_v1.py`. It does not deploy, broadcast, or read `api/stamp_api.py`.

PRs #170 and #171 are drafts of an earlier pair of notes. They allow SPHINCS+-SHAKE-256f and they sign allowlist roots under `abv/stamp/v1`. This document replaces both. PR 171 was closed without merging. The bridge that carries this stamp is `docs/cross_chain_stamp_bridge_v1.md`.

## Hub and spokes

Thyreos holds the agent identity, the trust stamp, and the denylist. A spoke, Base Sepolia first, keeps a compact allowlist root and fails closed when the heartbeat is missing. A classical ECDSA signature authorizes a Base action. Thyreos does not accept it. No spoke cache gates real-value escrow until quorum attestors and heartbeats are audited. Mainnet chain ids 1 and 8453 are refused.

Phase 2 (a native Thyreos module) and phase 3 (a Base `CachedAllowlist`) are not in this change. Publishing a root still requires Thyreos checkpoint distance of at least 100 blocks, not a depth-2 confirmation. Governance delay for the attestor registry is 48 hours (172800 seconds). The quorum is 3 of 5.

## Algorithm

ML-DSA-87 only. Verifying key 2592 bytes. Signature 4627 bytes. A 65-byte ECDSA signature and a 49856-byte SPHINCS+ signature are refused before the backend runs. There is no HashML-DSA step and no SHA-256 prehash of the signed message. The ML-DSA context is the domain below and must not be empty.

Attestor keys stay offline or on hardware. The relayer and this verifier accept verifying keys only. A field named `seed`, `signing_key`, `private_key`, `sk`, or `secret_key` is refused.

## Domains

| Use | Bytes |
| --- | --- |
| Stamp signature context and message prefix | `abv/stamp/v1` |
| Allowlist-root signature context and message prefix | `abv/allowroot/v1` |
| Thyreos address | `l1f/addr/v1` |

The signed message is `domain || 0x00 || ML-DSA-87 || 0x00 || body`.

The Thyreos address of a verifying key is SHA3-256 over `u16` little-endian length of `l1f/addr/v1` (11, bytes `0x0b 0x00`), then the tag, then the 2592-byte key. This matches `SAW72/thyreos-wallet` `crates/thyreos-core/src/hashing.rs`.

## Stamp body

Little-endian integers. Version byte `1`.

| Field | Width |
| --- | --- |
| version | u8 = 1 |
| Thyreos chain id | 32, not all zeros |
| source chain id | u64 |
| fingerprint_hash | 32 |
| bot_id length | u8, 1 through 64 |
| bot_id | that many UTF-8 bytes, no NUL, no leading or trailing space |
| scoring mode | u8 = 1 (software) |
| attestation grade | u8 = 1 |
| denied | u8 = 0 or 1 |
| tier | u8 |
| insurance | u8 |
| issued_at | u64 |
| expires_at | u64, strictly after issued_at |
| sequence | u64, at least 1 |
| allowlist_epoch | u64 |
| attestor | 32, the Thyreos address of the verifying key |
| erc8004 flag | u8 = 0, or 1 followed by agent id u64 and a 20-byte registry that is not zero |

`now` must satisfy `issued_at <= now < expires_at`. A denied flag, or a normalized denylist hit, fails closed. Fingerprints normalize as 32 raw bytes or 64 hex characters with an optional `0x` prefix. When the independent source supplies `prior_sequence`, the new sequence must equal `prior_sequence + 1`.

The verifier loads the same body from a caller-supplied source with `load_stamp`. A dict, a missing source, anything marked `is_demo_memory`, and anything defined in `api.stamp_api` are refused. The in-memory demo store is not a source of truth. The hub record must name a `scorer_id` that is present and is not the attested `bot_id`. The software scorer is distinct from the agent.

`attestor` must equal the `l1f/addr/v1` address of the verifying key. That key must be one active seat in the 3-of-5 registry and must not appear in the revoked-key set.

## Allowlist leaf and root

The leaf is the shared Merkle record. SHA-256, not SHA3, so an EVM spoke can use the SHA256 precompile and Thyreos can use the same bytes.

Leaf, 93 bytes: `fingerprint_hash (32) || sha256(bot_id) (32) || expires_at u64 || sequence u64 || allowlist_epoch u64 || denied u8 || attestation_grade u8 || scoring_mode u8 || tier u8 || insurance u8`.

`hash_leaf = sha256(0x00 || leaf)`. `hash_node` sorts the two 32-byte children and computes `sha256(0x01 || lower || higher)`. An odd level duplicates the last hash. An empty leaf list is refused. The same leaf and sibling list reconstruct the root on either side.

Root body: `thyreos_chain_id (32) || source_chain_id u64 || merkle_root (32) || epoch u64 || root_expires_at u64 || checkpoint_distance u64 || attestor (32)`.

`rootExpiresAt()` is `root_expires_at`. The root is live only while `now < root_expires_at`. Equality is a missed heartbeat and fails closed.

`checkpoint_distance` must equal the distance reported by the independent observer and must be at least 100. A distance of 2 is not final.

The attestor registry has exactly five active seats, threshold 3, and `governance_delay_seconds` 172800. Verifying keys are unique and must not appear in the revoked set. Three distinct active seats must sign `abv/allowroot/v1`. A revoked key fails the root. The attestor named in the root must be one of the seats that signed.

## What this does not do

It does not generate ML-DSA keys, does not put a seed in the relayer, and does not turn on live submit. Cryptographic ML-DSA-87 verify is an injected backend. A test double is refused unless a test passes `allow_test_double=True`. Base Sepolia escrow, vault, and claim signatures stay on their current path.
