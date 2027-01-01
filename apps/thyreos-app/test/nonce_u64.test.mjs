import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createThyreosClient } from "../shared/thyreos-client/client.mjs";
import {
  createThyreosRelayHandler,
  runThyreosNodeSession,
} from "../shared/thyreos-client/relay.mjs";
import { checkAnchorPresence } from "../shared/thyreos-client/anchorGuard.mjs";
import {
  checkTxRecovery,
  isStrictNonce,
  nonceForWire,
  parseU64Nonce,
} from "../shared/thyreos-client/txRecovery.mjs";
import {
  buildAnchorMessage,
  buildTransferMessage,
  bytesToHex,
  computeAnchorTxId,
  computeTransferTxId,
  createThrowawayWallet,
  signAnchor,
  signHandshake,
  signTransfer,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";
import {
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  TESTNET_TCP_HOST,
  TESTNET_TCP_PORT,
} from "../shared/thyreos-client/version.mjs";

const ADDRESS = "ab".repeat(32);
const CHALLENGE = "66".repeat(32);
const TX = "11".repeat(32);

function createMockSocket(onCommand) {
  const encoder = new TextEncoder();
  let controller;
  const readable = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  const writable = new WritableStream({
    write(chunk) {
      const text = new TextDecoder().decode(chunk);
      for (const raw of text.split("\n")) {
        const line = raw.replace(/\r$/, "");
        if (!line) continue;
        const reply = onCommand(line);
        if (reply != null) {
          const payload = String(reply).endsWith("\n") ? String(reply) : `${reply}\n`;
          controller.enqueue(encoder.encode(payload));
        }
      }
    },
  });
  return {
    readable,
    writable,
    opened: Promise.resolve({ remoteAddress: `${TESTNET_TCP_HOST}:${TESTNET_TCP_PORT}` }),
    closed: false,
    async close() {
      this.closed = true;
      try {
        controller.close();
      } catch {
        // Stream may already be closed.
      }
    },
  };
}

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
    assert.equal(isStrictNonce("0"), true);
    assert.equal(isStrictNonce(0n), true);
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

  it("keeps POST anchor disabled and carries a canonical large nonce on the session path", async () => {
    const wallet = createThrowawayWallet();
    try {
      let tcpCalls = 0;
      const handle = createThyreosRelayHandler({
        connectTcp: async () => {
          tcpCalls += 1;
          throw new Error("disabled POST anchor must not open TCP");
        },
      });
      const base = {
        publicKey: wallet.publicKeyHex,
        handshakeSignature: "22".repeat(4627),
        challengeNonce: CHALLENGE,
        commitment: "55".repeat(32),
        anchorSignature: "33".repeat(4627),
      };
      for (const nonce of ["01", " 1", "-1", "1.5", "0x1", "18446744073709551616", 2 ** 53, "9007199254740993"]) {
        const response = await handle(
          new Request("https://relay.test/api/thyreos/anchor", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...base, nonce }),
          }),
          {},
        );
        assert.equal(response.status, 400, String(nonce));
        const body = await response.json();
        assert.equal(body.code, "session_required");
      }
      assert.equal(tcpCalls, 0);

      for (const nonce of ["01", " 1", "-1", "1.5", "0x1", "18446744073709551616", 2 ** 53]) {
        const commands = [];
        const result = await runThyreosNodeSession({
          connectTcp: async () => createMockSocket((line) => {
            commands.push(line);
            if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
            if (line === "CHALLENGE") return `CHALLENGE ${CHALLENGE}`;
            throw new Error(`unexpected command ${line}`);
          }),
          sendJson: async () => {},
          waitForSubmit: async () => ({ ...base, nonce }),
        });
        assert.equal(result.ok, false, String(nonce));
        assert.equal(result.code, "bad_request");
        assert.match(String(result.error), /canonical unsigned 64-bit integer/);
        assert.equal(commands.some((line) => line.startsWith("AUTH ")), false, String(nonce));
      }

      const commands = [];
      const accepted = await runThyreosNodeSession({
        connectTcp: async () => createMockSocket((line) => {
          commands.push(line);
          if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
          if (line === "CHALLENGE") return `CHALLENGE ${CHALLENGE}`;
          if (line.startsWith("AUTH ")) return "ADMIT sess1 tok1";
          if (line.startsWith("SUBMIT ")) return `OK ${TX}`;
          return "ERR unknown";
        }),
        sendJson: async () => {},
        waitForSubmit: async () => ({ ...base, nonce: "9007199254740993" }),
      });
      assert.equal(accepted.ok, true);
      assert.equal(accepted.tx, TX);
      const submit = commands.find((line) => line.startsWith("SUBMIT "));
      assert.ok(submit);
      assert.equal(submit.trim().split(/\s+/)[3], "9007199254740993");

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
        challengeNonce: CHALLENGE,
      });
      assert.equal(typeof handshake.signatureHex, "string");
    } finally {
      wipeWallet(wallet);
    }
  });
});

const LARGE_NONCE = "9007199254740993";

function heightFetch() {
  return async (url) => {
    const href = String(url);
    if (href.endsWith("/v1/height")) {
      return jsonResponse({
        chainId: PINNED_CHAIN_ID,
        networkId: PINNED_NETWORK_ID,
        height: 99,
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  };
}

function sessionClient(onSubmit) {
  function makeSocket() {
    const listeners = { open: [], message: [], error: [], close: [] };
    const ws = {
      readyState: 0,
      addEventListener(type, fn) {
        listeners[type].push(fn);
      },
      removeEventListener(type, fn) {
        listeners[type] = listeners[type].filter((item) => item !== fn);
      },
      send(data) {
        const payload = JSON.parse(String(data));
        const result = onSubmit(payload);
        queueMicrotask(() => {
          for (const fn of listeners.message) fn({ data: JSON.stringify(result) });
        });
      },
      close() {
        ws.readyState = 3;
      },
    };
    queueMicrotask(() => {
      ws.readyState = 1;
      for (const fn of listeners.open) fn({});
      for (const fn of listeners.message) {
        fn({
          data: JSON.stringify({
            type: "challenge",
            chainId: PINNED_CHAIN_ID,
            challenge: CHALLENGE,
          }),
        });
      }
    });
    return ws;
  }
  return createThyreosClient({
    apiBase: "https://example.test",
    relayBase: "https://relay.test",
    fetchImpl: heightFetch(),
    webSocketImpl: function WebSocketMock() {
      return makeSocket();
    },
  });
}

describe("canonical u64 nonces on client submit, transfer, and recovery", () => {
  it("submits nonce 9007199254740993 on the anchor session payload without rounding", async () => {
    const wallet = createThrowawayWallet();
    const commitment = "55".repeat(32);
    try {
      const message = buildAnchorMessage({
        chainIdHex: PINNED_CHAIN_ID,
        senderAddress: wallet.address,
        commitment,
        nonce: LARGE_NONCE,
      });
      const localTxId = bytesToHex(computeAnchorTxId(message));
      let seenNonce = null;
      let beforeNonce = null;
      const client = sessionClient((payload) => {
        seenNonce = payload.nonce;
        return { type: "result", ok: true, tx: localTxId };
      });
      const submitted = await client.submitZeroAmountAnchor({
        wallet,
        commitmentHex: commitment,
        nonce: LARGE_NONCE,
        beforeSubmit: (info) => {
          beforeNonce = info.nonce;
        },
      });
      assert.equal(seenNonce, LARGE_NONCE);
      assert.notEqual(seenNonce, 9007199254740992);
      assert.equal(beforeNonce, LARGE_NONCE);
      assert.equal(submitted.nonce, LARGE_NONCE);
      const signed = signAnchor({
        wallet,
        chainIdHex: PINNED_CHAIN_ID,
        commitment,
        nonce: LARGE_NONCE,
      });
      assert.equal(typeof signed.signatureHex, "string");
    } finally {
      wipeWallet(wallet);
    }
  });

  it("submits nonce 9007199254740993 on the transfer session payload without rounding", async () => {
    const wallet = createThrowawayWallet();
    const recipient = createThrowawayWallet();
    try {
      const message = buildTransferMessage({
        chainIdHex: PINNED_CHAIN_ID,
        fromAddress: wallet.address,
        toAddress: recipient.address,
        amount: "5",
        nonce: LARGE_NONCE,
      });
      const localTxId = bytesToHex(computeTransferTxId(message));
      let seenNonce = null;
      const client = sessionClient((payload) => {
        seenNonce = payload.nonce;
        return { type: "result", ok: true, tx: localTxId };
      });
      const submitted = await client.submitTransfer({
        wallet,
        toHex: recipient.addressHex,
        amount: "5",
        nonce: LARGE_NONCE,
      });
      assert.equal(seenNonce, LARGE_NONCE);
      assert.notEqual(seenNonce, 9007199254740992);
      assert.equal(submitted.nonce, LARGE_NONCE);
      const signed = signTransfer({
        wallet,
        chainIdHex: PINNED_CHAIN_ID,
        toAddress: recipient.addressHex,
        amount: "5",
        nonce: LARGE_NONCE,
      });
      assert.equal(typeof signed.signatureHex, "string");
    } finally {
      wipeWallet(wallet);
      wipeWallet(recipient);
    }
  });

  it("classifies checkTxRecovery when the confirmed nonce is 9007199254740993", async () => {
    const tx = TX;
    const wallet = ADDRESS;
    const client = {
      async getTransaction() {
        return {
          included: true,
          tx,
          confirmations: 1,
          sender: wallet,
        };
      },
      async getNonce() {
        return { confirmed: LARGE_NONCE, pending: LARGE_NONCE };
      },
    };
    const result = await checkTxRecovery(client, {
      wallet,
      tx,
      savedNonce: LARGE_NONCE,
      waitedEnough: true,
    });
    assert.equal(result.state, "confirmed");
    assert.equal(result.savedNonce, LARGE_NONCE);
    assert.equal(isStrictNonce(LARGE_NONCE), true);
    assert.equal(isStrictNonce("01"), false);
  });

  it("accepts transfer nonce 9007199254740993 on the session relay", async () => {
    const wallet = createThrowawayWallet();
    try {
      const commands = [];
      const accepted = await runThyreosNodeSession({
        connectTcp: async () => createMockSocket((line) => {
          commands.push(line);
          if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
          if (line === "CHALLENGE") return `CHALLENGE ${CHALLENGE}`;
          if (line.startsWith("AUTH ")) return "ADMIT sess1 tok1";
          if (line.startsWith("SUBMIT ")) return `OK ${TX}`;
          return "ERR unknown";
        }),
        sendJson: async () => {},
        waitForSubmit: async () => ({
          publicKey: wallet.publicKeyHex,
          handshakeSignature: "22".repeat(4627),
          challengeNonce: CHALLENGE,
          to: "77".repeat(32),
          amount: "5",
          transferSignature: "33".repeat(4627),
          nonce: LARGE_NONCE,
        }),
      });
      assert.equal(accepted.ok, true);
      assert.equal(accepted.tx, TX);
      const submit = commands.find((line) => line.startsWith("SUBMIT "));
      assert.ok(submit);
      assert.equal(submit.trim().split(/\s+/)[3], LARGE_NONCE);

      const rejected = await runThyreosNodeSession({
        connectTcp: async () => createMockSocket((line) => {
          if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
          if (line === "CHALLENGE") return `CHALLENGE ${CHALLENGE}`;
          throw new Error(`unexpected command ${line}`);
        }),
        sendJson: async () => {},
        waitForSubmit: async () => ({
          publicKey: wallet.publicKeyHex,
          handshakeSignature: "22".repeat(4627),
          challengeNonce: CHALLENGE,
          to: "77".repeat(32),
          amount: "5",
          transferSignature: "33".repeat(4627),
          nonce: "01",
        }),
      });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, "bad_request");
    } finally {
      wipeWallet(wallet);
    }
  });

  it("treats a pending nonce one above MAX_SAFE_INTEGER as sender pending", async () => {
    const presence = await checkAnchorPresence(
      {
        async getNonce() {
          return { confirmed: "9007199254740992", pending: "9007199254740993" };
        },
      },
      { wallet: ADDRESS, record: null },
    );
    assert.equal(presence.senderPending, true);
  });
});
