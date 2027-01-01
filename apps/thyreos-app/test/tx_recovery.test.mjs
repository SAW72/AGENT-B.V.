import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyTx,
  checkTxRecovery,
  isStrictNonce,
  CONFIRMATION_DEPTH,
} from "../shared/thyreos-client/txRecovery.mjs";

const TX = "ab".repeat(32);
const WALLET = "cd".repeat(32);
const CONSUMER = "ef".repeat(32);

// Exact live-node shape for an unknown or never-landing transaction.
function livePending(tx = TX, height = 3634597) {
  return {
    confirmations: 0,
    height,
    included: false,
    label: "probabilistic pending",
    tx,
  };
}

function payloadFor(wallet, nonce, commitment = "11".repeat(32)) {
  const le = Buffer.alloc(8);
  le.writeBigUInt64LE(BigInt(nonce));
  return "00".repeat(32) + wallet + commitment + "00".repeat(16) + le.toString("hex");
}

function liveIncluded(tx = TX, height = 3634597, confirmations = 1, nonce = 0) {
  return {
    confirmations,
    height,
    included: true,
    label: confirmations >= CONFIRMATION_DEPTH ? "NODE-CLAIMED FINAL" : "probabilistic pending",
    tx,
    sender: WALLET,
    payload: payloadFor(WALLET, nonce),
  };
}

function nonceOk(confirmed, pending = confirmed) {
  return { ok: true, body: { confirmed, pending } };
}

function statusError(status) {
  const err = new Error("request failed");
  err.details = { status };
  return err;
}

describe("txRecovery classifyTx", () => {
  it("returns confirmed when the live transaction is included", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: liveIncluded() },
      nonceRead: nonceOk(1),
      savedNonce: 0,
      waitedEnough: true,
    }), "confirmed");
  });

  it("does not return never_lands from the live pending shape alone", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: 0,
      waitedEnough: false,
    }), "settling");
  });

  it("returns settling while the consuming transaction has fewer than 2 confirmations", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: 0,
      waitedEnough: true,
      consumerRead: { ok: true, body: liveIncluded(CONSUMER, 3634597, 1) },
      wallet: WALLET,
    }), "settling");
  });

  it("returns never_lands only after the consuming transaction has 2 confirmations", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: 0,
      waitedEnough: false,
      consumerRead: { ok: true, body: liveIncluded(CONSUMER, 3634596, 2) },
      wallet: WALLET,
    }), "never_lands");
  });

  it("TG-8: stays settling when the consumer payload nonce is not the saved nonce", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: 0,
      waitedEnough: true,
      consumerRead: { ok: true, body: liveIncluded(CONSUMER, 3634596, 2, 1) },
      wallet: WALLET,
    }), "settling");
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: 0,
      waitedEnough: true,
      consumerRead: { ok: true, body: { ...liveIncluded(CONSUMER, 3634596, 2), payload: undefined } },
      wallet: WALLET,
    }), "settling");
  });

  it("returns unknown when the live pending shape has not passed the saved nonce", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(0, 0),
      savedNonce: 0,
      waitedEnough: true,
    }), "unknown");
  });

  it("returns unknown for an old record with no saved nonce", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: null,
      waitedEnough: true,
    }), "unknown");
  });

  it("treats HTTP 404 as a defensive not-found-now branch", () => {
    const nonceRead = nonceOk(0, 0);
    const from404 = classifyTx({
      txRead: { ok: false, status: 404 },
      nonceRead,
      savedNonce: 0,
      waitedEnough: true,
    });
    const fromLive = classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead,
      savedNonce: 0,
      waitedEnough: true,
    });
    assert.equal(from404, "unknown");
    assert.equal(fromLive, "unknown");
    assert.equal(from404, fromLive);

    const passed = nonceOk(1, 1);
    assert.equal(classifyTx({
      txRead: { ok: false, status: 404 },
      nonceRead: passed,
      savedNonce: 0,
      waitedEnough: true,
    }), "settling");
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: passed,
      savedNonce: 0,
      waitedEnough: true,
      consumerRead: { ok: true, body: liveIncluded(CONSUMER, 3634596, 2) },
      wallet: WALLET,
    }), "never_lands");
  });

  it("returns read_failed for a failed transaction or nonce read", () => {
    assert.equal(classifyTx({
      txRead: { ok: false, status: 503 },
      nonceRead: nonceOk(0, 0),
      savedNonce: 0,
      waitedEnough: true,
    }), "read_failed");
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: { ok: false, status: 503 },
      savedNonce: 0,
      waitedEnough: true,
    }), "read_failed");
  });

  it("returns read_failed for a malformed live transaction body", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: { ...livePending(), included: "false" } },
      nonceRead: nonceOk(0, 0),
      savedNonce: 0,
      waitedEnough: true,
    }), "read_failed");
    assert.equal(classifyTx({
      txRead: { ok: true, body: { confirmations: 0, height: 3634597, label: "probabilistic pending", tx: TX } },
      nonceRead: nonceOk(0, 0),
      savedNonce: 0,
      waitedEnough: true,
    }), "read_failed");
  });

  it("returns read_failed for a malformed confirmed nonce", () => {
    const txRead = { ok: true, body: livePending() };
    for (const confirmed of ["01", " 1", null, undefined, -1, 1.5, Number.NaN, true]) {
      assert.equal(classifyTx({
        txRead,
        nonceRead: { ok: true, body: { confirmed, pending: 1 } },
        savedNonce: 0,
        waitedEnough: true,
      }), "read_failed", String(confirmed));
    }
    assert.equal(classifyTx({
      txRead,
      nonceRead: { ok: true, body: { pending: 1 } },
      savedNonce: 0,
      waitedEnough: true,
    }), "read_failed");
    assert.equal(isStrictNonce("0"), true);
    assert.equal(isStrictNonce(0), true);
    assert.equal(isStrictNonce("01"), false);
  });

  it("validates the raw confirmed nonce from a client nonce read", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: {
        ok: true,
        body: { confirmed: 1, pending: 1, nonce: 1, raw: { confirmed: "01", pending: 1 } },
      },
      savedNonce: 0,
      waitedEnough: true,
    }), "read_failed");
  });
});

describe("txRecovery checkTxRecovery", () => {
  function mockClient({ txs, nonce, nonceError = null }) {
    const reads = [];
    return {
      reads,
      async getTransaction(tx) {
        reads.push(tx);
        const next = txs[tx] ?? txs[Math.min(reads.length - 1, txs.length - 1)];
        if (next instanceof Error) throw next;
        if (next && next.throwStatus) throw statusError(next.throwStatus);
        return next;
      },
      async getNonce() {
        if (nonceError) throw nonceError;
        return { confirmed: nonce.confirmed, pending: nonce.pending, nonce: nonce.pending, raw: nonce };
      },
    };
  }

  it("reads the live pending transaction again after the confirmed nonce passed", async () => {
    const client = mockClient({
      txs: [livePending(), livePending()],
      nonce: { confirmed: 1, pending: 1 },
    });
    const result = await checkTxRecovery(client, {
      wallet: WALLET,
      tx: TX,
      savedNonce: 0,
      waitedEnough: true,
    });
    assert.equal(result.state, "settling");
    assert.equal(client.reads.length, 2);
    assert.equal(result.transaction.included, false);
    assert.equal(result.transaction.label, "probabilistic pending");
  });

  it("returns never_lands after the consuming transaction has 2 confirmations", async () => {
    const client = mockClient({
      txs: {
        [TX]: livePending(),
        [CONSUMER]: liveIncluded(CONSUMER, 3634596, 2, 0),
      },
      nonce: { confirmed: 1, pending: 1 },
    });
    const result = await checkTxRecovery(client, {
      wallet: WALLET,
      tx: TX,
      savedNonce: 0,
      waitedEnough: true,
      consumerTx: CONSUMER,
    });
    assert.equal(result.state, "never_lands");
    assert.equal(client.reads.includes(CONSUMER), true);
  });

  it("treats a second live read that is included as confirmed", async () => {
    const client = mockClient({
      txs: [livePending(), liveIncluded()],
      nonce: { confirmed: 1, pending: 1 },
    });
    const result = await checkTxRecovery(client, {
      wallet: WALLET,
      tx: TX,
      savedNonce: 0,
      waitedEnough: true,
    });
    assert.equal(result.state, "confirmed");
    assert.equal(client.reads.length, 2);
  });

  it("treats a 404 the same as the live included false shape", async () => {
    const live = mockClient({
      txs: [livePending()],
      nonce: { confirmed: 0, pending: 0 },
    });
    const missing = mockClient({
      txs: [{ throwStatus: 404 }],
      nonce: { confirmed: 0, pending: 0 },
    });
    const liveResult = await checkTxRecovery(live, {
      wallet: WALLET, tx: TX, savedNonce: 0, waitedEnough: true,
    });
    const missingResult = await checkTxRecovery(missing, {
      wallet: WALLET, tx: TX, savedNonce: 0, waitedEnough: true,
    });
    assert.equal(liveResult.state, "unknown");
    assert.equal(missingResult.state, "unknown");
  });

  it("returns read_failed when the second live read fails", async () => {
    const client = mockClient({
      txs: [livePending(), { throwStatus: 503 }],
      nonce: { confirmed: 1, pending: 1 },
    });
    const result = await checkTxRecovery(client, {
      wallet: WALLET,
      tx: TX,
      savedNonce: 0,
      waitedEnough: true,
    });
    assert.equal(result.state, "read_failed");
    assert.equal(client.reads.length, 2);
  });

  it("returns read_failed for a malformed raw confirmed nonce", async () => {
    const client = mockClient({
      txs: [livePending()],
      nonce: { confirmed: "01", pending: 1 },
    });
    const result = await checkTxRecovery(client, {
      wallet: WALLET,
      tx: TX,
      savedNonce: 0,
      waitedEnough: true,
    });
    assert.equal(result.state, "read_failed");
  });
});
