import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyTx,
  checkTxRecovery,
  isStrictNonce,
} from "../shared/thyreos-client/txRecovery.mjs";

const TX = "86d1215b5b7fedb4b87ff7334d10d8f1624488d9405c6e6ab7ffd52948b03d64";
const WALLET = "6269a60c8baea3db533a7e76d337041c971c57f63ec692e9211eb557499d725b";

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

function liveIncluded(tx = TX, height = 3634597) {
  return {
    confirmations: 1,
    height,
    included: true,
    label: "probabilistic pending",
    tx,
    sender: WALLET,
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

  it("returns never_lands when the live pending shape has a passed confirmed nonce", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: nonceOk(1, 1),
      savedNonce: 0,
      waitedEnough: false,
    }), "never_lands");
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

  it("treats HTTP 404 the same as HTTP 200 included false", () => {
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
    }), "never_lands");
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: passed,
      savedNonce: 0,
      waitedEnough: true,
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
    for (const confirmed of ["1", "0", null, undefined, -1, 1.5, Number.NaN, true]) {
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
    assert.equal(isStrictNonce("0"), false);
    assert.equal(isStrictNonce(0), true);
  });

  it("validates the raw confirmed nonce from a client nonce read", () => {
    assert.equal(classifyTx({
      txRead: { ok: true, body: livePending() },
      nonceRead: {
        ok: true,
        body: { confirmed: 1, pending: 1, nonce: 1, raw: { confirmed: "1", pending: 1 } },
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
        const next = txs[Math.min(reads.length - 1, txs.length - 1)];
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
    assert.equal(result.state, "never_lands");
    assert.equal(client.reads.length, 2);
    assert.equal(result.transaction.included, false);
    assert.equal(result.transaction.label, "probabilistic pending");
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
      nonce: { confirmed: "1", pending: 1 },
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
