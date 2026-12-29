import test from "node:test";
import assert from "node:assert/strict";

import {
  HANDSHAKE_CONTEXT,
  PINNED_CHAIN_ID,
  PINNED_TCP_HOST,
  PINNED_TCP_PORT,
  TRANSFER_CONTEXT,
} from "../src/constants.mjs";
import { createTcpLineBroadcaster } from "../src/broadcaster.mjs";
import {
  generateTestnetKeypair,
  hexToBytes,
  randomHex,
  verifyMlDsa87,
} from "../src/crypto.mjs";
import {
  buildHandshakeMessage,
  buildTransferPayload,
  createTestnetSigner,
} from "../src/signer.mjs";

function createFakeSocket(handleCommand) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let controllerRef;
  let closed = false;
  let lineBuf = "";

  const readable = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
  });

  const writable = new WritableStream({
    async write(chunk) {
      lineBuf += decoder.decode(chunk, { stream: true });
      for (;;) {
        const idx = lineBuf.indexOf("\n");
        if (idx < 0) break;
        const cmd = lineBuf.slice(0, idx).replace(/\r$/, "");
        lineBuf = lineBuf.slice(idx + 1);
        const reply = await handleCommand(cmd);
        if (reply !== null && reply !== undefined) {
          controllerRef.enqueue(encoder.encode(reply + "\n"));
        }
      }
    },
  });

  return {
    opened: Promise.resolve(),
    readable,
    writable,
    get closed() {
      return closed;
    },
    async close() {
      closed = true;
      try {
        controllerRef.close();
      } catch {}
    },
  };
}

test("createTcpLineBroadcaster is disabled by default and opens no socket", async () => {
  const kp = generateTestnetKeypair();
  const dest = generateTestnetKeypair();
  const signer = createTestnetSigner({ publicKey: kp.publicKey, secretKey: kp.secretKey });
  let connectCalls = 0;
  const b = createTcpLineBroadcaster({
    connectTcp: () => {
      connectCalls += 1;
      throw new Error("should not connect");
    },
    signer,
    liveEnabled: false,
  });
  assert.equal(b.liveEnabled, false);
  const signed = signer.signTransfer({ to: dest.address, amount: 100n, nonce: 0 });
  await assert.rejects(() => b.submitTransfer(signed), (err) => err.code === "live_payout_disabled");
  assert.equal(connectCalls, 0);
});

test("createTcpLineBroadcaster runs CHAIN -> CHALLENGE -> AUTH -> SUBMIT on one TCP session and verifies signatures", async () => {
  const kp = generateTestnetKeypair();
  const dest = generateTestnetKeypair();
  const signer = createTestnetSigner({ publicKey: kp.publicKey, secretKey: kp.secretKey });
  const signed = signer.signTransfer({ to: dest.address, amount: 2500n, nonce: 4 });

  const challengeNonce = randomHex(32);
  const seenCommands = [];
  let sock;
  let connectedTarget = null;

  const b = createTcpLineBroadcaster({
    signer,
    liveEnabled: true,
    timeoutMs: 2000,
    connectTcp(addr) {
      connectedTarget = addr;
      sock = createFakeSocket((line) => {
        const parts = line.split(" ");
        seenCommands.push(parts[0]);
        if (parts[0] === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
        if (parts[0] === "CHALLENGE") return `CHALLENGE ${challengeNonce}`;
        if (parts[0] === "AUTH") {
          const [, vkHex, sigHex, chal] = parts;
          assert.equal(chal, challengeNonce);
          const hsMsg = buildHandshakeMessage({ chainId: PINNED_CHAIN_ID, challengeNonce: chal });
          assert.equal(verifyMlDsa87(vkHex, hsMsg, sigHex, HANDSHAKE_CONTEXT), true);
          return "ADMIT sess42 tok99";
        }
        if (parts[0] === "SUBMIT") {
          const [, toHex, amount, nonce, sigHex, vkHex, sessId, tok] = parts;
          assert.equal(toHex, dest.address);
          assert.equal(amount, "2500");
          assert.equal(nonce, "4");
          assert.equal(sessId, "sess42");
          assert.equal(tok, "tok99");
          const payload = buildTransferPayload({
            chainId: PINNED_CHAIN_ID,
            sender: signer.address,
            to: toHex,
            amount: BigInt(amount),
            nonce: BigInt(nonce),
          });
          assert.equal(verifyMlDsa87(vkHex, payload, sigHex, TRANSFER_CONTEXT), true);
          return `OK ${signed.tx}`;
        }
        return "ERR unknown";
      });
      return sock;
    },
  });

  const res = await b.submitTransfer(signed);
  assert.deepEqual(res, { ok: true, tx: signed.tx });
  assert.deepEqual(connectedTarget, { hostname: PINNED_TCP_HOST, port: PINNED_TCP_PORT });
  assert.deepEqual(seenCommands, ["CHAIN", "CHALLENGE", "AUTH", "SUBMIT"]);
  assert.equal(sock.closed, true);
});

test("createTcpLineBroadcaster fails closed on chain mismatch, AUTH reject, SUBMIT reject, tx mismatch, and timeout", async () => {
  const kp = generateTestnetKeypair();
  const dest = generateTestnetKeypair();
  const signer = createTestnetSigner({ publicKey: kp.publicKey, secretKey: kp.secretKey });
  const signed = signer.signTransfer({ to: dest.address, amount: 50n, nonce: 1 });
  const chal = randomHex(32);

  // 1. Chain mismatch
  const bChain = createTcpLineBroadcaster({
    signer,
    liveEnabled: true,
    timeoutMs: 500,
    connectTcp: () => createFakeSocket(() => `CHAIN ${"00".repeat(32)}`),
  });
  await assert.rejects(() => bChain.submitTransfer(signed), (err) => err.code === "wrong_network");

  // 2. AUTH rejected
  const bAuth = createTcpLineBroadcaster({
    signer,
    liveEnabled: true,
    timeoutMs: 500,
    connectTcp: () =>
      createFakeSocket((line) => {
        if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
        if (line === "CHALLENGE") return `CHALLENGE ${chal}`;
        return "REJECT replay";
      }),
  });
  await assert.rejects(() => bAuth.submitTransfer(signed), (err) => err.code === "auth_rejected");

  // 3. SUBMIT tx_mismatch
  const bMismatch = createTcpLineBroadcaster({
    signer,
    liveEnabled: true,
    timeoutMs: 500,
    connectTcp: () =>
      createFakeSocket((line) => {
        if (line === "CHAIN") return `CHAIN ${PINNED_CHAIN_ID}`;
        if (line === "CHALLENGE") return `CHALLENGE ${chal}`;
        if (line.startsWith("AUTH ")) return "ADMIT s1 t1";
        return `OK ${"ff".repeat(32)}`;
      }),
  });
  await assert.rejects(() => bMismatch.submitTransfer(signed), (err) => err.code === "tx_mismatch");

  // 4. Timeout
  const bTimeout = createTcpLineBroadcaster({
    signer,
    liveEnabled: true,
    timeoutMs: 40,
    connectTcp: () => createFakeSocket(() => null),
  });
  await assert.rejects(() => bTimeout.submitTransfer(signed), (err) => err.code === "tcp_timeout");
});
