"""Durable stamp store checks, including a JS-written ML-DSA-87 stamp."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from cross_chain.stamp_store import DurableStampStore
from cross_chain.stamp_v1 import StampRejected, decode_stamp_body, verify_stamp

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "bot_registration"


def test_durable_store_is_independent_source(tmp_path):
    path = tmp_path / "store.json"
    path.write_text(json.dumps({"version": 1, "records": {}}), encoding="utf-8")
    store = DurableStampStore(path)
    assert not isinstance(store, dict)
    assert getattr(store, "is_demo_memory", False) is False
    assert store.load_stamp(bytes([0x11]) * 32) is None


def test_durable_store_refuses_missing_empty_or_corrupt_files(tmp_path):
    missing = tmp_path / "missing.json"
    with pytest.raises(StampRejected) as missing_caught:
        DurableStampStore(missing).load_stamp(bytes([0x11]) * 32)
    assert missing_caught.value.code == "bad_store"

    empty = tmp_path / "empty.json"
    empty.write_text("", encoding="utf-8")
    with pytest.raises(StampRejected) as empty_caught:
        DurableStampStore(empty).load_stamp(bytes([0x11]) * 32)
    assert empty_caught.value.code == "bad_store"
    assert empty.read_text(encoding="utf-8") == ""

    truncated = tmp_path / "truncated.json"
    truncated.write_text("{", encoding="utf-8")
    with pytest.raises(StampRejected) as truncated_caught:
        DurableStampStore(truncated).load_stamp(bytes([0x11]) * 32)
    assert truncated_caught.value.code == "bad_store"
    assert truncated.read_text(encoding="utf-8") == "{"

    shapeless = tmp_path / "shapeless.json"
    shapeless.write_text(json.dumps({"version": 1}), encoding="utf-8")
    with pytest.raises(StampRejected) as shapeless_caught:
        DurableStampStore(shapeless).load_stamp(bytes([0x11]) * 32)
    assert shapeless_caught.value.code == "bad_store"


def test_durable_store_reads_denylist_field(tmp_path):
    path = tmp_path / "store.json"
    path.write_text(
        json.dumps({"version": 1, "records": {}, "denylist": ["11" * 32]}),
        encoding="utf-8",
    )
    store = DurableStampStore(path)
    assert store.load_stamp(bytes([0x11]) * 32) is None

    corrupt = tmp_path / "corrupt-denylist.json"
    corrupt.write_text(
        json.dumps({"version": 1, "records": {}, "denylist": "nope"}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as caught:
        DurableStampStore(corrupt).load_stamp(bytes([0x11]) * 32)
    assert caught.value.code == "bad_store"


def test_refuses_secret_fields(tmp_path):
    path = tmp_path / "store.json"
    path.write_text(
        json.dumps({"version": 1, "records": {}, "secret_key": "nope"}),
        encoding="utf-8",
    )
    store = DurableStampStore(path)
    with pytest.raises(StampRejected) as caught:
        store.load_stamp(bytes([0x11]) * 32)
    assert caught.value.code == "signing_key_refused"


class NodeBackend:
    algorithm = "ML-DSA-87"

    def verify(self, verifying_key, message, signature, context):
        payload = {
            "vk": verifying_key.hex(),
            "message": message.hex(),
            "signature": signature.hex(),
            "context": context.decode(),
        }
        result = subprocess.run(
            [
                "node",
                "--import",
                str(APP / "test" / "register-noble.mjs"),
                str(APP / "test" / "mldsa_verify_cli.mjs"),
            ],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            cwd=str(APP),
        )
        if result.returncode != 0:
            raise RuntimeError(result.stderr)
        return result.stdout.strip() == "true"


def test_js_written_stamp_verifies_with_python(tmp_path):
    node_modules = APP / "node_modules" / "@noble" / "post-quantum"
    if not node_modules.exists():
        pytest.skip("bot_registration npm install is required for the cross-language check")
    store_path = tmp_path / "store.json"
    writer = r"""
import { createFileStampStore } from "./src/stampFileStore.mjs";
import { issueBotStamps } from "./src/botBatchIssuer.mjs";
import { createThrowawayWallet, wipeWallet } from "./shared/thyreos-client/wallet.mjs";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

const storePath = process.argv[1];
const bot = createThrowawayWallet();
const attestor = createThrowawayWallet();
const store = createFileStampStore(storePath);
const txs = new Map();
const summary = await issueBotStamps({
  registrations: [{
    profileId: "synth-bot-py",
    name: "Synthetic synth-bot-py",
    chainId: 84532,
    to: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
    from: "0x1111111111111111111111111111111111111111",
    value: "0",
    dryRun: { call: {} },
  }],
  baseAgentIds: { "synth-bot-py": 41 },
  botVerifyingKeys: { "synth-bot-py": bot.publicKeyHex },
  attestorVerifyingKeyHex: attestor.publicKeyHex,
  signStamp: async (message, contextLabel) => ml_dsa87.sign(message, attestor.secretKey, { context: new TextEncoder().encode(contextLabel) }),
  anchorSubmitter: {
    async submitZeroAmountAnchor({ commitmentHex }) {
      const tx = "cd".repeat(32);
      txs.set(tx, { tx, included: true, commitment: commitmentHex });
      return { tx };
    },
    async getTransaction(txHash) {
      return txs.get(txHash) || { included: false };
    },
  },
  store,
  now: 1800000000,
});
wipeWallet(bot);
wipeWallet(attestor);
if (summary.counts.issued !== 1) {
  console.error(JSON.stringify(summary));
  process.exit(1);
}
process.stdout.write(summary.results[0].fingerprintHash);
"""
    written = subprocess.run(
        [
            "node",
            "--import",
            str(APP / "test" / "register-noble.mjs"),
            "--input-type=module",
            "-e",
            writer,
            str(store_path),
        ],
        cwd=str(APP),
        text=True,
        capture_output=True,
    )
    assert written.returncode == 0, written.stderr
    fingerprint = written.stdout.strip()
    store = DurableStampStore(store_path)
    loaded = store.load_stamp(fingerprint)
    assert loaded is not None
    stamp = decode_stamp_body(loaded["body"])
    record = store.load_record(fingerprint)
    verify_stamp(
        stamp,
        bytes.fromhex(record["attestorVerifyingKeyHex"]),
        bytes.fromhex(record["signatureHex"]),
        source=store,
        denylist=[],
        now=stamp.issued_at,
        backend=NodeBackend(),
    )


def _legacy_record(*, bot_id, fingerprint, sequence, body, address, history=None, denied=0):
    return {
        "botId": bot_id,
        "botAddress": address,
        "fingerprintHash": fingerprint,
        "identityPreimage": {
            "profileId": bot_id,
            "botAddress": address,
            "erc8004AgentId": "11",
            "erc8004Registry": "8004a818bfb912233c491871b3d84c89a494bd9e",
            "sourceChainId": 84532,
        },
        "stamp": {
            "fingerprintHash": fingerprint,
            "botId": bot_id,
            "denied": denied,
            "sequence": sequence,
            "issuedAt": 1700000000,
            "expiresAt": 1702592000,
        },
        "bodyHex": body,
        "history": history or [],
        "denied": denied,
    }


def test_python_reader_refuses_superseded_fingerprint_and_resolves_duplicates(tmp_path):
    old_fp = "11" * 32
    new_fp = "22" * 32
    path = tmp_path / "dup.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "records": {
                    old_fp: _legacy_record(
                        bot_id="synth-bot-dup",
                        fingerprint=old_fp,
                        sequence=1,
                        body="aa" * 40,
                        address="33" * 32,
                    ),
                    new_fp: _legacy_record(
                        bot_id="synth-bot-dup",
                        fingerprint=new_fp,
                        sequence=2,
                        body="bb" * 40,
                        address="44" * 32,
                    ),
                },
                "denylist": [],
            }
        ),
        encoding="utf-8",
    )
    store = DurableStampStore(path)
    assert store.load_stamp(old_fp) is None
    loaded = store.load_stamp(new_fp)
    assert loaded is not None
    assert loaded["body"] == bytes.fromhex("bb" * 40)
    record = store.load_record(new_fp)
    history_fps = {entry.get("fingerprintHash") for entry in record.get("history") or []}
    assert old_fp in history_fps


def test_python_load_stamp_applies_denylist_and_revocation(tmp_path):
    fingerprint = "11" * 32
    history_fp = "22" * 32
    record = _legacy_record(
        bot_id="synth-bot-deny-py",
        fingerprint=fingerprint,
        sequence=2,
        body="aa" * 40,
        address="33" * 32,
        history=[{"fingerprintHash": history_fp, "denied": 1, "botAddress": "33" * 32}],
    )

    denied_path = tmp_path / "denied.json"
    denied_record = dict(record)
    denied_record["revoked"] = True
    denied_path.write_text(
        json.dumps({"version": 1, "records": {fingerprint: denied_record}, "denylist": []}),
        encoding="utf-8",
    )
    denied_store = DurableStampStore(denied_path)
    with pytest.raises(StampRejected) as denied_caught:
        denied_store.load_stamp(fingerprint)
    assert denied_caught.value.code == "denied"
    assert denied_store.load_record(fingerprint)["revoked"] is True

    stamp_revoked = dict(record)
    stamp_revoked["stamp"] = dict(record["stamp"])
    stamp_revoked["stamp"]["revoked"] = 1
    stamp_revoked["denied"] = 0
    stamp_revoked["stamp"]["denied"] = 0
    revoked_path = tmp_path / "stamp-revoked.json"
    revoked_path.write_text(
        json.dumps({"version": 1, "records": {fingerprint: stamp_revoked}, "denylist": []}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as stamp_caught:
        DurableStampStore(revoked_path).load_stamp(fingerprint)
    assert stamp_caught.value.code == "denied"

    record_denied = dict(record)
    record_denied["denied"] = 1
    record_denied["stamp"] = dict(record["stamp"])
    record_denied["stamp"]["denied"] = 0
    record_denied_path = tmp_path / "record-denied.json"
    record_denied_path.write_text(
        json.dumps({"version": 1, "records": {fingerprint: record_denied}, "denylist": []}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as record_caught:
        DurableStampStore(record_denied_path).load_stamp(fingerprint)
    assert record_caught.value.code == "denied"

    listed_path = tmp_path / "denylist.json"
    listed_path.write_text(
        json.dumps({"version": 1, "records": {fingerprint: record}, "denylist": [fingerprint]}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as listed_caught:
        DurableStampStore(listed_path).load_stamp(fingerprint)
    assert listed_caught.value.code == "denied"

    history_path = tmp_path / "history-denylist.json"
    history_record = dict(record)
    history_record["denied"] = 0
    history_record["stamp"] = dict(record["stamp"])
    history_record["stamp"]["denied"] = 0
    history_path.write_text(
        json.dumps({"version": 1, "records": {fingerprint: history_record}, "denylist": [history_fp]}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as history_caught:
        DurableStampStore(history_path).load_stamp(fingerprint)
    assert history_caught.value.code == "denied"

    reinstated_path = tmp_path / "reinstated.json"
    reinstated_path.write_text(
        json.dumps({"version": 1, "records": {fingerprint: history_record}, "denylist": []}),
        encoding="utf-8",
    )
    loaded = DurableStampStore(reinstated_path).load_stamp(fingerprint)
    assert loaded is not None

    corrupt = tmp_path / "corrupt-denylist-entry.json"
    corrupt.write_text(
        json.dumps({"version": 1, "records": {fingerprint: history_record}, "denylist": ["nope"]}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as corrupt_caught:
        DurableStampStore(corrupt).load_stamp(fingerprint)
    assert corrupt_caught.value.code == "bad_store"


def test_python_reader_fails_closed_on_ambiguous_duplicates(tmp_path):
    left_fp = "11" * 32
    right_fp = "22" * 32
    path = tmp_path / "ambig.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "records": {
                    left_fp: _legacy_record(
                        bot_id="synth-bot-ambig",
                        fingerprint=left_fp,
                        sequence=2,
                        body="aa" * 40,
                        address="33" * 32,
                    ),
                    right_fp: _legacy_record(
                        bot_id="synth-bot-ambig",
                        fingerprint=right_fp,
                        sequence=2,
                        body="bb" * 40,
                        address="44" * 32,
                    ),
                },
            }
        ),
        encoding="utf-8",
    )
    store = DurableStampStore(path)
    with pytest.raises(StampRejected) as caught:
        store.load_stamp(right_fp)
    assert caught.value.code == "bad_store"


def test_python_reader_refuses_present_null_denylist(tmp_path):
    null_path = tmp_path / "null-denylist.json"
    null_path.write_text(
        json.dumps({"version": 1, "records": {}, "denylist": None}),
        encoding="utf-8",
    )
    with pytest.raises(StampRejected) as caught:
        DurableStampStore(null_path).load_stamp(bytes([0x11]) * 32)
    assert caught.value.code == "bad_store"

    missing_path = tmp_path / "missing-denylist.json"
    missing_path.write_text(
        json.dumps({"version": 1, "records": {}}),
        encoding="utf-8",
    )
    assert DurableStampStore(missing_path).load_stamp(bytes([0x11]) * 32) is None
