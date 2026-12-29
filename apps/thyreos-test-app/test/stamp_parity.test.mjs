import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildAgentBvStamp,
  decodeStampBody,
  encodeStampBody,
  normalizeFingerprint,
  stampCommitmentHex,
  thyreosAddress,
} from "../src/agentBvStamp.mjs";
import { bytesToHex, hexToBytes } from "../shared/thyreos-client/wallet.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appRoot, "../..");
const vendorRoot = path.join(appRoot, "vendor");
const repoStampDir = path.join(repoRoot, "cross_chain");

function python(script, payload, pythonPath = vendorRoot) {
  const result = spawnSync("python3", ["-c", script], {
    cwd: pythonPath,
    encoding: "utf8",
    input: payload ? JSON.stringify(payload) : "",
    env: { ...process.env, PYTHONPATH: pythonPath },
  });
  if (result.status !== 0) {
    throw new Error(`python3 failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

const PY_ENCODE = `
import hashlib, json, sys
from stamp_v1 import Stamp, Erc8004Link, encode_stamp_body, thyreos_address, StampRejected, normalize_fingerprint

def commitment_hex(body):
    tag = b"abv/stamp/v1"
    return hashlib.sha3_256(len(tag).to_bytes(2, "little") + tag + body).hexdigest()

data = json.load(sys.stdin)
vk = bytes.fromhex(data["vk"]) if data.get("vk") else None
if data.get("mode") == "address":
    print(thyreos_address(vk).hex())
    raise SystemExit(0)
if data.get("mode") == "fingerprint":
    try:
        print(normalize_fingerprint(data["value"]).hex())
    except StampRejected as exc:
        print(json.dumps({"error": exc.code}))
    raise SystemExit(0)

link = None
if data.get("erc8004"):
    link = Erc8004Link(data["erc8004"]["agent_id"], bytes.fromhex(data["erc8004"]["registry"]))
stamp = Stamp(
    thyreos_chain_id=bytes.fromhex(data["thyreos_chain_id"]),
    source_chain_id=data["source_chain_id"],
    fingerprint_hash=bytes.fromhex(data["fingerprint_hash"]),
    bot_id=data["bot_id"],
    scoring_mode=data.get("scoring_mode", 1),
    attestation_grade=data.get("attestation_grade", 1),
    denied=data["denied"],
    issued_at=data["issued_at"],
    expires_at=data["expires_at"],
    sequence=data["sequence"],
    allowlist_epoch=data["allowlist_epoch"],
    attestor=bytes.fromhex(data["attestor"]),
    erc8004=link,
)
try:
    body = encode_stamp_body(stamp)
    print(json.dumps({"body": body.hex(), "commitment": commitment_hex(body)}))
except StampRejected as exc:
    print(json.dumps({"error": exc.code}))
`;

function baseVector(overrides = {}) {
  return {
    thyreos_chain_id: "11".repeat(32),
    source_chain_id: 84532,
    fingerprint_hash: "22".repeat(32),
    bot_id: "bot-alpha",
    scoring_mode: 1,
    attestation_grade: 1,
    denied: 0,
    issued_at: 1700000000,
    expires_at: 1700086400,
    sequence: 7,
    allowlist_epoch: 3,
    attestor: "33".repeat(32),
    erc8004: null,
    ...overrides,
  };
}

function jsStamp(vector) {
  return {
    thyreosChainId: vector.thyreos_chain_id,
    sourceChainId: vector.source_chain_id,
    fingerprintHash: vector.fingerprint_hash,
    botId: vector.bot_id,
    scoringMode: vector.scoring_mode,
    attestationGrade: vector.attestation_grade,
    denied: vector.denied,
    issuedAt: vector.issued_at,
    expiresAt: vector.expires_at,
    sequence: vector.sequence,
    allowlistEpoch: vector.allowlist_epoch,
    attestor: vector.attestor,
    erc8004: vector.erc8004
      ? { agentId: vector.erc8004.agent_id, registry: vector.erc8004.registry }
      : null,
  };
}

describe("stamp parity with stamp_v1.py", () => {
  it("matches thyreosAddress byte for byte", () => {
    const vk = "04".repeat(2592);
    const py = python(PY_ENCODE, { mode: "address", vk });
    const js = bytesToHex(thyreosAddress(hexToBytes(vk)));
    assert.equal(js, py);
  });

  const vectors = [
    ["basic", baseVector()],
    ["denied=1", baseVector({ denied: 1 })],
    ["unicode/dash bot_id", baseVector({ bot_id: "bot-café-α" })],
    [
      "with erc8004 link",
      baseVector({
        erc8004: { agent_id: 9, registry: "44".repeat(20) },
      }),
    ],
  ];

  for (const [name, vector] of vectors) {
    it(`encodes ${name} identically to Python`, () => {
      const py = JSON.parse(python(PY_ENCODE, vector));
      const body = encodeStampBody(jsStamp(vector));
      assert.equal(bytesToHex(body), py.body);
      assert.equal(stampCommitmentHex(body), py.commitment);
      const decoded = decodeStampBody(body);
      assert.equal(decoded.botId, vector.bot_id);
      if (vector.erc8004) {
        assert.equal(decoded.erc8004.agentId, vector.erc8004.agent_id);
        assert.equal(bytesToHex(decoded.erc8004.registry), vector.erc8004.registry);
      } else {
        assert.equal(decoded.erc8004, null);
      }
      if (existsSync(path.join(repoStampDir, "stamp_v1.py"))) {
        const repo = JSON.parse(python(PY_ENCODE, vector, repoStampDir));
        assert.equal(repo.body, py.body);
        assert.equal(repo.commitment, py.commitment);
      }
    });
  }

  it("matches fingerprint normalization", () => {
    const value = "0x" + "AB".repeat(32);
    const py = python(PY_ENCODE, { mode: "fingerprint", value });
    assert.equal(bytesToHex(normalizeFingerprint(value)), py);
  });

  const rejections = [
    ["bad_bot_id", baseVector({ bot_id: " bot" })],
    ["bad_fingerprint", baseVector({ fingerprint_hash: "abcd" })],
    ["bad_expiry", baseVector({ expires_at: 1700000000 })],
    ["mainnet_refused", baseVector({ source_chain_id: 1 })],
    ["mainnet_refused", baseVector({ source_chain_id: 8453 })],
    ["bad_erc8004", baseVector({ erc8004: { agent_id: 1, registry: "00".repeat(20) } })],
    ["bad_agent_id", baseVector({ erc8004: { agent_id: -1, registry: "44".repeat(20) } })],
  ];

  for (const [code, vector] of rejections) {
    it(`rejects ${code} for source ${vector.source_chain_id} bot ${JSON.stringify(vector.bot_id)}`, () => {
      const py = JSON.parse(python(PY_ENCODE, vector));
      assert.equal(py.error, code);
      assert.throws(() => encodeStampBody(jsStamp(vector)), (err) => err.code === code);
    });
  }

  it("buildAgentBvStamp returns friendly errors with machine codes", () => {
    assert.throws(
      () =>
        buildAgentBvStamp({
          botId: "",
          fingerprint: "22".repeat(32),
          sourceChainId: 84532,
          attestorHex: "33".repeat(32),
          issuedAt: 1,
          expiresAt: 2,
          sequence: 1,
          allowlistEpoch: 1,
        }),
      (err) => err.code === "bad_bot_id" && /Bot ID/.test(err.message),
    );
  });
});
