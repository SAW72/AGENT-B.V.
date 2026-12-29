"""Durable Agent BV stamp store.

Reads the JSON file written by bot_registration/src/stampStore.mjs.
This class is an independent load_stamp source for stamp_v1.verify_stamp.
It is not a dict, not a demo memory store, and not defined in api.stamp_api.
"""

from __future__ import annotations

import json
from pathlib import Path

from cross_chain.stamp_v1 import StampRejected, assert_verify_only, normalize_fingerprint


def _assert_verify_only_tree(value) -> None:
    if isinstance(value, dict):
        assert_verify_only(value)
        for item in value.values():
            _assert_verify_only_tree(item)
    elif isinstance(value, list):
        for item in value:
            _assert_verify_only_tree(item)


class DurableStampStore:
    """File-backed stamp store. load_stamp is the verify_stamp source API."""

    def __init__(self, path):
        self.path = Path(path)

    def _read_state(self) -> dict:
        if not self.path.exists():
            raise StampRejected("bad_store")
        raw = self.path.read_text(encoding="utf-8")
        if not raw.strip():
            raise StampRejected("bad_store")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise StampRejected("bad_store") from exc
        _assert_verify_only_tree(data)
        if isinstance(data, list):
            records = {}
            for record in data:
                _assert_verify_only_tree(record)
                fingerprint = normalize_fingerprint(record["fingerprintHash"]).hex()
                records[fingerprint] = record
            return {"version": 1, "records": records}
        if not isinstance(data, dict):
            raise StampRejected("bad_store")
        if "records" not in data:
            raise StampRejected("bad_store")
        # Extra top-level fields such as denylist are ignored for load_stamp.
        # A present denylist must still be a list so a corrupt value is refused.
        if "denylist" in data and not isinstance(data["denylist"], list):
            raise StampRejected("bad_store")
        records = data["records"]
        if isinstance(records, list):
            mapped = {}
            for record in records:
                _assert_verify_only_tree(record)
                fingerprint = normalize_fingerprint(record["fingerprintHash"]).hex()
                mapped[fingerprint] = record
            records = mapped
        if not isinstance(records, dict):
            raise StampRejected("bad_store")
        return {"version": data.get("version", 1), "records": records}

    def _record_for(self, fingerprint) -> dict | None:
        key = normalize_fingerprint(fingerprint).hex()
        state = self._read_state()
        record = state["records"].get(key)
        if record is None:
            for item in state["records"].values():
                try:
                    if normalize_fingerprint(item.get("fingerprintHash")).hex() == key:
                        record = item
                        break
                except (StampRejected, AttributeError, TypeError):
                    continue
        if record is None:
            return None
        _assert_verify_only_tree(record)
        return record

    def load_stamp(self, fingerprint: bytes | str):
        record = self._record_for(fingerprint)
        if record is None:
            return None
        body_hex = record.get("bodyHex")
        if not isinstance(body_hex, str) or not body_hex:
            raise StampRejected("source_mismatch")
        return {
            "body": bytes.fromhex(body_hex),
            "prior_sequence": record.get("priorSequence"),
            "tx_hash": record.get("txHash"),
            "commitment_hex": record.get("commitmentHex"),
        }

    def load_record(self, fingerprint: bytes | str):
        return self._record_for(fingerprint)
