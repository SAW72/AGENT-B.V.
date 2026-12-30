"""Durable Agent BV stamp store.

Reads the JSON file written by bot_registration/src/stampStore.mjs.
This class is an independent load_stamp source for stamp_v1.verify_stamp.
It is not a dict, not a demo memory store, and not defined in api.stamp_api.

load_stamp applies the stored denylist, including historical fingerprints, and
refuses a current record with record.revoked, record.denied, stamp.revoked, or
stamp.denied by raising StampRejected("denied"). History denied flags are not
treated as current revocation. load_record still returns the raw current record
so an operator can inspect a denied or denylisted bot. A corrupt stored denylist
fails closed with StampRejected("bad_store").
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


def _bot_id_of(record: dict) -> str | None:
    if not isinstance(record, dict):
        return None
    bot_id = record.get("botId")
    if bot_id:
        return str(bot_id)
    preimage = record.get("identityPreimage")
    if isinstance(preimage, dict) and preimage.get("profileId"):
        return str(preimage.get("profileId"))
    return None


def _record_sequence(record: dict) -> int:
    stamp = record.get("stamp") if isinstance(record, dict) else None
    if not isinstance(stamp, dict):
        return 0
    try:
        return int(stamp.get("sequence") or 0)
    except (TypeError, ValueError):
        return 0


def _normalize_denylist(value) -> list[str]:
    # A present denylist must be a list. JSON null is corrupt, not an empty denylist.
    if not isinstance(value, list):
        raise StampRejected("bad_store")
    seen = []
    for item in value:
        try:
            fingerprint = normalize_fingerprint(item).hex()
        except StampRejected as exc:
            raise StampRejected("bad_store") from exc
        if fingerprint not in seen:
            seen.append(fingerprint)
    return seen


def _add_fingerprint(target: set[str], value) -> None:
    if value is None or value == "":
        return
    try:
        target.add(normalize_fingerprint(value).hex())
    except StampRejected:
        return


def _record_fingerprints(record: dict) -> set[str]:
    fingerprints: set[str] = set()
    if not isinstance(record, dict):
        return fingerprints
    _add_fingerprint(fingerprints, record.get("fingerprintHash"))
    _add_fingerprint(fingerprints, record.get("fingerprint"))
    stamp = record.get("stamp") if isinstance(record.get("stamp"), dict) else {}
    _add_fingerprint(fingerprints, stamp.get("fingerprintHash"))
    _add_fingerprint(fingerprints, stamp.get("fingerprint"))
    history = record.get("history")
    if isinstance(history, list):
        for entry in history:
            if not isinstance(entry, dict):
                continue
            _add_fingerprint(fingerprints, entry.get("fingerprintHash"))
            _add_fingerprint(fingerprints, entry.get("fingerprint"))
            entry_stamp = entry.get("stamp") if isinstance(entry.get("stamp"), dict) else {}
            _add_fingerprint(fingerprints, entry_stamp.get("fingerprintHash"))
            _add_fingerprint(fingerprints, entry_stamp.get("fingerprint"))
    return fingerprints


def _record_denied(record: dict) -> bool:
    if not isinstance(record, dict):
        return False
    stamp = record.get("stamp") if isinstance(record.get("stamp"), dict) else {}
    if stamp.get("denied") in (1, True, "1"):
        return True
    if record.get("denied") in (1, True, "1"):
        return True
    if record.get("revoked") in (1, True, "1"):
        return True
    if stamp.get("revoked") in (1, True, "1"):
        return True
    return False


def _current_address(record: dict) -> str | None:
    if not isinstance(record, dict):
        return None
    value = record.get("botAddress")
    if not value:
        preimage = record.get("identityPreimage")
        if isinstance(preimage, dict):
            value = preimage.get("botAddress")
    if not value:
        return None
    return str(value).strip().lower().removeprefix("0x")


def _fingerprint_of(record: dict) -> str:
    return normalize_fingerprint(record.get("fingerprintHash") or record.get("fingerprint")).hex()


def _records_equivalent(left: dict, right: dict) -> bool:
    return (
        _fingerprint_of(left) == _fingerprint_of(right)
        and _bot_id_of(left) == _bot_id_of(right)
        and str(left.get("bodyHex") or "") == str(right.get("bodyHex") or "")
        and _record_denied(left) == _record_denied(right)
        and _current_address(left) == _current_address(right)
        and _record_sequence(left) == _record_sequence(right)
    )


def _history_entry_from_record(record: dict) -> dict:
    return {
        "sequence": _record_sequence(record),
        "commitmentHex": record.get("commitmentHex"),
        "txHash": record.get("txHash"),
        "expiresAt": (record.get("stamp") or {}).get("expiresAt")
        if isinstance(record.get("stamp"), dict)
        else None,
        "denied": 1 if _record_denied(record) else 0,
        "botAddress": record.get("botAddress")
        or (
            record.get("identityPreimage", {}).get("botAddress")
            if isinstance(record.get("identityPreimage"), dict)
            else None
        ),
        "fingerprintHash": record.get("fingerprintHash"),
    }


def _history_entry_key(entry: dict) -> str:
    return json.dumps(
        {
            "sequence": entry.get("sequence"),
            "fingerprintHash": entry.get("fingerprintHash"),
            "botAddress": entry.get("botAddress"),
            "commitmentHex": entry.get("commitmentHex"),
            "txHash": entry.get("txHash"),
            "action": entry.get("action"),
            "at": entry.get("at"),
            "priorSequence": entry.get("priorSequence"),
        },
        sort_keys=True,
        separators=(",", ":"),
    )


def _merge_history(winner: dict, records: list[dict]) -> list:
    merged = []
    seen = set()

    def add(entry) -> None:
        if not isinstance(entry, dict):
            return
        key = _history_entry_key(entry)
        if key in seen:
            return
        seen.add(key)
        merged.append(entry)

    for record in records:
        history = record.get("history")
        if isinstance(history, list):
            for entry in history:
                add(entry)
    for record in records:
        if _records_equivalent(record, winner):
            continue
        add(_history_entry_from_record(record))
    return merged


def _select_current_record(records: list[dict]) -> dict:
    max_sequence = max(_record_sequence(record) for record in records)
    latest = [record for record in records if _record_sequence(record) == max_sequence]
    distinct = []
    for record in latest:
        if not any(_records_equivalent(item, record) for item in distinct):
            distinct.append(record)
    if len(distinct) != 1:
        raise StampRejected("bad_store")
    return distinct[0]


def consolidate_stamp_records(records: list[dict]) -> list[dict]:
    groups: dict[str, list[dict]] = {}
    ungrouped: list[dict] = []
    for record in records:
        bot_id = _bot_id_of(record)
        if not bot_id:
            ungrouped.append(record)
            continue
        groups.setdefault(bot_id, []).append(record)
    consolidated: list[dict] = []
    for group in groups.values():
        winner = dict(_select_current_record(group))
        winner["history"] = _merge_history(winner, group)
        consolidated.append(winner)
    fingerprints = {_fingerprint_of(record) for record in consolidated}
    for record in ungrouped:
        fingerprint = _fingerprint_of(record)
        if fingerprint in fingerprints:
            raise StampRejected("bad_store")
        fingerprints.add(fingerprint)
        consolidated.append(record)
    return consolidated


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
            collected = []
            for record in data:
                _assert_verify_only_tree(record)
                collected.append(record)
            records = {_fingerprint_of(record): record for record in consolidate_stamp_records(collected)}
            return {"version": 1, "records": records, "denylist": []}
        if not isinstance(data, dict):
            raise StampRejected("bad_store")
        if "records" not in data:
            raise StampRejected("bad_store")
        denylist = _normalize_denylist(data["denylist"]) if "denylist" in data else []
        records = data["records"]
        if isinstance(records, list):
            collected = []
            for record in records:
                _assert_verify_only_tree(record)
                collected.append(record)
        elif isinstance(records, dict):
            collected = []
            for record in records.values():
                _assert_verify_only_tree(record)
                collected.append(record)
        else:
            raise StampRejected("bad_store")
        mapped = {_fingerprint_of(record): record for record in consolidate_stamp_records(collected)}
        return {"version": data.get("version", 1), "records": mapped, "denylist": denylist}

    def _record_for(self, fingerprint) -> tuple[dict | None, list[str]]:
        key = normalize_fingerprint(fingerprint).hex()
        state = self._read_state()
        record = state["records"].get(key)
        if record is None:
            return None, state.get("denylist") or []
        _assert_verify_only_tree(record)
        if _fingerprint_of(record) != key:
            return None, state.get("denylist") or []
        return record, state.get("denylist") or []

    def load_stamp(self, fingerprint: bytes | str):
        record, denylist = self._record_for(fingerprint)
        if record is None:
            return None
        if _record_denied(record) or _record_fingerprints(record).intersection(denylist):
            raise StampRejected("denied")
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
        record, _denylist = self._record_for(fingerprint)
        return record
