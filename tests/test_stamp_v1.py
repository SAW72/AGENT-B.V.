"""Off-chain checks for the cross-chain stamp v1 codec."""

import hashlib
from pathlib import Path

import pytest

from cross_chain.stamp_v1 import (
    ADDR_DOMAIN,
    ALLOW_DOMAIN,
    ALGORITHM,
    CHECKPOINT_FINALITY_BLOCKS,
    ML_DSA_87_SIG_LEN,
    ML_DSA_87_VK_LEN,
    STAMP_DOMAIN,
    AllowRoot,
    Erc8004Link,
    QuorumRegistry,
    QuorumSeat,
    Stamp,
    StampRejected,
    decode_stamp_body,
    encode_leaf,
    encode_root_message,
    encode_stamp_body,
    merkle_proof,
    merkle_root,
    normalize_fingerprint,
    require_independent_source,
    signed_message,
    thyreos_address,
    require_quorum_attestor,
    verify_allowlist_root,
    verify_proof,
    verify_stamp,
)


def _vk(byte):
    return bytes([byte]) * ML_DSA_87_VK_LEN


def _sig(byte=7):
    return bytes([byte]) * ML_DSA_87_SIG_LEN


def _chain():
    return bytes([0x11]) * 32


def sample_stamp(**overrides):
    stamp = Stamp(
        thyreos_chain_id=_chain(),
        source_chain_id=84532,
        fingerprint_hash=bytes([0x22]) * 32,
        bot_id="bot-alpha",
        scoring_mode=1,
        attestation_grade=1,
        denied=0,
        tier=3,
        insurance=1,
        issued_at=1_700_000_000,
        expires_at=1_700_086_400,
        sequence=7,
        allowlist_epoch=3,
        attestor=bytes([0x33]) * 32,
        erc8004=None,
    )
    if not overrides:
        return stamp
    data = stamp.__dict__.copy()
    data.update(overrides)
    return Stamp(**data)


class FixtureSource:
    def __init__(self, body, prior_sequence=None, include_prior=False, scorer_id="software-scorer"):
        self.body = body
        self.prior_sequence = prior_sequence
        self.include_prior = include_prior
        self.scorer_id = scorer_id

    def load_stamp(self, fingerprint):
        if fingerprint != bytes([0x22]) * 32:
            return None
        record = {"body": self.body, "scorer_id": self.scorer_id}
        if self.include_prior:
            record["prior_sequence"] = self.prior_sequence
        return record


class DemoMemorySource:
    is_demo_memory = True

    def load_stamp(self, fingerprint):
        return {"body": b""}


class RecordingBackend:
    """Not ML-DSA. Tests use it only with allow_test_double=True."""

    algorithm = "ML-DSA-87"
    test_double = True

    def __init__(self, accept=True):
        self.accept = accept
        self.calls = []

    def verify(self, verifying_key, message, signature, context):
        self.calls.append((verifying_key, message, signature, context))
        return self.accept


def _bound_stamp(vk):
    stamp = sample_stamp(attestor=thyreos_address(vk))
    body = encode_stamp_body(stamp)
    return stamp, body


def _quorum_keys(primary):
    keys = [primary]
    filler = 40
    while len(keys) < 5:
        candidate = _vk(filler)
        filler += 1
        if candidate not in keys:
            keys.append(candidate)
    return keys


def _registry_for(vk, revoked=()):
    keys = _quorum_keys(vk)
    seats = tuple(QuorumSeat(index, keys[index], "active") for index in range(5))
    return QuorumRegistry(seats, tuple(revoked))


def test_address_matches_tagged_sha3():
    key = _vk(4)
    prefix = len(ADDR_DOMAIN).to_bytes(2, "little")
    expect = hashlib.sha3_256(prefix + ADDR_DOMAIN + key).digest()
    assert thyreos_address(key) == expect
    assert prefix == b"\x0b\x00"
    with pytest.raises(StampRejected) as caught:
        thyreos_address(key[:-1])
    assert caught.value.code == "bad_verifying_key"


def test_body_round_trip_and_pinned_prefix():
    stamp = sample_stamp(erc8004=Erc8004Link(9, bytes([0x44]) * 20))
    body = encode_stamp_body(stamp)
    assert body[0] == 1
    assert body[1:33] == _chain()
    assert body[33:41] == (84532).to_bytes(8, "little")
    assert decode_stamp_body(body) == stamp
    with pytest.raises(StampRejected) as caught:
        decode_stamp_body(body + b"\x00")
    assert caught.value.code == "truncated"
    plain = encode_stamp_body(sample_stamp())
    with pytest.raises(StampRejected) as caught:
        decode_stamp_body(plain + b"\x00")
    assert caught.value.code == "trailing_bytes"


def test_refuses_mainnet_sphincs_and_ecdsa_lengths():
    with pytest.raises(StampRejected) as caught:
        encode_stamp_body(sample_stamp(source_chain_id=1))
    assert caught.value.code == "mainnet_refused"
    with pytest.raises(StampRejected) as caught:
        encode_stamp_body(sample_stamp(source_chain_id=8453))
    assert caught.value.code == "mainnet_refused"
    vk = _vk(4)
    stamp, body = _bound_stamp(vk)
    source = FixtureSource(body)
    backend = RecordingBackend()
    for length in (65, 49856):
        with pytest.raises(StampRejected) as caught:
            verify_stamp(
                stamp,
                vk,
                b"\x01" * length,
                source=source,
                denylist=[],
                now=stamp.issued_at,
                backend=backend,
                registry=_registry_for(vk),
                allow_test_double=True,
            )
        assert caught.value.code == "algorithm_refused"
    assert backend.calls == []


def test_domain_separation_and_no_prehash():
    body = encode_stamp_body(sample_stamp())
    message = signed_message(body)
    assert message.startswith(STAMP_DOMAIN + b"\x00" + ALGORITHM + b"\x00")
    assert hashlib.sha256(body).digest() not in message
    root_message = signed_message(encode_root_message(_root()), ALLOW_DOMAIN)
    assert root_message.startswith(ALLOW_DOMAIN + b"\x00" + ALGORITHM + b"\x00")
    assert message != root_message


def test_fingerprint_normalization_and_denylist():
    raw = bytes([0xAB]) * 32
    assert normalize_fingerprint(raw) == raw
    assert normalize_fingerprint("0x" + "ab" * 32) == bytes([0xAB]) * 32
    assert normalize_fingerprint("AB" * 32) == bytes([0xAB]) * 32
    with pytest.raises(StampRejected):
        normalize_fingerprint("abcd")
    vk = _vk(4)
    stamp, body = _bound_stamp(vk)
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body),
            denylist=["0x" + "22" * 32],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk),
            allow_test_double=True,
        )
    assert caught.value.code == "denied"


def test_independent_source_and_sequence():
    with pytest.raises(StampRejected) as caught:
        require_independent_source({"body": b"x"})
    assert caught.value.code == "demo_store_refused"
    with pytest.raises(StampRejected) as caught:
        require_independent_source(DemoMemorySource())
    assert caught.value.code == "demo_store_refused"

    class _StampApiStore:
        def load_stamp(self, fingerprint):
            return None

    _StampApiStore.__module__ = "api.stamp_api"
    with pytest.raises(StampRejected) as caught:
        require_independent_source(_StampApiStore())
    assert caught.value.code == "demo_store_refused"
    vk = _vk(4)
    stamp, body = _bound_stamp(vk)
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body, prior_sequence=7, include_prior=True),
            denylist=[],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk),
            allow_test_double=True,
        )
    assert caught.value.code == "sequence_regressed"
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body, prior_sequence=5, include_prior=True),
            denylist=[],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk),
            allow_test_double=True,
        )
    assert caught.value.code == "sequence_regressed"
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body, scorer_id="bot-alpha"),
            denylist=[],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk),
            allow_test_double=True,
        )
    assert caught.value.code == "agent_self_attestation"
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(b"other"),
            denylist=[],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk),
            allow_test_double=True,
        )
    assert caught.value.code == "source_mismatch"


def test_verify_stamp_calls_backend_with_stamp_domain():
    vk = _vk(9)
    stamp, body = _bound_stamp(vk)
    backend = RecordingBackend()
    verify_stamp(
        stamp,
        vk,
        _sig(),
        source=FixtureSource(body, prior_sequence=6, include_prior=True),
        denylist=[],
        now=stamp.issued_at,
        backend=backend,
        registry=_registry_for(vk),
        allow_test_double=True,
    )
    assert len(backend.calls) == 1
    key, message, signature, context = backend.calls[0]
    assert key == vk
    assert signature == _sig()
    assert context == STAMP_DOMAIN
    assert message == signed_message(body, STAMP_DOMAIN)
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body),
            denylist=[],
            now=stamp.issued_at,
            backend=backend,
            registry=_registry_for(vk),
            allow_test_double=False,
        )
    assert caught.value.code == "test_double_refused"
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body),
            denylist=[],
            now=stamp.expires_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk),
            allow_test_double=True,
        )
    assert caught.value.code == "expired"


def test_signing_key_material_is_refused():
    keys = [_vk(index + 1) for index in range(5)]
    with pytest.raises(StampRejected) as caught:
        verify_allowlist_root(
            _root(attestor=thyreos_address(keys[0])),
            [{"seat": 0, "verifying_key": keys[0], "signature": _sig(), "seed": b"nope"}],
            _registry(keys),
            observed_checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
            now=1,
            backend=RecordingBackend(),
            allow_test_double=True,
        )
    assert caught.value.code == "signing_key_refused"


def _root(**overrides):
    root = AllowRoot(
        thyreos_chain_id=_chain(),
        source_chain_id=84532,
        merkle_root=bytes([0x55]) * 32,
        epoch=3,
        root_expires_at=1_700_086_400,
        checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
        attestor=bytes([0x66]) * 32,
    )
    if not overrides:
        return root
    data = root.__dict__.copy()
    data.update(overrides)
    return AllowRoot(**data)


def _registry(keys):
    seats = []
    for index in range(5):
        seats.append(QuorumSeat(index, keys[index], "active"))
    return QuorumRegistry(tuple(seats), tuple())


def test_merkle_leaf_opens_with_sorted_sha256():
    stamps = [
        sample_stamp(bot_id="bot-a", sequence=1, fingerprint_hash=bytes([1]) * 32),
        sample_stamp(bot_id="bot-b", sequence=2, fingerprint_hash=bytes([2]) * 32),
        sample_stamp(bot_id="bot-c", sequence=3, fingerprint_hash=bytes([3]) * 32),
    ]
    leaves = [encode_leaf(stamp) for stamp in stamps]
    assert len(leaves[0]) == 93
    root = merkle_root(leaves)
    for index, leaf in enumerate(leaves):
        proof = merkle_proof(leaves, index)
        assert verify_proof(leaf, proof, root)
    assert verify_proof(leaves[0], merkle_proof(leaves, 1), root) is False
    assert hashlib.sha256(b"\x00" + leaves[0]).digest() != hashlib.sha3_256(leaves[0]).digest()


def test_root_fails_closed_on_short_checkpoint_and_missed_heartbeat():
    keys = [_vk(index + 1) for index in range(5)]
    registry = _registry(keys)
    leaves = [encode_leaf(sample_stamp())]
    root_hash = merkle_root(leaves)
    root = _root(merkle_root=root_hash, attestor=thyreos_address(keys[0]), checkpoint_distance=2)
    sigs = [{"seat": index, "verifying_key": keys[index], "signature": _sig(index + 1)} for index in range(3)]
    with pytest.raises(StampRejected) as caught:
        verify_allowlist_root(
            root,
            sigs,
            registry,
            observed_checkpoint_distance=2,
            now=1,
            backend=RecordingBackend(),
            allow_test_double=True,
        )
    assert caught.value.code == "checkpoint_not_final"
    live = _root(
        merkle_root=root_hash,
        attestor=thyreos_address(keys[0]),
        checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
        root_expires_at=50,
    )
    with pytest.raises(StampRejected) as caught:
        verify_allowlist_root(
            live,
            sigs,
            registry,
            observed_checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
            now=50,
            backend=RecordingBackend(),
            allow_test_double=True,
        )
    assert caught.value.code == "heartbeat_missed"


def test_quorum_accepts_three_of_five_and_refuses_revocation():
    keys = [_vk(index + 1) for index in range(5)]
    registry = _registry(keys)
    root = _root(attestor=thyreos_address(keys[1]))
    backend = RecordingBackend()
    sigs = [
        {"seat": index, "verifying_key": keys[index], "signature": _sig(index + 1)}
        for index in (1, 2, 4)
    ]
    verify_allowlist_root(
        root,
        sigs,
        registry,
        observed_checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
        now=1,
        backend=backend,
        allow_test_double=True,
    )
    assert {call[3] for call in backend.calls} == {ALLOW_DOMAIN}
    revoked = QuorumRegistry(registry.seats, (keys[2],))
    with pytest.raises(StampRejected) as caught:
        verify_allowlist_root(
            root,
            sigs,
            revoked,
            observed_checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
            now=1,
            backend=RecordingBackend(),
            allow_test_double=True,
        )
    assert caught.value.code == "attestor_revoked"
    short = sigs[:2]
    with pytest.raises(StampRejected) as caught:
        verify_allowlist_root(
            root,
            short,
            registry,
            observed_checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
            now=1,
            backend=RecordingBackend(),
            allow_test_double=True,
        )
    assert caught.value.code == "quorum_failed"


def test_stamp_attestor_must_be_an_active_unrevoked_seat():
    vk = _vk(9)
    stamp, body = _bound_stamp(vk)
    outsider = _vk(3)
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body),
            denylist=[],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(outsider),
            allow_test_double=True,
        )
    assert caught.value.code == "quorum_failed"
    with pytest.raises(StampRejected) as caught:
        verify_stamp(
            stamp,
            vk,
            _sig(),
            source=FixtureSource(body),
            denylist=[],
            now=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry_for(vk, revoked=(vk,)),
            allow_test_double=True,
        )
    assert caught.value.code == "attestor_revoked"
    require_quorum_attestor(vk, stamp.attestor, _registry_for(vk))
    with pytest.raises(StampRejected) as caught:
        encode_stamp_body(sample_stamp(sequence=0))
    assert caught.value.code == "bad_sequence"


def test_module_does_not_import_the_demo_store():
    import cross_chain.stamp_v1 as stamp_v1

    source = Path(stamp_v1.__file__).read_text(encoding="utf-8")
    assert "import api" not in source
    assert "from api" not in source
    for value in vars(stamp_v1).values():
        assert getattr(value, "__module__", "") != "api.stamp_api"
