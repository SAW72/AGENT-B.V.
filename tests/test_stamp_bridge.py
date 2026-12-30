"""Hub-and-spoke stamp bridge checks. No wall clock and no live socket."""

from pathlib import Path

import pytest

from cross_chain.stamp_bridge import (
    BLOCK_BODY_CAP,
    BLOCK_PAGE_LIMIT,
    FRAMED_LINE_CAP,
    BaseSoftwareStampSource,
    HubStampSource,
    SpokeAllowlistCache,
    SubmitSession,
    accept_after_checkpoint,
    block_pages,
    chain_time_from_block,
    choose_transport,
    domains_are_distinct,
    heartbeat_live,
    lookup_stamp_block,
    parse_stamp_line,
    require_hub_source,
    revoked_agent_window,
    verify_hub_stamp,
)
from cross_chain.stamp_v1 import (
    ALLOW_DOMAIN,
    CHECKPOINT_FINALITY_BLOCKS,
    ML_DSA_87_SIG_LEN,
    ML_DSA_87_VK_LEN,
    STAMP_DOMAIN,
    AllowRoot,
    QuorumRegistry,
    QuorumSeat,
    Stamp,
    StampRejected,
    encode_leaf,
    encode_root_message,
    encode_stamp_body,
    merkle_proof,
    merkle_root,
    signed_message,
    thyreos_address,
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


class RecordingBackend:
    algorithm = "ML-DSA-87"
    test_double = True

    def __init__(self, accept=True):
        self.accept = accept
        self.calls = []

    def verify(self, verifying_key, message, signature, context):
        self.calls.append((verifying_key, message, signature, context))
        if context == STAMP_DOMAIN and not message.startswith(STAMP_DOMAIN + b"\x00"):
            return False
        if context == ALLOW_DOMAIN and not message.startswith(ALLOW_DOMAIN + b"\x00"):
            return False
        return self.accept


class DomainBackend(RecordingBackend):
    def verify(self, verifying_key, message, signature, context):
        self.calls.append((verifying_key, message, signature, context))
        return message.startswith(context + b"\x00") and self.accept


def _registry(keys, revoked=()):
    seats = tuple(QuorumSeat(index, keys[index], "active") for index in range(5))
    return QuorumRegistry(seats, tuple(revoked))


def _keys():
    return [_vk(index + 1) for index in range(5)]


def _hub(stamp, body, scorer_id="software-scorer", prior=6):
    fingerprint = stamp.fingerprint_hash
    return HubStampSource(
        {
            fingerprint: {
                "body": body,
                "scorer_id": scorer_id,
                "prior_sequence": prior,
            }
        }
    )


class ScriptedSocket:
    def __init__(self, replies):
        self.replies = list(replies)
        self.sent = []
        self.closed = False

    def send_line(self, line):
        if self.closed:
            raise AssertionError("socket closed")
        self.sent.append(line)
        return self.replies.pop(0)


def test_hub_is_the_only_source_and_base_software_stamp_is_refused():
    vk = _vk(1)
    stamp = sample_stamp(attestor=thyreos_address(vk))
    body = encode_stamp_body(stamp)
    source = _hub(stamp, body)
    verify_hub_stamp(
        stamp,
        vk,
        _sig(),
        source=source,
        denylist=[],
        chain_time=stamp.issued_at,
        backend=RecordingBackend(),
        registry=_registry(_keys()),
        allow_test_double=True,
    )
    with pytest.raises(StampRejected) as caught:
        require_hub_source(BaseSoftwareStampSource())
    assert caught.value.code == "spoke_stamp_not_source"
    with pytest.raises(StampRejected) as caught:
        require_hub_source({"body": body})
    assert caught.value.code == "demo_store_refused"

    class Demo:
        is_demo_memory = True
        is_hub_source = True

        def load_stamp(self, fingerprint):
            return {"body": body}

    with pytest.raises(StampRejected) as caught:
        require_hub_source(Demo())
    assert caught.value.code == "demo_store_refused"


def test_scorer_must_differ_from_the_attested_agent():
    vk = _vk(1)
    stamp = sample_stamp(attestor=thyreos_address(vk))
    body = encode_stamp_body(stamp)
    with pytest.raises(StampRejected) as caught:
        verify_hub_stamp(
            stamp,
            vk,
            _sig(),
            source=_hub(stamp, body, scorer_id="bot-alpha"),
            denylist=[],
            chain_time=stamp.issued_at,
            backend=RecordingBackend(),
            registry=_registry(_keys()),
            allow_test_double=True,
        )
    assert caught.value.code == "agent_self_attestation"


def test_domains_do_not_cross_verify():
    assert domains_are_distinct()
    body = encode_stamp_body(sample_stamp())
    stamp_message = signed_message(body, STAMP_DOMAIN)
    root = AllowRoot(_chain(), 84532, bytes([0x55]) * 32, 3, 1_700_086_400, 100, bytes([0x66]) * 32)
    root_message = signed_message(encode_root_message(root), ALLOW_DOMAIN)
    backend = DomainBackend()
    assert backend.verify(_vk(1), stamp_message, _sig(), STAMP_DOMAIN) is True
    assert backend.verify(_vk(1), stamp_message, _sig(), ALLOW_DOMAIN) is False
    assert backend.verify(_vk(1), root_message, _sig(), ALLOW_DOMAIN) is True
    assert backend.verify(_vk(1), root_message, _sig(), STAMP_DOMAIN) is False


def test_transport_caps_and_mldsa_line_fits():
    body = encode_stamp_body(sample_stamp())
    chosen = choose_transport(body, _sig())
    assert chosen["kind"] == "framed"
    assert chosen["size"] <= FRAMED_LINE_CAP
    parsed_body, parsed_sig = parse_stamp_line(chosen["line"])
    assert parsed_body == body
    assert parsed_sig == _sig()
    assert FRAMED_LINE_CAP == 14865
    assert BLOCK_BODY_CAP == 947092
    with pytest.raises(StampRejected) as caught:
        choose_transport(body, b"\x01" * 49856)
    assert caught.value.code == "algorithm_refused"
    oversized = choose_transport(b"\x11" * 4000, _sig())
    assert oversized["kind"] == "block"
    assert oversized["size"] <= BLOCK_BODY_CAP
    with pytest.raises(StampRejected) as caught:
        choose_transport(b"\x11" * BLOCK_BODY_CAP, _sig())
    assert caught.value.code == "payload_too_large"
    with pytest.raises(StampRejected) as caught:
        parse_stamp_line("STAMP " + ("aa" * 8000) + " " + ("bb" * ML_DSA_87_SIG_LEN))
    assert caught.value.code == "line_too_large"


def test_defer_retries_on_the_open_socket_and_is_not_stored():
    body = encode_stamp_body(sample_stamp())
    line = choose_transport(body, _sig())["line"]
    socket = ScriptedSocket(["DEFER", "TIP 12 ab cd 1", "ACCEPT"])
    session = SubmitSession(socket)
    outcome = session.submit(line)
    assert outcome["status"] == "accepted_not_stored"
    assert outcome["stored"] is False
    assert outcome["final"] is False
    assert session.stored is False
    assert session.reject_count == 0
    assert socket.sent == [line, line, line]
    assert socket.closed is False


def test_tip_is_keepalive_and_reject_does_not_reconnect():
    body = encode_stamp_body(sample_stamp())
    line = choose_transport(body, _sig())["line"]
    socket = ScriptedSocket(["TIP 9 aa bb 1", "TIP 10 aa bb 1"])
    session = SubmitSession(socket)
    outcome = session.submit(line, max_attempts=2)
    assert outcome["status"] == "not_applied"
    assert outcome["stored"] is False
    assert session.reject_count == 0
    rejecting = ScriptedSocket(["REJECT"])
    failed = SubmitSession(rejecting)
    with pytest.raises(StampRejected) as caught:
        failed.submit(line)
    assert caught.value.code == "rejected"
    assert failed.reject_count == 1
    assert rejecting.closed is False
    assert rejecting.sent == [line]


def test_block_lookup_paginates_past_forty():
    pages = block_pages(1, 95)
    assert pages == [(1, 40), (41, 40), (81, 15)]
    assert all(limit <= BLOCK_PAGE_LIMIT for _, limit in pages)
    body = encode_stamp_body(sample_stamp())
    calls = []

    def fetch(height, limit):
        calls.append((height, limit))
        blocks = []
        for offset in range(limit):
            current = height + offset
            item = {"height": current, "stamp_body": b"other", "chain_time": 1_700_000_000}
            if current == 90:
                item["stamp_body"] = body
            blocks.append(item)
        return blocks

    found = lookup_stamp_block(fetch, 1, 95, body)
    assert found["height"] == 90
    assert calls == [(1, 40), (41, 40), (81, 15)]


def test_acceptance_follows_checkpoint_not_tip_hash_or_wall_clock():
    stamp = sample_stamp()
    carrying = {"height": 20, "timestamp_ms": stamp.issued_at * 1000}
    assert chain_time_from_block(carrying) == stamp.issued_at
    with pytest.raises(StampRejected) as caught:
        accept_after_checkpoint(
            stamp,
            carrying,
            observer_height=20 + CHECKPOINT_FINALITY_BLOCKS - 1,
            observer_chain_time=stamp.issued_at,
            tip_hashes_equal=True,
        )
    assert caught.value.code == "checkpoint_not_final"
    stored = accept_after_checkpoint(
        stamp,
        carrying,
        observer_height=20 + CHECKPOINT_FINALITY_BLOCKS,
        observer_chain_time=stamp.issued_at + 10,
        tip_hashes_equal=False,
    )
    assert stored["stored"] is True
    assert stored["checkpoint_distance"] == 100
    with pytest.raises(StampRejected) as caught:
        accept_after_checkpoint(
            stamp,
            {"height": 20, "timestamp_ms": stamp.expires_at * 1000},
            observer_height=200,
            observer_chain_time=stamp.issued_at,
        )
    assert caught.value.code == "expired"


def test_heartbeat_fails_closed_on_equality_and_bounds_revocation():
    assert heartbeat_live(29, 0, 30, 100) is True
    assert heartbeat_live(30, 0, 30, 100) is False
    assert heartbeat_live(50, 40, 30, 50) is False
    assert revoked_agent_window(10, 30, 25) == 25
    assert revoked_agent_window(10, 30, 100) == 40


def test_spoke_cache_installs_a_quorum_root_and_expires():
    keys = _keys()
    stamp = sample_stamp(attestor=thyreos_address(keys[0]))
    leaves = [encode_leaf(stamp)]
    root_hash = merkle_root(leaves)
    root = AllowRoot(
        _chain(),
        84532,
        root_hash,
        3,
        stamp.issued_at + 20,
        CHECKPOINT_FINALITY_BLOCKS,
        thyreos_address(keys[0]),
    )
    sigs = [{"seat": index, "verifying_key": keys[index], "signature": _sig(index + 1)} for index in range(3)]
    cache = SpokeAllowlistCache(heartbeat_ttl=30)
    cache.install(
        root,
        sigs,
        _registry(keys),
        leaves,
        observed_checkpoint_distance=CHECKPOINT_FINALITY_BLOCKS,
        chain_time=stamp.issued_at,
        backend=RecordingBackend(),
        allow_test_double=True,
    )
    proof = merkle_proof(leaves, 0)
    cache.allows(stamp, proof, stamp.issued_at + 19)
    with pytest.raises(StampRejected) as caught:
        cache.allows(stamp, proof, stamp.issued_at + 20)
    assert caught.value.code == "heartbeat_missed"
    short = SpokeAllowlistCache()
    with pytest.raises(StampRejected) as caught:
        short.install(
            root,
            sigs,
            _registry(keys),
            leaves,
            observed_checkpoint_distance=2,
            chain_time=stamp.issued_at,
            backend=RecordingBackend(),
            allow_test_double=True,
        )
    assert caught.value.code == "checkpoint_not_final"


def test_bridge_module_does_not_read_wall_clock_or_the_demo_store():
    import cross_chain.stamp_bridge as bridge

    source = Path(bridge.__file__).read_text(encoding="utf-8")
    assert "time.time" not in source
    assert "datetime" not in source
    assert "import api" not in source
    assert "from api" not in source
    assert "stamp_api" not in source
