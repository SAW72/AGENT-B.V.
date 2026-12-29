/**
 * Testnet-only Thyreos TCP line-protocol payout broadcaster.
 * Speaks the pinned node line protocol on a single TCP connection:
 *   CHAIN -> CHAIN <pinnedChainId>
 *   CHALLENGE -> CHALLENGE <64-hex>
 *   AUTH <publicKey> <handshakeSig> <challengeNonce> -> ADMIT <sessionId> <token>
 *   SUBMIT <to> <amount> <nonce> <transferSig> <publicKey> <sessionId> <token> -> OK <txId>
 *
 * Compatible with Cloudflare Workers via cloudflare:sockets connect().
 * Disabled by default unless liveEnabled === true (LIVE_PAYOUT_ENABLED="true").
 */

import {
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  PINNED_TCP_HOST,
  PINNED_TCP_PORT,
} from "./constants.mjs";
import { normalizeHex } from "./crypto.mjs";

const LINE_LIMIT = 64 * 1024;
const DEFAULT_TCP_TIMEOUT_MS = 15_000;

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(message), { code: "tcp_timeout", retryable: true })),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function openLineSession(socket, timeoutMs) {
  if (socket && socket.opened) {
    await withTimeout(socket.opened, timeoutMs, "TCP connect to Thyreos testnet node timed out.");
  }
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  async function readLine() {
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        return line;
      }
      if (buffer.length > LINE_LIMIT) {
        throw Object.assign(new Error("Thyreos node sent an oversized TCP line."), {
          code: "protocol_error",
        });
      }
      const { value, done } = await withTimeout(
        reader.read(),
        timeoutMs,
        "Timed out waiting for Thyreos node TCP line response.",
      );
      if (done) {
        if (buffer) {
          const line = buffer.replace(/\r$/, "");
          buffer = "";
          return line;
        }
        throw Object.assign(new Error("Thyreos node closed TCP connection unexpectedly."), {
          code: "tcp_closed",
          retryable: true,
        });
      }
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function command(line) {
    await withTimeout(
      writer.write(encoder.encode(`${line}\n`)),
      timeoutMs,
      "Timed out writing TCP line command to Thyreos node.",
    );
    return readLine();
  }

  async function close() {
    try {
      reader.releaseLock();
    } catch {}
    try {
      writer.releaseLock();
    } catch {}
    try {
      if (socket && typeof socket.close === "function") {
        await socket.close();
      }
    } catch {}
  }

  return { command, close };
}

export function createTcpLineBroadcaster({
  connectTcp,
  signer,
  liveEnabled = false,
  timeoutMs = DEFAULT_TCP_TIMEOUT_MS,
} = {}) {
  return Object.freeze({
    liveEnabled: Boolean(liveEnabled),
    host: PINNED_TCP_HOST,
    port: PINNED_TCP_PORT,
    async submitTransfer(signed) {
      if (!liveEnabled) {
        throw Object.assign(
          new Error("Live payout broadcast is disabled (LIVE_PAYOUT_ENABLED is false)."),
          { code: "live_payout_disabled", retryable: false },
        );
      }
      if (typeof connectTcp !== "function") {
        throw Object.assign(new Error("A TCP socket connector is required for live broadcast."), {
          code: "missing_tcp_connector",
          retryable: false,
        });
      }
      if (!signer || typeof signer.signHandshake !== "function") {
        throw Object.assign(new Error("A testnet signer with signHandshake() is required."), {
          code: "missing_signer",
          retryable: false,
        });
      }
      if (
        Number(signed.networkId) !== PINNED_NETWORK_ID ||
        normalizeHex(signed.chainId, 32) !== PINNED_CHAIN_ID
      ) {
        throw Object.assign(new Error("Refusing to broadcast transfer outside pinned Thyreos testnet."), {
          code: "wrong_network",
          retryable: false,
        });
      }

      const socket = await withTimeout(
        Promise.resolve(
          connectTcp(
            { hostname: PINNED_TCP_HOST, port: PINNED_TCP_PORT },
            { secureTransport: "off" },
          ),
        ),
        timeoutMs,
        "TCP connection to Thyreos testnet node timed out.",
      );

      const session = await openLineSession(socket, timeoutMs);
      try {
        // 1. Pin chainId before any auth or submit
        const chainLine = await session.command("CHAIN");
        const chainParts = String(chainLine).trim().split(/\s+/);
        if (chainParts[0] !== "CHAIN" || normalizeHex(chainParts[1], 32) !== PINNED_CHAIN_ID) {
          throw Object.assign(new Error("Thyreos node chain id does not match pinned testnet."), {
            code: "wrong_network",
            retryable: false,
          });
        }

        // 2. Request fresh challenge on the same TCP connection
        const chalLine = await session.command("CHALLENGE");
        const chalParts = String(chalLine).trim().split(/\s+/);
        const challengeNonce = normalizeHex(chalParts[1], 32);
        if (chalParts[0] !== "CHALLENGE" || !challengeNonce) {
          throw Object.assign(new Error(`Unexpected CHALLENGE reply: ${chalLine}`), {
            code: "challenge_failed",
            retryable: true,
          });
        }

        // 3. Sign ML-DSA-87 handshake and authenticate
        const hs = signer.signHandshake({ challengeNonce, chainId: PINNED_CHAIN_ID });
        const authLine = await session.command(
          `AUTH ${signer.publicKeyHex} ${hs.signatureHex} ${challengeNonce}`,
        );
        const authParts = String(authLine).trim().split(/\s+/);
        if (authParts[0] !== "ADMIT" || !authParts[1] || !authParts[2]) {
          throw Object.assign(new Error(`AUTH rejected by Thyreos node: ${authLine}`), {
            code: "auth_rejected",
            retryable: false,
          });
        }
        const sessionId = authParts[1];
        const token = authParts[2];

        // 4. Submit signed transfer and verify returned tx id matches local tx id
        const submitLine = await session.command(
          `SUBMIT ${signed.to} ${signed.amount} ${signed.nonce} ${signed.signatureHex} ${signed.verifyingKeyHex} ${sessionId} ${token}`,
        );
        const submitParts = String(submitLine).trim().split(/\s+/);
        const returnedTx = normalizeHex(submitParts[1], 32);
        if (submitParts[0] !== "OK" || !returnedTx) {
          throw Object.assign(new Error(`SUBMIT rejected by Thyreos node: ${submitLine}`), {
            code: "submit_rejected",
            retryable: false,
          });
        }
        if (returnedTx !== signed.tx) {
          throw Object.assign(
            new Error("Node returned a transaction id that does not match the locally computed transfer tx id."),
            { code: "tx_mismatch", retryable: false },
          );
        }
        return { ok: true, tx: returnedTx };
      } finally {
        await session.close();
      }
    },
  });
}
