import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAgentBvStamp,
  encodeStampBody,
  parseOptionalErc8004Fields,
  stampCommitmentHex,
} from "../src/agentBvStamp.mjs";
import { bytesToHex } from "../shared/thyreos-client/wallet.mjs";

const BASE = {
  botId: "bot-alpha",
  fingerprint: "22".repeat(32),
  sourceChainId: 84532,
  attestorHex: "33".repeat(32),
  issuedAt: 1700000000,
  expiresAt: 1700086400,
  sequence: 7,
  allowlistEpoch: 3,
  denied: 0,
  thyreosChainId: "11".repeat(32),
};

describe("optional ERC-8004 stamp link", () => {
  it("leaves the stamp unchanged when both fields are empty", () => {
    assert.equal(parseOptionalErc8004Fields("", "  "), null);
    const without = buildAgentBvStamp(BASE);
    const withNull = buildAgentBvStamp({ ...BASE, erc8004: null });
    assert.equal(without.commitmentHex, withNull.commitmentHex);
    assert.equal(without.bodyHex, withNull.bodyHex);
  });

  it("accepts decimal and 0x agent ids and a 20-byte registry", () => {
    const decimal = parseOptionalErc8004Fields("1", "0x1111111111111111111111111111111111111111");
    const hex = parseOptionalErc8004Fields("0x1", "1111111111111111111111111111111111111111");
    assert.deepEqual(decimal, { agentId: 1, registry: "11".repeat(20) });
    assert.deepEqual(hex, decimal);
  });

  it("changes the encoded body and commitment when the link is present", () => {
    const plain = buildAgentBvStamp(BASE);
    const linked = buildAgentBvStamp({
      ...BASE,
      erc8004: parseOptionalErc8004Fields("1", "0x1111111111111111111111111111111111111111"),
    });
    assert.notEqual(plain.bodyHex, linked.bodyHex);
    assert.notEqual(plain.commitmentHex, linked.commitmentHex);
    assert.equal(linked.body[linked.body.length - 29], 1);
    assert.equal(stampCommitmentHex(encodeStampBody(linked.stamp)), linked.commitmentHex);
    assert.equal(bytesToHex(linked.stamp.erc8004.registry), "11".repeat(20));
  });

  it("rejects a partial fill with a friendly message", () => {
    assert.throws(
      () => parseOptionalErc8004Fields("1", ""),
      (err) =>
        err.code === "bad_erc8004_partial" &&
        /Fill both the ERC-8004 agent id and the registry address/.test(err.friendly) &&
        !/StampRejected|Unexpected|parser/i.test(err.friendly),
    );
    assert.throws(
      () => parseOptionalErc8004Fields("", "0x1111111111111111111111111111111111111111"),
      (err) => err.code === "bad_erc8004_partial",
    );
  });

  it("rejects invalid agent ids and registries with friendly messages", () => {
    const cases = [
      ["-1", "11".repeat(20), "bad_agent_id"],
      ["1.5", "11".repeat(20), "bad_agent_id"],
      ["18446744073709551616", "11".repeat(20), "bad_agent_id"],
      ["abc", "11".repeat(20), "bad_agent_id"],
      ["1", "00".repeat(20), "bad_registry"],
      ["1", "11".repeat(19), "bad_registry"],
      ["1", "zz".repeat(20), "bad_registry"],
    ];
    for (const [agentId, registry, code] of cases) {
      assert.throws(
        () => parseOptionalErc8004Fields(agentId, registry),
        (err) => err.code === code && typeof err.friendly === "string" && err.friendly.length > 0,
      );
    }
  });

  it("rebuilds a linked stamp from pasted preimage JSON fields", () => {
    const linked = buildAgentBvStamp({
      ...BASE,
      erc8004: { agent_id: 9, registry: "44".repeat(20) },
    });
    const rebuilt = buildAgentBvStamp({
      botId: BASE.botId,
      fingerprint: BASE.fingerprint,
      sourceChainId: BASE.sourceChainId,
      attestorHex: BASE.attestorHex,
      issuedAt: BASE.issuedAt,
      expiresAt: BASE.expiresAt,
      sequence: BASE.sequence,
      allowlistEpoch: BASE.allowlistEpoch,
      denied: 0,
      erc8004: { agentId: 9, registry: "44".repeat(20) },
      thyreosChainId: BASE.thyreosChainId,
    });
    assert.equal(rebuilt.commitmentHex, linked.commitmentHex);
  });
});
