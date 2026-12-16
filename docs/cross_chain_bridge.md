# Hub-and-spoke stamp bridge

Design only. Interface stubs live in `contracts/interfaces/ICrossChainStampBridge.sol`. There is no bridge contract, no verifier, and no deploy script in this change. Do not merge an implementation. Do not broadcast. Base Sepolia chain id is 84532. Mainnet is out of scope.

The companion signature rule is `docs/quantum_safe_signature_mandate.md` (separate design note). This spec repeats the part the bridge needs so it can be read on its own.

## What moves, and what does not

The agent is the fingerprint hash: `sha256` of the canonical software-scored fingerprint. That 32-byte value is the same id on Base Sepolia and on Thyreos.

The bridge translates a stamp. It does not translate a key.

Dropped before anything leaves Base:

- secp256k1 signatures and `ecrecover` outputs
- ERC-1271 blobs
- seeds, signing keys, and raw verifying keys
- the claim-relayer key and `STAMP_API_KEY`

Carried:

- `fingerprint_hash`
- `bot_id`
- `scoring_mode` = `software`
- `attestation_grade` = true
- expiry
- source chain id `84532`
- allowlist epoch
- denylist bit

Base speaks EVM. The escrow, the vault, and the adapter keep their existing signatures for actions on Base. Thyreos speaks ML-DSA-87. SPHINCS+-SHAKE-256f is the alternate, same message, different algorithm name and different lengths (verifying key 64 bytes, signature 49856 bytes). ML-DSA-87 lengths stay 2592 and 4627. The ML-DSA context is the non-empty tag `abv/stamp/v1`. There is no HashML-DSA step and no SHA-256 prehash of the signed message.

The attestor address is the 32-byte Thyreos address of the verifying key. The seed stays with the attestor.

## Translation

1. Read a Base stamp whose software judgment is attestation-grade and whose denylist status is clean.
2. Build the body listed above. Confirm the body has no signature field and no key field.
3. Sign `abv/stamp/v1 || 0x00 || algorithm || 0x00 || body` with ML-DSA-87. Use SPHINCS+-SHAKE-256f only when that algorithm name is the one in the message.
4. Submit the body, the algorithm id, and the post-quantum signature to Thyreos. Thyreos verifies. Base does not verify ML-DSA inside the EVM in this version.
5. Store the attestation under `fingerprint_hash`.

A later spoke learns the agent by that hash. It does not re-enroll the Base wallet and it does not see the Base signing key.

## Cached allowlist

The allowlist follows the agent across chains because the leaf key is `fingerprint_hash`, not an address and not a key.

Each leaf:

- `fingerprintHash`
- `expiresAt`
- `epoch`
- `denied`

The hub signs the Merkle root of the current leaves with the same post-quantum rule, domain `abv/stamp/v1`, algorithm name in the message. Spokes cache the root.

On Base Sepolia the cache is a view. A new root arrives as a governance action through the existing timelock and Safe. That Base transaction is EVM-native. Its calldata is the root, the epoch, and the attestor address. It is not an agent secp256k1 signature, and it does not store a raw verifying key. An off-chain checker verifies the ML-DSA or SPHINCS+ signature before the Safe proposes the root. This spec does not add that checker.

A caller proves a leaf against the cached root. The proof succeeds only when the leaf is present, the epoch matches, `denied` is false, and `expiresAt` is still in the future. Anything else fails closed.

Heartbeat and revocation follow `cross_chain/local_cache_for_trading.md`:

- A fresh root is the heartbeat.
- A denylist write sets `denied` on that fingerprint hash and bumps the epoch.
- If the heartbeat is missing, the cache expires and access stops.
- Trading and other fast paths read the cache. They do not ask Thyreos on every action.
- The longest a revoked agent can still pass is one epoch, and only until `expiresAt`.

The same leaf opens on Thyreos and on any later spoke. Moving chains does not mint a new identity and does not reveal key material.

## Interfaces

`ICachedAllowlist` and `IBaseStampSpoke` describe the Base cache and the quote a relayer would read. `IThyreosStampInbox` names the translated body Thyreos accepts. None of the three has a contract body. `algorithmId` 1 means ML-DSA-87. `algorithmId` 2 means SPHINCS+-SHAKE-256f. A 65-byte signature is not a valid `pqSignature`.

## Out of scope

- Bridge implementation, light clients, and deploy scripts
- Changing Base Sepolia escrow, vault, denylist, or adapter bytecode
- Broadcasting, mainnet, and BVT staking
- Turning on live submit or points
