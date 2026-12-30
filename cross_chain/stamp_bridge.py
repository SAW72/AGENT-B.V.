"""Hub-and-spoke stamp bridge for stamp v1.

Thyreos is the hub. It holds agent identity, the trust stamp, and the denylist.
Base Sepolia is a spoke that caches an allowlist root. A software stamp produced
on Base is not a source of truth.

This module does not open a socket, does not read wall clock time, and does not
submit a transaction. Callers pass chain time from the carrying block or from
the independent checkpoint observer.
"""

from __future__ import annotations

from cross_chain.stamp_v1 import (
    ALLOW_DOMAIN,
    CHECKPOINT_FINALITY_BLOCKS,
    ML_DSA_87_SIG_LEN,
    ML_DSA_87_VK_LEN,
    STAMP_DOMAIN,
    AllowRoot,
    QuorumRegistry,
    Stamp,
    StampRejected,
    decode_stamp_body,
    encode_leaf,
    encode_stamp_body,
    require_independent_source,
    verify_allowlist_root,
    verify_proof,
    verify_stamp,
)

FRAMED_LINE_CAP = 14865
BLOCK_BODY_CAP = 947092
BLOCK_PAGE_LIMIT = 40
DEFAULT_HEARTBEAT_TTL = 30
HELD_IDLE_KEEPALIVE_SECONDS = 30


class HubStampSource:
    """Independent hub record. Not the in-memory demo store."""

    is_hub_source = True
    is_demo_memory = False

    def __init__(self, records: dict):
        if not isinstance(records, dict):
            raise StampRejected("source_required")
        self._records = records

    def load_stamp(self, fingerprint):
        return self._records.get(bytes(fingerprint))


class BaseSoftwareStampSource:
    """A Base spoke cache or software scorer. Never a source of truth."""

    is_hub_source = False
    spoke_software_stamp = True

    def load_stamp(self, fingerprint):
        raise StampRejected("spoke_stamp_not_source")


def require_hub_source(source) -> None:
    require_independent_source(source)
    if getattr(source, "spoke_software_stamp", False) or getattr(source, "is_hub_source", False) is not True:
        raise StampRejected("spoke_stamp_not_source")


def _chain_time(value: int, name: str = "chain_time") -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise StampRejected(f"bad_{name}")
    return value


def chain_time_from_block(block: dict) -> int:
    """Stamp times are unix seconds. A Thyreos block timestamp is milliseconds."""
    if not isinstance(block, dict):
        raise StampRejected("chain_time_required")
    if "chain_time" in block:
        return _chain_time(block["chain_time"])
    if "timestamp_ms" in block:
        stamp_ms = block["timestamp_ms"]
        if isinstance(stamp_ms, bool) or not isinstance(stamp_ms, int) or stamp_ms < 0:
            raise StampRejected("bad_chain_time")
        return stamp_ms // 1000
    raise StampRejected("chain_time_required")


def heartbeat_live(chain_time: int, heartbeat_at: int, ttl: int, root_expires_at: int) -> bool:
    now = _chain_time(chain_time)
    started = _chain_time(heartbeat_at, "heartbeat_at")
    expires = _chain_time(root_expires_at, "root_expires_at")
    if isinstance(ttl, bool) or not isinstance(ttl, int) or ttl < 1:
        raise StampRejected("bad_heartbeat_ttl")
    return now < started + ttl and now < expires


def revoked_agent_window(heartbeat_at: int, ttl: int, root_expires_at: int) -> int:
    """Latest chain time at which a spoke may still serve a now-revoked agent."""
    started = _chain_time(heartbeat_at, "heartbeat_at")
    expires = _chain_time(root_expires_at, "root_expires_at")
    if isinstance(ttl, bool) or not isinstance(ttl, int) or ttl < 1:
        raise StampRejected("bad_heartbeat_ttl")
    return min(started + ttl, expires)


def block_pages(start_height: int, end_height: int) -> list[tuple[int, int]]:
    if isinstance(start_height, bool) or not isinstance(start_height, int) or start_height < 0:
        raise StampRejected("bad_range")
    if isinstance(end_height, bool) or not isinstance(end_height, int) or end_height < start_height:
        raise StampRejected("bad_range")
    pages = []
    height = start_height
    while height <= end_height:
        limit = min(BLOCK_PAGE_LIMIT, end_height - height + 1)
        pages.append((height, limit))
        height += limit
    return pages


def choose_transport(body: bytes, signature: bytes) -> dict:
    if not isinstance(body, (bytes, bytearray)) or not body:
        raise StampRejected("bad_body")
    if not isinstance(signature, (bytes, bytearray)) or len(signature) != ML_DSA_87_SIG_LEN:
        raise StampRejected("algorithm_refused")
    raw_body = bytes(body)
    raw_sig = bytes(signature)
    line = f"STAMP {raw_body.hex()} {raw_sig.hex()}"
    framed = line.encode("ascii")
    if len(framed) <= FRAMED_LINE_CAP:
        return {"kind": "framed", "line": line, "size": len(framed)}
    payload = raw_body + raw_sig
    if len(payload) > BLOCK_BODY_CAP:
        raise StampRejected("payload_too_large")
    return {"kind": "block", "payload": payload, "size": len(payload)}


def parse_stamp_line(line: str) -> tuple[bytes, bytes]:
    if not isinstance(line, str):
        raise StampRejected("bad_line")
    encoded = line.encode("ascii")
    if len(encoded) > FRAMED_LINE_CAP:
        raise StampRejected("line_too_large")
    parts = line.split(" ")
    if len(parts) != 3 or parts[0] != "STAMP":
        raise StampRejected("bad_line")
    try:
        body = bytes.fromhex(parts[1])
        signature = bytes.fromhex(parts[2])
    except ValueError as exc:
        raise StampRejected("bad_line") from exc
    if len(signature) != ML_DSA_87_SIG_LEN:
        raise StampRejected("algorithm_refused")
    decode_stamp_body(body)
    return body, signature


class SubmitSession:
    """One open socket. DEFER and TIP retry here. REJECT does not reconnect."""

    def __init__(self, socket):
        send = getattr(socket, "send_line", None)
        if not callable(send):
            raise StampRejected("socket_required")
        self.socket = socket
        self.reject_count = 0
        self.stored = False

    def submit(self, line: str, max_attempts: int = 8) -> dict:
        if self.stored:
            raise StampRejected("already_stored")
        if isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or max_attempts < 1:
            raise StampRejected("bad_attempts")
        parse_stamp_line(line)
        retries = 0
        for _ in range(max_attempts):
            reply = self.socket.send_line(line)
            if not isinstance(reply, str) or not reply:
                raise StampRejected("bad_reply")
            kind = reply.split(" ", 1)[0]
            if kind == "DEFER":
                retries += 1
                continue
            if kind == "TIP":
                retries += 1
                continue
            if kind == "ACCEPT":
                return {
                    "status": "accepted_not_stored",
                    "stored": False,
                    "retries": retries,
                    "final": False,
                }
            if kind == "REJECT":
                self.reject_count += 1
                raise StampRejected("rejected")
            raise StampRejected("bad_reply")
        return {
            "status": "not_applied",
            "stored": False,
            "retries": retries,
            "final": False,
        }


def lookup_stamp_block(fetch_blocks, start_height: int, end_height: int, body: bytes) -> dict:
    if not callable(fetch_blocks):
        raise StampRejected("lookup_required")
    needle = bytes(body)
    for height, limit in block_pages(start_height, end_height):
        page = fetch_blocks(height, limit)
        if not isinstance(page, list) or len(page) > BLOCK_PAGE_LIMIT:
            raise StampRejected("bad_page")
        for block in page:
            if not isinstance(block, dict):
                raise StampRejected("bad_page")
            payload = block.get("stamp_body")
            if payload == needle:
                return block
    raise StampRejected("stamp_not_found")


def observer_distance(carrying_height: int, observer_height: int) -> int:
    if isinstance(carrying_height, bool) or not isinstance(carrying_height, int) or carrying_height < 0:
        raise StampRejected("bad_height")
    if isinstance(observer_height, bool) or not isinstance(observer_height, int) or observer_height < carrying_height:
        raise StampRejected("bad_height")
    return observer_height - carrying_height


def accept_after_checkpoint(
    stamp: Stamp,
    carrying_block: dict,
    *,
    observer_height: int,
    observer_chain_time: int,
    tip_hashes_equal: bool | None = None,
) -> dict:
    """Finality is the 100-block observer checkpoint. Tip-hash equality is ignored."""
    del tip_hashes_equal
    carrying_time = chain_time_from_block(carrying_block)
    observer_time = _chain_time(observer_chain_time, "observer_chain_time")
    if not (stamp.issued_at <= carrying_time < stamp.expires_at):
        raise StampRejected("expired")
    if not (stamp.issued_at <= observer_time < stamp.expires_at):
        raise StampRejected("expired")
    height = carrying_block.get("height")
    distance = observer_distance(height, observer_height)
    if distance < CHECKPOINT_FINALITY_BLOCKS:
        raise StampRejected("checkpoint_not_final")
    return {
        "status": "stored",
        "stored": True,
        "checkpoint_distance": distance,
        "chain_time": carrying_time,
    }


class SpokeAllowlistCache:
    """Base Sepolia cache of a hub allowlist root. Fails closed."""

    def __init__(self, heartbeat_ttl: int = DEFAULT_HEARTBEAT_TTL):
        if isinstance(heartbeat_ttl, bool) or not isinstance(heartbeat_ttl, int) or heartbeat_ttl < 1:
            raise StampRejected("bad_heartbeat_ttl")
        self.heartbeat_ttl = heartbeat_ttl
        self.root: AllowRoot | None = None
        self.heartbeat_at: int | None = None
        self.leaves: list[bytes] | None = None

    def install(
        self,
        root: AllowRoot,
        signatures: list[dict],
        registry: QuorumRegistry,
        leaves: list[bytes],
        *,
        observed_checkpoint_distance: int,
        chain_time: int,
        backend,
        allow_test_double: bool = False,
    ) -> None:
        now = _chain_time(chain_time)
        verify_allowlist_root(
            root,
            signatures,
            registry,
            observed_checkpoint_distance=observed_checkpoint_distance,
            now=now,
            backend=backend,
            allow_test_double=allow_test_double,
        )
        if not heartbeat_live(now, now, self.heartbeat_ttl, root.root_expires_at):
            raise StampRejected("heartbeat_missed")
        self.root = root
        self.heartbeat_at = now
        self.leaves = list(leaves)

    def live(self, chain_time: int) -> bool:
        if self.root is None or self.heartbeat_at is None:
            return False
        return heartbeat_live(chain_time, self.heartbeat_at, self.heartbeat_ttl, self.root.root_expires_at)

    def allows(self, stamp: Stamp, proof: list[bytes], chain_time: int) -> None:
        if not self.live(chain_time):
            raise StampRejected("heartbeat_missed")
        if stamp.denied != 0:
            raise StampRejected("denied")
        leaf = encode_leaf(stamp)
        if self.root is None or not verify_proof(leaf, proof, self.root.merkle_root):
            raise StampRejected("not_allowed")


def verify_hub_stamp(
    stamp: Stamp,
    verifying_key: bytes,
    signature: bytes,
    *,
    source,
    denylist,
    chain_time: int,
    backend,
    registry: QuorumRegistry,
    allow_test_double: bool = False,
) -> None:
    require_hub_source(source)
    if not isinstance(verifying_key, (bytes, bytearray)) or len(verifying_key) != ML_DSA_87_VK_LEN:
        raise StampRejected("bad_verifying_key")
    verify_stamp(
        stamp,
        verifying_key,
        signature,
        source=source,
        denylist=denylist,
        now=_chain_time(chain_time),
        backend=backend,
        registry=registry,
        allow_test_double=allow_test_double,
    )


def domains_are_distinct() -> bool:
    return STAMP_DOMAIN != ALLOW_DOMAIN and STAMP_DOMAIN == b"abv/stamp/v1" and ALLOW_DOMAIN == b"abv/allowroot/v1"
