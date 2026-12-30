"""Canonical Agent BV cross-chain stamp v1.

Thyreos is the hub. Base Sepolia is the first spoke. This module encodes and
checks stamps off chain. It does not submit transactions, does not read
api.stamp_api, and does not accept a signing seed.

ML-DSA-87 signature bytes are checked here for length and domain. The
cryptographic verify call goes to an injected backend. A test double is
refused unless the caller passes allow_test_double=True.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

STAMP_DOMAIN = b"abv/stamp/v1"
ALLOW_DOMAIN = b"abv/allowroot/v1"
ADDR_DOMAIN = b"l1f/addr/v1"
ALGORITHM = b"ML-DSA-87"

ML_DSA_87_VK_LEN = 2592
ML_DSA_87_SIG_LEN = 4627
ECDSA_SIG_LEN = 65
SPHINCS_SIG_LEN = 49856

CHECKPOINT_FINALITY_BLOCKS = 100
QUORUM_THRESHOLD = 3
QUORUM_SEATS = 5
GOVERNANCE_DELAY_SECONDS = 48 * 60 * 60

BASE_SEPOLIA_CHAIN_ID = 84532
REFUSED_SOURCE_CHAIN_IDS = frozenset({1, 8453})

SCORING_SOFTWARE = 1
GRADE_ATTESTED = 1
BOT_ID_MAX = 64


class StampRejected(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class Erc8004Link:
    agent_id: int
    registry: bytes


@dataclass(frozen=True)
class Stamp:
    thyreos_chain_id: bytes
    source_chain_id: int
    fingerprint_hash: bytes
    bot_id: str
    scoring_mode: int
    attestation_grade: int
    denied: int
    tier: int
    insurance: int
    issued_at: int
    expires_at: int
    sequence: int
    allowlist_epoch: int
    attestor: bytes
    erc8004: Erc8004Link | None = None


@dataclass(frozen=True)
class AllowRoot:
    thyreos_chain_id: bytes
    source_chain_id: int
    merkle_root: bytes
    epoch: int
    root_expires_at: int
    checkpoint_distance: int
    attestor: bytes


@dataclass(frozen=True)
class QuorumSeat:
    seat: int
    verifying_key: bytes
    status: str


@dataclass(frozen=True)
class QuorumRegistry:
    seats: tuple
    revoked_keys: tuple = ()
    threshold: int = QUORUM_THRESHOLD
    governance_delay_seconds: int = GOVERNANCE_DELAY_SECONDS


def _u64(name: str, value: int) -> bytes:
    if isinstance(value, bool) or not isinstance(value, int):
        raise StampRejected(f"bad_{name}")
    if value < 0 or value > 0xFFFFFFFFFFFFFFFF:
        raise StampRejected(f"bad_{name}")
    return value.to_bytes(8, "little")


def _read_u64(buf: bytes, offset: int, name: str) -> tuple[int, int]:
    if offset + 8 > len(buf):
        raise StampRejected("truncated")
    return int.from_bytes(buf[offset : offset + 8], "little"), offset + 8


def _exact(buf: bytes, length: int, code: str) -> bytes:
    if not isinstance(buf, (bytes, bytearray)) or len(buf) != length:
        raise StampRejected(code)
    return bytes(buf)


def thyreos_address(verifying_key: bytes) -> bytes:
    """SHA3-256(u16 LE length || l1f/addr/v1 || verifying key)."""
    key = _exact(verifying_key, ML_DSA_87_VK_LEN, "bad_verifying_key")
    prefix = len(ADDR_DOMAIN).to_bytes(2, "little")
    return hashlib.sha3_256(prefix + ADDR_DOMAIN + key).digest()


def normalize_fingerprint(value) -> bytes:
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if len(raw) != 32:
            raise StampRejected("bad_fingerprint")
        return raw
    if not isinstance(value, str):
        raise StampRejected("bad_fingerprint")
    text = value.strip().lower()
    if text.startswith("0x"):
        text = text[2:]
    if len(text) != 64 or any(ch not in "0123456789abcdef" for ch in text):
        raise StampRejected("bad_fingerprint")
    return bytes.fromhex(text)


def _bot_id_bytes(bot_id: str) -> bytes:
    if not isinstance(bot_id, str):
        raise StampRejected("bad_bot_id")
    if bot_id != bot_id.strip() or not bot_id or "\x00" in bot_id:
        raise StampRejected("bad_bot_id")
    raw = bot_id.encode("utf-8")
    if len(raw) > BOT_ID_MAX:
        raise StampRejected("bad_bot_id")
    return raw


def encode_stamp_body(stamp: Stamp) -> bytes:
    if not isinstance(stamp, Stamp):
        raise StampRejected("bad_stamp")
    chain = _exact(stamp.thyreos_chain_id, 32, "bad_thyreos_chain")
    if chain == bytes(32):
        raise StampRejected("bad_thyreos_chain")
    if stamp.source_chain_id in REFUSED_SOURCE_CHAIN_IDS:
        raise StampRejected("mainnet_refused")
    fingerprint = _exact(stamp.fingerprint_hash, 32, "bad_fingerprint")
    bot = _bot_id_bytes(stamp.bot_id)
    if stamp.scoring_mode != SCORING_SOFTWARE:
        raise StampRejected("bad_scoring_mode")
    if stamp.attestation_grade != GRADE_ATTESTED:
        raise StampRejected("bad_grade")
    if stamp.denied not in (0, 1):
        raise StampRejected("bad_denied")
    if isinstance(stamp.tier, bool) or not isinstance(stamp.tier, int) or not 0 <= stamp.tier <= 255:
        raise StampRejected("bad_tier")
    if isinstance(stamp.insurance, bool) or not isinstance(stamp.insurance, int) or not 0 <= stamp.insurance <= 255:
        raise StampRejected("bad_insurance")
    if stamp.expires_at <= stamp.issued_at:
        raise StampRejected("bad_expiry")
    if isinstance(stamp.sequence, bool) or not isinstance(stamp.sequence, int) or stamp.sequence < 1:
        raise StampRejected("bad_sequence")
    attestor = _exact(stamp.attestor, 32, "bad_attestor")
    if attestor == bytes(32):
        raise StampRejected("bad_attestor")
    out = bytearray()
    out.append(1)
    out += chain
    out += _u64("source_chain_id", stamp.source_chain_id)
    out += fingerprint
    out.append(len(bot))
    out += bot
    out.append(stamp.scoring_mode)
    out.append(stamp.attestation_grade)
    out.append(stamp.denied)
    out.append(stamp.tier)
    out.append(stamp.insurance)
    out += _u64("issued_at", stamp.issued_at)
    out += _u64("expires_at", stamp.expires_at)
    out += _u64("sequence", stamp.sequence)
    out += _u64("allowlist_epoch", stamp.allowlist_epoch)
    out += attestor
    if stamp.erc8004 is None:
        out.append(0)
    else:
        link = stamp.erc8004
        if not isinstance(link, Erc8004Link):
            raise StampRejected("bad_erc8004")
        registry = _exact(link.registry, 20, "bad_erc8004")
        if registry == bytes(20):
            raise StampRejected("bad_erc8004")
        out.append(1)
        out += _u64("agent_id", link.agent_id)
        out += registry
    return bytes(out)


def decode_stamp_body(buf: bytes) -> Stamp:
    if not isinstance(buf, (bytes, bytearray)) or not buf:
        raise StampRejected("truncated")
    raw = bytes(buf)
    if raw[0] != 1:
        raise StampRejected("bad_version")
    offset = 1
    if offset + 32 > len(raw):
        raise StampRejected("truncated")
    chain = raw[offset : offset + 32]
    offset += 32
    source_chain_id, offset = _read_u64(raw, offset, "source_chain_id")
    if offset + 32 > len(raw):
        raise StampRejected("truncated")
    fingerprint = raw[offset : offset + 32]
    offset += 32
    if offset >= len(raw):
        raise StampRejected("truncated")
    bot_len = raw[offset]
    offset += 1
    if bot_len < 1 or offset + bot_len > len(raw):
        raise StampRejected("truncated")
    bot_raw = raw[offset : offset + bot_len]
    offset += bot_len
    if b"\x00" in bot_raw:
        raise StampRejected("bad_bot_id")
    try:
        bot_id = bot_raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise StampRejected("bad_bot_id") from exc
    if offset + 5 > len(raw):
        raise StampRejected("truncated")
    scoring_mode = raw[offset]
    grade = raw[offset + 1]
    denied = raw[offset + 2]
    tier = raw[offset + 3]
    insurance = raw[offset + 4]
    offset += 5
    issued_at, offset = _read_u64(raw, offset, "issued_at")
    expires_at, offset = _read_u64(raw, offset, "expires_at")
    sequence, offset = _read_u64(raw, offset, "sequence")
    epoch, offset = _read_u64(raw, offset, "allowlist_epoch")
    if offset + 32 > len(raw):
        raise StampRejected("truncated")
    attestor = raw[offset : offset + 32]
    offset += 32
    if offset >= len(raw):
        raise StampRejected("truncated")
    flag = raw[offset]
    offset += 1
    link = None
    if flag == 1:
        agent_id, offset = _read_u64(raw, offset, "agent_id")
        if offset + 20 != len(raw):
            raise StampRejected("truncated")
        link = Erc8004Link(agent_id, raw[offset : offset + 20])
    elif flag != 0 or offset != len(raw):
        raise StampRejected("trailing_bytes")
    stamp = Stamp(
        chain,
        source_chain_id,
        fingerprint,
        bot_id,
        scoring_mode,
        grade,
        denied,
        tier,
        insurance,
        issued_at,
        expires_at,
        sequence,
        epoch,
        attestor,
        link,
    )
    # Re-encode so a non-canonical bot id or a zero chain id cannot sneak through.
    if encode_stamp_body(stamp) != raw:
        raise StampRejected("noncanonical")
    return stamp


def signed_message(body: bytes, domain: bytes = STAMP_DOMAIN) -> bytes:
    if domain not in (STAMP_DOMAIN, ALLOW_DOMAIN):
        raise StampRejected("bad_domain")
    if not isinstance(body, (bytes, bytearray)) or not body:
        raise StampRejected("bad_body")
    return domain + b"\x00" + ALGORITHM + b"\x00" + bytes(body)


def encode_leaf(stamp: Stamp) -> bytes:
    encode_stamp_body(stamp)
    out = bytearray()
    out += _exact(stamp.fingerprint_hash, 32, "bad_fingerprint")
    out += hashlib.sha256(_bot_id_bytes(stamp.bot_id)).digest()
    out += _u64("expires_at", stamp.expires_at)
    out += _u64("sequence", stamp.sequence)
    out += _u64("allowlist_epoch", stamp.allowlist_epoch)
    out.append(stamp.denied)
    out.append(stamp.attestation_grade)
    out.append(stamp.scoring_mode)
    out.append(stamp.tier)
    out.append(stamp.insurance)
    return bytes(out)


def hash_leaf(leaf: bytes) -> bytes:
    if not isinstance(leaf, (bytes, bytearray)) or not leaf:
        raise StampRejected("bad_leaf")
    return hashlib.sha256(b"\x00" + bytes(leaf)).digest()


def hash_node(left: bytes, right: bytes) -> bytes:
    a = _exact(left, 32, "bad_node")
    b = _exact(right, 32, "bad_node")
    if a > b:
        a, b = b, a
    return hashlib.sha256(b"\x01" + a + b).digest()


def _layers(leaves: list[bytes]) -> list[list[bytes]]:
    if not leaves:
        raise StampRejected("empty_allowlist")
    level = [hash_leaf(leaf) for leaf in leaves]
    layers = [level]
    while len(layers[-1]) > 1:
        current = list(layers[-1])
        if len(current) % 2 == 1:
            current.append(current[-1])
        nxt = [hash_node(current[i], current[i + 1]) for i in range(0, len(current), 2)]
        layers.append(nxt)
    return layers


def merkle_root(leaves: list[bytes]) -> bytes:
    return _layers(leaves)[-1][0]


def merkle_proof(leaves: list[bytes], index: int) -> list[bytes]:
    layers = _layers(leaves)
    if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index >= len(leaves):
        raise StampRejected("bad_index")
    proof = []
    cursor = index
    for layer in layers[:-1]:
        width = len(layer)
        padded = list(layer)
        if width % 2 == 1:
            padded.append(padded[-1])
        sibling = cursor ^ 1
        proof.append(padded[sibling])
        cursor //= 2
    return proof


def verify_proof(leaf: bytes, proof: list[bytes], root: bytes) -> bool:
    try:
        node = hash_leaf(leaf)
        for sibling in proof:
            node = hash_node(node, sibling)
        return node == _exact(root, 32, "bad_root")
    except StampRejected:
        return False


def encode_root_message(root: AllowRoot) -> bytes:
    if not isinstance(root, AllowRoot):
        raise StampRejected("bad_root")
    chain = _exact(root.thyreos_chain_id, 32, "bad_thyreos_chain")
    if chain == bytes(32):
        raise StampRejected("bad_thyreos_chain")
    if root.source_chain_id in REFUSED_SOURCE_CHAIN_IDS:
        raise StampRejected("mainnet_refused")
    merkle = _exact(root.merkle_root, 32, "bad_root")
    if merkle == bytes(32):
        raise StampRejected("empty_allowlist")
    attestor = _exact(root.attestor, 32, "bad_attestor")
    if attestor == bytes(32):
        raise StampRejected("bad_attestor")
    if root.root_expires_at <= 0:
        raise StampRejected("bad_expiry")
    return (
        chain
        + _u64("source_chain_id", root.source_chain_id)
        + merkle
        + _u64("epoch", root.epoch)
        + _u64("root_expires_at", root.root_expires_at)
        + _u64("checkpoint_distance", root.checkpoint_distance)
        + attestor
    )


def root_is_live(root: AllowRoot, now: int) -> bool:
    if isinstance(now, bool) or not isinstance(now, int) or now < 0:
        raise StampRejected("bad_now")
    return now < root.root_expires_at


def assert_verify_only(material: dict) -> None:
    if not isinstance(material, dict):
        raise StampRejected("signing_key_refused")
    forbidden = {"seed", "signing_key", "private_key", "sk", "secret_key"}
    if forbidden & set(material):
        raise StampRejected("signing_key_refused")


def require_independent_source(source) -> None:
    if source is None or isinstance(source, dict):
        raise StampRejected("demo_store_refused")
    module = getattr(type(source), "__module__", "")
    if module == "api.stamp_api" or getattr(source, "is_demo_memory", False):
        raise StampRejected("demo_store_refused")
    load = getattr(source, "load_stamp", None)
    if not callable(load):
        raise StampRejected("source_required")


def _check_backend(backend, allow_test_double: bool):
    if backend is None:
        raise StampRejected("mldsa_backend_required")
    if getattr(backend, "test_double", False) and not allow_test_double:
        raise StampRejected("test_double_refused")
    if getattr(backend, "algorithm", None) != "ML-DSA-87":
        raise StampRejected("bad_algorithm")
    verify = getattr(backend, "verify", None)
    if not callable(verify):
        raise StampRejected("mldsa_backend_required")
    return verify


def _check_signature_shape(verifying_key: bytes, signature: bytes) -> None:
    if isinstance(signature, (bytes, bytearray)) and len(signature) in (ECDSA_SIG_LEN, SPHINCS_SIG_LEN):
        raise StampRejected("algorithm_refused")
    _exact(verifying_key, ML_DSA_87_VK_LEN, "bad_verifying_key")
    _exact(signature, ML_DSA_87_SIG_LEN, "bad_signature")


def validate_registry(registry: QuorumRegistry) -> None:
    if not isinstance(registry, QuorumRegistry):
        raise StampRejected("bad_registry")
    if registry.threshold != QUORUM_THRESHOLD or registry.governance_delay_seconds != GOVERNANCE_DELAY_SECONDS:
        raise StampRejected("bad_registry")
    if len(registry.seats) != QUORUM_SEATS:
        raise StampRejected("bad_registry")
    seen = set()
    seats = set()
    for seat in registry.seats:
        if not isinstance(seat, QuorumSeat) or seat.status != "active":
            raise StampRejected("bad_registry")
        if seat.seat in seats or not 0 <= seat.seat < QUORUM_SEATS:
            raise StampRejected("bad_registry")
        key = _exact(seat.verifying_key, ML_DSA_87_VK_LEN, "bad_verifying_key")
        if key in seen:
            raise StampRejected("bad_registry")
        seen.add(key)
        seats.add(seat.seat)
    revoked = []
    for key in registry.revoked_keys:
        revoked.append(_exact(key, ML_DSA_87_VK_LEN, "bad_verifying_key"))
    if seen & set(revoked):
        raise StampRejected("attestor_revoked")


def require_quorum_attestor(verifying_key: bytes, attestor: bytes, registry: QuorumRegistry) -> None:
    """Stamp attestor must be one active 3-of-5 seat and must not be revoked."""
    validate_registry(registry)
    key = _exact(verifying_key, ML_DSA_87_VK_LEN, "bad_verifying_key")
    address = _exact(attestor, 32, "bad_attestor")
    revoked = {bytes(item) for item in registry.revoked_keys}
    if key in revoked:
        raise StampRejected("attestor_revoked")
    matched = [seat for seat in registry.seats if seat.verifying_key == key and seat.status == "active"]
    if len(matched) != 1:
        raise StampRejected("quorum_failed")
    if thyreos_address(key) != address:
        raise StampRejected("attestor_mismatch")


def verify_stamp(
    stamp: Stamp,
    verifying_key: bytes,
    signature: bytes,
    *,
    source,
    denylist,
    now: int,
    backend,
    registry: QuorumRegistry,
    allow_test_double: bool = False,
) -> None:
    assert_verify_only({"verifying_key": verifying_key, "signature": signature})
    require_independent_source(source)
    if isinstance(now, bool) or not isinstance(now, int):
        raise StampRejected("bad_now")
    body = encode_stamp_body(stamp)
    decoded = decode_stamp_body(body)
    if decoded != stamp:
        raise StampRejected("noncanonical")
    if not (stamp.issued_at <= now < stamp.expires_at):
        raise StampRejected("expired")
    if stamp.denied != 0:
        raise StampRejected("denied")
    fingerprint = stamp.fingerprint_hash
    listed = {normalize_fingerprint(item) for item in denylist}
    if fingerprint in listed:
        raise StampRejected("denied")
    record = source.load_stamp(fingerprint)
    if not isinstance(record, dict) or record.get("body") != body:
        raise StampRejected("source_mismatch")
    scorer_id = record.get("scorer_id")
    if not isinstance(scorer_id, str) or not scorer_id or scorer_id != scorer_id.strip():
        raise StampRejected("scorer_required")
    if scorer_id == stamp.bot_id:
        raise StampRejected("agent_self_attestation")
    if "prior_sequence" in record and record["prior_sequence"] is not None:
        prior = record["prior_sequence"]
        if isinstance(prior, bool) or not isinstance(prior, int) or stamp.sequence != prior + 1:
            raise StampRejected("sequence_regressed")
    _check_signature_shape(verifying_key, signature)
    require_quorum_attestor(verifying_key, stamp.attestor, registry)
    verify = _check_backend(backend, allow_test_double)
    message = signed_message(body, STAMP_DOMAIN)
    if verify(verifying_key, message, signature, STAMP_DOMAIN) is not True:
        raise StampRejected("bad_signature")


def verify_allowlist_root(
    root: AllowRoot,
    signatures: list[dict],
    registry: QuorumRegistry,
    *,
    observed_checkpoint_distance: int,
    now: int,
    backend,
    allow_test_double: bool = False,
) -> None:
    validate_registry(registry)
    if isinstance(observed_checkpoint_distance, bool) or not isinstance(observed_checkpoint_distance, int):
        raise StampRejected("checkpoint_not_final")
    if observed_checkpoint_distance < CHECKPOINT_FINALITY_BLOCKS:
        raise StampRejected("checkpoint_not_final")
    if root.checkpoint_distance != observed_checkpoint_distance:
        raise StampRejected("checkpoint_not_final")
    if not root_is_live(root, now):
        raise StampRejected("heartbeat_missed")
    body = encode_root_message(root)
    message = signed_message(body, ALLOW_DOMAIN)
    verify = _check_backend(backend, allow_test_double)
    seats = {seat.seat: seat for seat in registry.seats}
    revoked = {bytes(key) for key in registry.revoked_keys}
    accepted = set()
    if not isinstance(signatures, list) or not signatures:
        raise StampRejected("quorum_failed")
    for item in signatures:
        assert_verify_only(item)
        if not isinstance(item, dict):
            raise StampRejected("quorum_failed")
        seat_id = item.get("seat")
        key = item.get("verifying_key")
        signature = item.get("signature")
        seat = seats.get(seat_id)
        if seat is None or bytes(key) != seat.verifying_key:
            raise StampRejected("quorum_failed")
        if bytes(key) in revoked:
            raise StampRejected("attestor_revoked")
        _check_signature_shape(key, signature)
        if verify(key, message, signature, ALLOW_DOMAIN) is not True:
            raise StampRejected("bad_signature")
        if seat_id in accepted:
            raise StampRejected("quorum_failed")
        accepted.add(seat_id)
    if len(accepted) < registry.threshold:
        raise StampRejected("quorum_failed")
    named = [
        seat.seat
        for seat in registry.seats
        if thyreos_address(seat.verifying_key) == root.attestor and seat.seat in accepted
    ]
    if len(named) != 1:
        raise StampRejected("attestor_mismatch")
