import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  createThrowawayWallet,
  createThyreosClient,
  buildAnchorMessage,
  signAnchor,
  signHandshake,
  verifyWithContext,
  extractCommitmentFromTxPayload,
  bytesToHex,
  hexToBytes,
  computeAnchorTxId,
  ChainMismatchError,
} from "../shared/thyreos-client/index.mjs";
import { SubmitRejectedError, TxMismatchError } from "../shared/thyreos-client/client.mjs";
import { WalletError } from "../shared/thyreos-client/wallet.mjs";

const OTHER_CHAIN = "11".repeat(32);

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

describe("shared Thyreos client", () => {
  it("creates an ML-DSA-87 wallet and signs then verifies", () => {
    const wallet = createThrowawayWallet();
    assert.equal(wallet.publicKey.length, 2592);
    assert.equal(wallet.secretKey.length, 4896);
    assert.equal(wallet.address.length, 32);
    const signed = signAnchor({
      wallet,
      chainIdHex: PINNED_CHAIN_ID,
      commitment: "ab".repeat(32),
      nonce: 0,
    });
    assert.equal(signed.signature.length, 4627);
    assert.equal(
      verifyWithContext(wallet.publicKey, signed.message, signed.signature, "l1f/anchor/v1"),
      true,
    );
    const hs = signHandshake({
      wallet,
      chainIdHex: PINNED_CHAIN_ID,
      challengeNonce: "cd".repeat(32),
    });
    assert.equal(
      ml_dsa87.verify(hs.signature, hs.message, wallet.publicKey, {
        context: new TextEncoder().encode("l1f/p2p/v1"),
      }),
      true,
    );
  });

  it("refuses to build or sign when chain id is not pinned", () => {
    const wallet = createThrowawayWallet();
    assert.throws(
      () =>
        buildAnchorMessage({
          chainIdHex: OTHER_CHAIN,
          senderAddress: wallet.address,
          commitment: "ab".repeat(32),
          nonce: 0,
        }),
      ChainMismatchError,
    );
    assert.throws(
      () =>
        signAnchor({
          wallet,
          chainIdHex: OTHER_CHAIN,
          commitment: "ab".repeat(32),
          nonce: 0,
        }),
      ChainMismatchError,
    );
    assert.throws(
      () =>
        signHandshake({
          wallet,
          chainIdHex: OTHER_CHAIN,
          challengeNonce: "cd".repeat(32),
        }),
      ChainMismatchError,
    );
  });

  it("refuses a wrong network id or chain id from getHeight", async () => {
    const client = createThyreosClient({
      apiBase: "https://example.test",
      relayBase: "https://relay.test",
      fetchImpl: async () =>
        jsonResponse({ chainId: PINNED_CHAIN_ID, networkId: 1, height: 10 }),
    });
    await assert.rejects(() => client.getHeight(), ChainMismatchError);

    const client2 = createThyreosClient({
      apiBase: "https://example.test",
      relayBase: "https://relay.test",
      fetchImpl: async () =>
        jsonResponse({ chainId: OTHER_CHAIN, networkId: PINNED_NETWORK_ID, height: 10 }),
    });
    await assert.rejects(() => client2.getHeight(), ChainMismatchError);
  });

  it("refuses submit when height pin fails before signing", async () => {
    const wallet = createThrowawayWallet();
    let signed = false;
    const original = wallet.secretKey;
    const client = createThyreosClient({
      apiBase: "https://example.test",
      relayBase: "https://relay.test",
      fetchImpl: async (url) => {
        if (String(url).includes("/v1/height")) {
          return jsonResponse({ chainId: OTHER_CHAIN, networkId: PINNED_NETWORK_ID, height: 3 });
        }
        signed = true;
        return jsonResponse({});
      },
    });
    await assert.rejects(
      () => client.submitZeroAmountAnchor({ wallet, commitmentHex: "ab".repeat(32), nonce: 0 }),
      ChainMismatchError,
    );
    assert.equal(signed, false);
    assert.equal(wallet.secretKey, original);
  });

  it("handles rejected submit, HTTP error, and tx mismatch", async () => {
    const wallet = createThrowawayWallet();
    const commitmentHex = "ab".repeat(32);

    function makeClient(anchorResponse) {
      return createThyreosClient({
        apiBase: "https://example.test",
        relayBase: "https://relay.test",
        fetchImpl: async (url, init) => {
          const href = String(url);
          if (href.endsWith("/v1/height")) {
            return jsonResponse({
              chainId: PINNED_CHAIN_ID,
              networkId: PINNED_NETWORK_ID,
              height: 99,
            });
          }
          if (href.includes("/api/thyreos/challenge")) {
            return jsonResponse({ chainId: PINNED_CHAIN_ID, challenge: "ee".repeat(32) });
          }
          if (href.includes("/api/thyreos/anchor")) {
            return anchorResponse(init);
          }
          return jsonResponse({ error: "unexpected" }, 500);
        },
      });
    }

    const rejected = makeClient(async () => jsonResponse({ ok: false, error: "REJECT auth" }, 400));
    await assert.rejects(
      () => rejected.submitZeroAmountAnchor({ wallet, commitmentHex, nonce: 0 }),
      SubmitRejectedError,
    );

    const httpErr = makeClient(async () => jsonResponse({ error: "bad gateway" }, 502));
    await assert.rejects(
      () => httpErr.submitZeroAmountAnchor({ wallet, commitmentHex, nonce: 0 }),
      SubmitRejectedError,
    );

    const mismatch = makeClient(async () => jsonResponse({ ok: true, tx: "ff".repeat(32) }));
    await assert.rejects(
      () => mismatch.submitZeroAmountAnchor({ wallet, commitmentHex, nonce: 0 }),
      TxMismatchError,
    );
  });

  it("extracts the 32-byte commitment from a 120-byte tx payload", () => {
    const payload = new Uint8Array(120);
    payload.set(hexToBytes(PINNED_CHAIN_ID), 0);
    payload.set(hexToBytes("11".repeat(32)), 32);
    payload.set(hexToBytes("22".repeat(32)), 64);
    const extracted = extractCommitmentFromTxPayload(bytesToHex(payload));
    assert.equal(bytesToHex(extracted), "22".repeat(32));
    assert.throws(() => extractCommitmentFromTxPayload("aa"), WalletError);
  });

  it("computes the live anchor tx id from the 104-byte anchor message", () => {
    const message = buildAnchorMessage({
      chainIdHex: PINNED_CHAIN_ID,
      senderAddress: "6e0f1172efc5868dbfa612350947cbda23b48b0a5952b744f4d50480fc7766c4",
      commitment: "fbf6ea407e203e566b6ced635a518e2ccd1c87cdb3200627d7aef1f54038d4dc",
      nonce: 0,
    });
    assert.equal(
      bytesToHex(computeAnchorTxId(message)),
      "bc75cc9c79e10579f1aa5a901b7781fc2678ac2c83980a94afdc4f40a2309cd8",
    );
  });
});
