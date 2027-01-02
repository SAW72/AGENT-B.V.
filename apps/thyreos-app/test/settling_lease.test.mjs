import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("../src/browserApp.mjs", import.meta.url), "utf8");
const STOP_START =
  'if (!sendLease.proceed && (sendLease.reason === "read_failed" || sendLease.reason === "changed" || sendLease.reason === "settling")) {';
const STOP_END = "if (sendLease.presence?.recovery) {";

function stopBlock() {
  const start = source.indexOf(STOP_START);
  const end = source.indexOf(STOP_END, start);
  assert.ok(start >= 0 && end > start, "settling stop block");
  return source.slice(start, end);
}

function runStop(recoveryDetails, lease) {
  const seen = [];
  const recoveryStop = (reason, tx = "") => {
    seen.push({ reason, tx });
    return Object.assign(new Error("recoveryStop:" + reason + ":" + tx), {
      recoveryStop: true,
      recoveryState: reason,
      tx,
    });
  };
  const run = new Function(
    "recoveryDetails",
    "recoveryStop",
    "lease",
    "let sendLease = lease;\n" + stopBlock() + "\nreturn sendLease;",
  );
  try {
    run(recoveryDetails, recoveryStop, lease);
    throw new Error("settling stop did not throw");
  } catch (err) {
    return { err, seen };
  }
}

describe("settling stop sendLease read order", () => {
  it("reads tx before clearing sendLease on settling, read_failed, and changed", () => {
    const block = stopBlock();
    const txAt = block.indexOf("const tx = recoveryDetails?.tx || sendLease.presence?.tx || \"\";");
    const clearAt = block.indexOf("sendLease = null;");
    const throwAt = block.indexOf("throw recoveryStop(reason, tx);");
    assert.ok(txAt >= 0, "tx is read from recoveryDetails or sendLease.presence");
    assert.ok(clearAt > txAt, "sendLease is cleared after tx is read");
    assert.ok(throwAt > clearAt, "recoveryStop uses the tx read before the clear");
  });

  it("throws recoveryStop for settling with no recoveryDetails.tx and a presence tx", () => {
    const presenceTx = "aa".repeat(32);
    const { err, seen } = runStop(null, {
      proceed: false,
      reason: "settling",
      presence: { state: "settling", tx: presenceTx },
    });
    assert.equal(err instanceof TypeError, false);
    assert.equal(err.recoveryStop, true);
    assert.equal(err.recoveryState, "settling");
    assert.equal(err.tx, presenceTx);
    assert.deepEqual(seen, [{ reason: "settling", tx: presenceTx }]);
  });

  it("throws recoveryStop for settling with no recoveryDetails.tx and no presence tx", () => {
    const { err, seen } = runStop(null, {
      proceed: false,
      reason: "settling",
    });
    assert.equal(err instanceof TypeError, false);
    assert.equal(err.recoveryStop, true);
    assert.equal(err.recoveryState, "settling");
    assert.equal(err.tx, "");
    assert.deepEqual(seen, [{ reason: "settling", tx: "" }]);
  });
});
