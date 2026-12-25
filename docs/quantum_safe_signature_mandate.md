# Quantum-safe signature mandate

Design only. This document does not change the pipeline, the stamp API, or the contracts. Do not merge an implementation from this note. Base Sepolia stays on EVM signatures. Anything that is destined for Thyreos is post-quantum from the first byte that Thyreos accepts.

Thyreos Chain copyright holder is Spencer Wight (2026). This note describes how AGENT-B.V. names a stamp for that chain. It does not relicense AGENT-B.V.

## Rule

A path is Thyreos-bound when its output is an attestation Thyreos will store, verify, or bridge. On every such path the signature algorithm is **ML-DSA-87** (pure, NIST category 5) or **SPHINCS+-SHAKE-256f** (FIPS 205, category 5). There is no ECDSA, no `ecrecover`, no `secp256k1`, no ERC-1271, and no HashML-DSA on that path.

Base Sepolia is a spoke. Escrow, vault, denylist, the dispute panel, the claim relayer, the points indexer, and the ERC-8004 adapter keep their EVM signatures. Those signatures authorize Base actions. They are not copied onto Thyreos.

## What Thyreos signs

The signed object is the stamp, not a key.

The body is the canonical fingerprint already produced by `pipeline/security.py`: `sha256` of the sorted, compact JSON fingerprint. The software scorer is the judgment. `scoring_mode` must be `software`. A model score is guidance and is refused when `require_attestation` is set.

Fields inside the signed body:

- domain tag `abv/stamp/v1` (non-empty)
- algorithm name, either `ML-DSA-87` or `SPHINCS+-SHAKE-256f`
- `bot_id`
- `fingerprint_hash` (32 bytes, the sha256 above)
- `scoring_mode` = `software`
- `attestation_grade` = true
- `expires_at`
- source chain id `84532` when the audit was recorded on Base Sepolia
- allowlist epoch (see `docs/cross_chain_bridge.md`)

The bytes that are signed are the raw concatenation:

`abv/stamp/v1 || 0x00 || algorithm || 0x00 || canonical body`

Pure ML-DSA-87 hashes that message itself. Do not SHA-256 the message first. A SHA-256 prehash drops the category-5 target. The ML-DSA context string is `abv/stamp/v1` and must not be empty. An empty context is a known domain-separation failure and is refused.

SPHINCS+-SHAKE-256f signs the same concatenation. It has no ML-DSA context parameter, so the domain tag and the algorithm name stay inside the message. A verifier checks the algorithm name before it checks the signature, and it refuses a signature whose length belongs to the other algorithm.

Lengths, fixed, refuse any other length:

| Algorithm | Verifying key | Signature |
| --- | ---: | ---: |
| ML-DSA-87 | 2592 | 4627 |
| SPHINCS+-SHAKE-256f | 64 | 49856 |

The attestor address on Thyreos is SHA3-256 over the non-empty address domain and the verifying key, the same address rule Thyreos already uses (`l1f/addr/v1`). The seed and the signing key never leave the attestor. The bridge stores the 32-byte address, not the seed.

## Where each path stands

| Path | Today | Destined for Thyreos | Mandate |
| --- | --- | --- | --- |
| Pipeline fingerprint (`canonical_fingerprint_hash`) | sha256, no asymmetric signature | Yes. This hash is the agent id. | Export wraps that hash in the body above and signs it with ML-DSA-87 or SPHINCS+. The pipeline must not import an ECDSA library to build that export. |
| Stamp API `stamp_hash` | sha256 of the JSON stamp. Operator writes use `STAMP_API_KEY` from the environment. | Yes, the exported stamp. | The HTTP key stays an operator gate. The Thyreos export adds the post-quantum signature. `stamp_hash` is not a substitute for that signature. |
| `ERC8004VaultAdapter` binding | EIP-712, `ECDSA.tryRecover` for an EOA, ERC-1271 `0x1626ba7e` for a contract wallet | No. Base spoke. | Keep. The Thyreos body carries `fingerprint_hash` only. It does not carry the secp256k1 signature or the wallet key. |
| Claim relayer `ClaimIntent` | `ecrecover`, low `s`. ERC-1271 only when `ERC1271_ENABLED=1` (default off). | No. Base Sepolia refunds. | Keep. Do not point this verifier at Thyreos. |
| Points indexer `signature.mjs` | `@noble/curves/secp256k1`, 65-byte signatures | No, while points stay on Base Sepolia. | A future Thyreos points writer must not import `secp256k1`. This file stays on the spoke. |
| `cancelFlag.mjs` | EIP-712 ECDSA, chain 84532 | No. Base admin. | Keep. |
| Escrow, Vault, Denylist, DisputePanel, BVT scripts | EVM signatures. BVT is not deployed. | No, while they live on Base Sepolia. | Keep. Mainnet stays refused. Agents do not broadcast. |

## What this document does not do

- It does not delete ECDSA from Base Sepolia contracts.
- It does not deploy a Thyreos attestor key.
- It does not turn on `LIVE_SUBMIT`, `SPENCER_RUN_AUTH`, `KILL_SWITCH`, or `POINTS_ENABLED`.
- It does not broadcast, and it does not touch mainnet.
