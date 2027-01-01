import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createThyreosClient } from "../shared/thyreos-client/client.mjs";
import { createThyreosRelayHandler } from "../shared/thyreos-client/relay.mjs";
import {
  isStrictNonce,
  nonceForWire,
  parseU64Nonce,
} from "../shared/thyreos-client/txRecovery.mjs";
import {
  createThrowawayWallet,
  signAnchor,
  signHandshake,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";
import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";

const ADDRESS = "ab".repeat(32);

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

describe("u64 nonce parsing", () => {
  it("accepts safe integers, canonical decimal strings, and BigInt values through max u64", () => {
    assert.equal(parseU64Nonce(0), 0n);
    assert.equal(parseU64Nonce("0"), 0n);
    assert.equal(parseU64Nonce(9007199254740991), 9007199254740991n);
    assert.equal(parseU64Nonce("9007199254740993"), 9007199254740993n);
    assert.equal(parseU64Nonce(9007199254740993n), 9007199254740993n);
    assert.equal(parseU64Nonce("18446744073709551615"), 18446744073709551615n);
    assert.equal(parseU64Nonce(18446744073709551615n), 18446744073709551615n);
    assert.equal(nonceForWire("9007199254740993"), "9007199254740993");
    assert.equal(nonceForWire(7), 7);
    assert.equal(isStrictNonce("0"), false);
  });

  it("rejects overflow, non-canonical strings, and unsafe JS numbers", () => {
    assert.equal(parseU64Nonce("18446744073709551616"), null);
    assert.equal(parseU64Nonce(18446744073709551616n), null);
    assert.equal(parseU64Nonce("01"), null);
    assert.equal(parseU64Nonce(" 1"), null);
    assert.equal(parseU64Nonce("-1"), null);
    assert.equal(parseU64Nonce("1.5"), null);
    assert.equal(parseU64Nonce("0x1"), null);
    assert.equal(parseU64Nonce(2 ** 53), null);
    assert.equal(parseU64Nonce(1.5), null);
    assert.equal(parseU64Nonce(-1), null);
  });

  it("reads nonces above Number.MAX_SAFE_INTEGER from getNonce as canonical decimal strings", async () => {
    const client = createThyreosClient({
      fetchImpl: async () => jsonResponse({
        confirmed: "9007199254740993",
        pending: "18446744073709551615",
      }),
    });
    const info = await client.getNonce(ADDRESS);
    assert.equal(info.confirmed, "9007199254740993");
    assert.equal(info.pending, "18446744073709551615");
    assert.equal(info.nonce, "18446744073709551615");

    const bad = createThyreosClient({
      fetchImpl: async () => jsonResponse({ confirmed: "01", pending: "01" }),
    });
    await assert.rejects(() => bad.getNonce(ADDRESS), /confirmed nonce/);
  });

  it("accepts a canonical large nonce on POST anchor and rejects non-canonical encodings", async () => {
    const wallet = createThrowawayWallet();
    try {
      const handle = createThyreosRelayHandler({
        connectTcp: async () => {
          throw new Error("tcp reached");
        },
      });
      const base = {
        publicKey: wallet.publicKeyHex,
        handshakeSignature: "22".repeat(4627),
        challengeNonce: "44".repeat(32),
        commitment: "55".repeat(32),
        anchorSignature: "33".repeat(4627),
      };
      for (const nonce of ["01", " 1", "-1", "1.5", "0x1", "18446744073709551616", 2 ** 53]) {
        const response = await handle(
          new Request("https://relay.test/api/thyreos/anchor", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...base, nonce }),
          }),
          {},
        );
        assert.equal(response.status, 400, String(nonce));
      }
      const large = await handle(
        new Request("https://relay.test/api/thyreos/anchor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...base, nonce: "9007199254740993" }),
        }),
        {},
      );
      assert.equal(large.status, 502);
      const body = await large.json();
      assert.match(String(body.error), /tcp reached/);
      const signed = signAnchor({
        wallet,
        chainIdHex: PINNED_CHAIN_ID,
        commitment: "55".repeat(32),
        nonce: "9007199254740993",
      });
      assert.equal(typeof signed.signatureHex, "string");
      const handshake = signHandshake({
        wallet,
        chainIdHex: PINNED_CHAIN_ID,
        challengeNonce: "44".repeat(32),
      });
      assert.equal(typeof handshake.signatureHex, "string");
    } finally {
      wipeWallet(wallet);
    }
  });
});
