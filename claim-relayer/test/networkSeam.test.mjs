import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHECKPOINT_FINALITY_BLOCKS,
  ML_DSA_87_SIG_LEN,
  ML_DSA_87_VK_LEN,
  createKillSwitches,
  createSignatureVerifier,
  createSubmitTransport,
  thyreosAddress,
} from "../networkSeam.mjs";

function repeat(byte, length) {
  return new Uint8Array(length).fill(byte);
}

describe("network seams", () => {
  it("matches the Thyreos address of a fixed verifying key", () => {
    const address = thyreosAddress(repeat(4, ML_DSA_87_VK_LEN));
    const hex = [...address].map((part) => part.toString(16).padStart(2, "0")).join("");
    assert.equal(hex, "f8dd8683d17c9a9f98182bd8819d3ae5914cdc435a7a22cf945082760c1a0b19");
  });

  it("keeps Base and Thyreos kill switches apart and refuses a short checkpoint", async () => {
    const switches = createKillSwitches();
    let baseCalls = 0;
    const verifier = createSignatureVerifier({
      killSwitches: switches,
      baseVerify: async () => {
        baseCalls += 1;
        return { ok: true };
      },
      mldsaVerify: async () => true,
    });
    const base = await verifier.verify("base-sepolia", {
      chainId: 84532,
      signature: repeat(1, 65),
    });
    assert.equal(base.ok, true);
    assert.equal(baseCalls, 1);
    const key = repeat(4, ML_DSA_87_VK_LEN);
    await assert.rejects(
      () => verifier.verify("thyreos", {
        verifyingKey: key,
        signature: repeat(9, ML_DSA_87_SIG_LEN),
        attestor: thyreosAddress(key),
        checkpointDistance: 2,
      }),
      (error) => error.code === "checkpoint_not_final",
    );
    assert.equal(baseCalls, 1);
    await assert.rejects(
      () => verifier.verify("base-sepolia", {
        chainId: 84532,
        signature: repeat(9, ML_DSA_87_SIG_LEN),
      }),
      (error) => error.code === "pq_signature_refused_on_base",
    );
    switches.engage("thyreos");
    await assert.rejects(
      () => verifier.verify("thyreos", {
        verifyingKey: key,
        signature: repeat(9, ML_DSA_87_SIG_LEN),
        attestor: thyreosAddress(key),
        checkpointDistance: CHECKPOINT_FINALITY_BLOCKS,
      }),
      (error) => error.code === "kill_switch",
    );
    const stillBase = await verifier.verify("base-sepolia", {
      chainId: 84532,
      signature: repeat(1, 65),
    });
    assert.equal(stillBase.ok, true);
    await assert.rejects(
      () => verifier.verify("thyreos", { seed: new Uint8Array(32) }),
      (error) => error.code === "signing_key_refused",
    );
  });

  it("submits once per network and idempotency key", async () => {
    const switches = createKillSwitches();
    const calls = [];
    const transport = createSubmitTransport({
      killSwitches: switches,
      send: async (network, payload) => {
        calls.push(network);
        return { payload };
      },
    });
    const first = await transport.submit("base-sepolia", "intent-001", { n: 1 });
    const second = await transport.submit("base-sepolia", "intent-001", { n: 1 });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.receipt.payload.n, 1);
    await transport.submit("thyreos", "intent-001", { n: 2 });
    assert.deepEqual(calls, ["base-sepolia", "thyreos"]);
    switches.engage("base-sepolia");
    await assert.rejects(
      () => transport.submit("base-sepolia", "intent-002", { n: 3 }),
      (error) => error.code === "kill_switch",
    );
    assert.equal(calls.length, 2);
  });

  it("does not accept a Thyreos signature without a backend", async () => {
    const verifier = createSignatureVerifier({ killSwitches: createKillSwitches() });
    const key = repeat(4, ML_DSA_87_VK_LEN);
    await assert.rejects(
      () => verifier.verify("thyreos", {
        verifyingKey: key,
        signature: repeat(9, ML_DSA_87_SIG_LEN),
        attestor: thyreosAddress(key),
        checkpointDistance: CHECKPOINT_FINALITY_BLOCKS,
      }),
      (error) => error.code === "bad_signature",
    );
  });
});
