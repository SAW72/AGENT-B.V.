/**
 * Gated Agent BV bot anchor client.
 * Keys stay in caller memory. The first WebSocket frame is bot_auth bound to
 * commitment, submit nonce, and a single-use proof nonce.
 */

import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import {
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  deriveThyreosAddress,
  signAnchor,
  signHandshake,
} from "../shared/thyreos-client/wallet.mjs";
import { createBotAuthProof } from "./botGate.mjs";

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function sessionUrl(relayBase) {
  const base = String(relayBase || "").replace(/\/+$/, "");
  if (base.startsWith("https://")) return `wss://${base.slice("https://".length)}/api/agentbv/bot/session`;
  if (base.startsWith("http://")) return `ws://${base.slice("http://".length)}/api/agentbv/bot/session`;
  if (base.startsWith("wss://") || base.startsWith("ws://")) {
    return `${base.replace(/\/+$/, "")}/api/agentbv/bot/session`;
  }
  throw Object.assign(new Error("relayBase must be an http(s) or ws(s) URL."), { code: "bad_relay" });
}

function createInbox(ws) {
  const inbox = [];
  let waiter = null;
  let opened = false;
  let openWaiter = null;
  let closed = false;

  function deliver(value) {
    if (waiter) {
      const current = waiter;
      waiter = null;
      current(value);
      return;
    }
    inbox.push(value);
  }

  ws.addEventListener("open", () => {
    opened = true;
    if (openWaiter) {
      const current = openWaiter;
      openWaiter = null;
      current();
    }
  });
  ws.addEventListener("message", (event) => {
    deliver({ ok: true, data: event.data });
  });
  ws.addEventListener("close", () => {
    closed = true;
    deliver({ ok: false, error: "Session closed." });
  });
  ws.addEventListener("error", () => {
    closed = true;
    deliver({ ok: false, error: "Session failed." });
  });

  return {
    async waitOpen(timeoutMs) {
      if (opened || ws.readyState === 1) return;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out opening the bot session.")), timeoutMs);
        openWaiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    async readJson(timeoutMs) {
      const item = inbox.length
        ? inbox.shift()
        : await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Timed out waiting for a bot session frame.")), timeoutMs);
            waiter = (value) => {
              clearTimeout(timer);
              resolve(value);
            };
          });
      if (!item.ok) throw new Error(item.error || "Session closed.");
      const text = typeof item.data === "string" ? item.data : new TextDecoder().decode(item.data);
      return JSON.parse(text);
    },
    get closed() {
      return closed;
    },
  };
}

export async function submitGatedBotAnchor({
  wallet,
  commitmentHex,
  nonce = 0,
  relayBase,
  proofNonce,
  timestamp,
  webSocketImpl = globalThis.WebSocket,
  timeoutMs = 30000,
} = {}) {
  if (!wallet?.secretKey || !wallet?.publicKey) {
    throw Object.assign(new Error("wallet must hold in-memory ML-DSA-87 keys."), { code: "bad_wallet" });
  }
  if (typeof webSocketImpl !== "function") {
    throw Object.assign(new Error("A WebSocket implementation is required."), { code: "network_failure" });
  }
  const commit = normalizeHex(commitmentHex);
  if (commit.length !== 64 || /[^0-9a-f]/.test(commit)) {
    throw Object.assign(new Error("Commitment must be 64 hex characters."), { code: "bad_commitment" });
  }
  const submitNonce = Number(nonce);
  if (!Number.isSafeInteger(submitNonce) || submitNonce < 0) {
    throw Object.assign(new Error("nonce must be a non-negative safe integer."), { code: "bad_nonce" });
  }
  const replayNonce =
    proofNonce ||
    bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const botProof = createBotAuthProof({
    botWallet: wallet,
    action: "anchor",
    commitment: commit,
    nonce: submitNonce,
    proofNonce: replayNonce,
    timestamp,
  });
  const signedAnchor = signAnchor({
    wallet,
    chainIdHex: PINNED_CHAIN_ID,
    commitment: commit,
    nonce: submitNonce,
  });
  const sender = wallet.address ?? deriveThyreosAddress(wallet.publicKey);
  const localTxId = bytesToHex(
    computeAnchorTxId(
      buildAnchorMessage({
        chainIdHex: PINNED_CHAIN_ID,
        senderAddress: sender,
        commitment: commit,
        nonce: submitNonce,
      }),
    ),
  );

  const ws = new webSocketImpl(sessionUrl(relayBase));
  const inbox = createInbox(ws);
  let result;
  try {
    await inbox.waitOpen(timeoutMs);
    ws.send(
      JSON.stringify({
        type: "bot_auth",
        botPublicKeyHex: wallet.publicKeyHex || bytesToHex(wallet.publicKey),
        commitment: commit,
        nonce: submitNonce,
        botProof,
      }),
    );
    const challengeMsg = await inbox.readJson(timeoutMs);
    if (challengeMsg?.type === "result" && challengeMsg.ok === false) {
      const err = new Error(challengeMsg.error || challengeMsg.reason || "Bot gate refused the session.");
      err.code = challengeMsg.code || "gate_refused";
      throw err;
    }
    const challengeNonce = normalizeHex(challengeMsg?.challenge);
    if (challengeMsg?.type && challengeMsg.type !== "challenge") {
      throw Object.assign(new Error("Session did not start with a challenge."), { code: "bad_response" });
    }
    if (normalizeHex(challengeMsg?.chainId) !== PINNED_CHAIN_ID) {
      throw Object.assign(new Error("Challenge chain id does not match the pinned testnet."), {
        code: "chain_mismatch",
      });
    }
    if (challengeNonce.length !== 64) {
      throw Object.assign(new Error("Challenge response is missing a 32-byte nonce."), { code: "bad_response" });
    }
    const handshake = signHandshake({
      wallet,
      chainIdHex: PINNED_CHAIN_ID,
      challengeNonce,
    });
    ws.send(
      JSON.stringify({
        type: "submit",
        publicKey: wallet.publicKeyHex || bytesToHex(wallet.publicKey),
        handshakeSignature: handshake.signatureHex,
        challengeNonce,
        commitment: commit,
        nonce: submitNonce,
        anchorSignature: signedAnchor.signatureHex,
      }),
    );
    result = await inbox.readJson(timeoutMs);
  } finally {
    try {
      ws.close();
    } catch {
      // Ignore close errors after the session result.
    }
  }
  if (!result || result.ok === false) {
    const err = new Error(result?.error || result?.reason || "Bot anchor submit failed.");
    err.code = result?.code || "submit_rejected";
    throw err;
  }
  const returnedTx = normalizeHex(result.tx);
  if (returnedTx !== localTxId) {
    throw Object.assign(new Error("The node returned a transaction id that does not match the local anchor id."), {
      code: "tx_mismatch",
    });
  }
  return {
    ok: true,
    tx: returnedTx,
    localTxId,
    nonce: submitNonce,
    commitment: commit,
    proofNonce: botProof.proofNonce,
  };
}
