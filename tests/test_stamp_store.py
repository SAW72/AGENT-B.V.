"""Durable stamp store checks, including a JS-written ML-DSA-87 stamp."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from cross_chain.stamp_store import DurableStampStore
from cross_chain.stamp_v1 import StampRejected, decode_stamp_body, verify_stamp

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "apps" / "thyreos-test-app"


def test_durable_store_is_independent_source(tmp_path):
    path = tmp_path / "store.json"
    path.write_text(json.dumps({"version": 1, "records": {}}), encoding="utf-8")
    store = DurableStampStore(path)
    assert not isinstance(store, dict)
    assert getattr(store, "is_demo_memory", False) is False
    assert store.load_stamp(bytes([0x11]) * 32) is None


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
        pytest.skip("thyreos-test-app npm install is required for the cross-language check")
    store_path = tmp_path / "store.json"
    writer = r"""
import { createFileStampStore } from "./src/stampStore.mjs";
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
