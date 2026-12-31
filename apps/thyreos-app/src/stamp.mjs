import { THYREOS_NETWORK } from "../shared/thyreos-client/network.mjs";
/**
 * Agent BV stamp lookup verification.
 * Requires a zero-amount pinned-chain anchor whose sender matches the stamp attestor
 * and whose recomputed tx id matches the requested hash.
 */

import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import {
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  extractCommitmentFromTxPayload,
  hexToBytes,
} from "../shared/thyreos-client/wallet.mjs";
import {
  BASE_SEPOLIA_CHAIN_ID,
  buildAgentBvStamp,
  encodeStampBody,
  stampCommitmentHex,
} from "./agentBvStamp.mjs";

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function indexedBytesToHex(value, length) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array) {
    return "";
  }
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    const item = value[i] ?? value[String(i)];
    if (!Number.isInteger(item) || item < 0 || item > 255) return "";
    bytes[i] = item;
  }
  return bytesToHex(bytes);
}

export function hexFromBytesOrHex(value, length = 32) {
  if (value instanceof Uint8Array) {
    return value.length === length ? bytesToHex(value) : "";
  }
  if (Array.isArray(value) && value.length === length) {
    return indexedBytesToHex(
      Object.fromEntries(value.map((item, index) => [index, item])),
      length,
    );
  }
  if (typeof value === "string") {
    const hex = normalizeHex(value);
    return hex.length === length * 2 && /^[0-9a-f]+$/.test(hex) ? hex : hex;
  }
  return indexedBytesToHex(value, length);
}

function readLe(bytes, start, length) {
  let n = 0n;
  for (let i = length - 1; i >= 0; i -= 1) {
    n = (n << 8n) + BigInt(bytes[start + i]);
  }
  return n;
}

export function parseAnchorPayload(payload) {
  const bytes =
    payload instanceof Uint8Array
      ? payload
      : hexToBytes(normalizeHex(payload));
  if (bytes.length !== 120) {
    throw new Error("Transaction payload must be 120 bytes.");
  }
  return {
    chainId: bytesToHex(bytes.slice(0, 32)),
    sender: bytesToHex(bytes.slice(32, 64)),
    commitment: bytesToHex(extractCommitmentFromTxPayload(bytes)),
    amount: readLe(bytes, 96, 16),
    nonce: readLe(bytes, 112, 8),
    bytes,
  };
}

export function stampAttestorHex(stamp) {
  if (!stamp || typeof stamp !== "object") return "";
  if (stamp.attestor instanceof Uint8Array) return bytesToHex(stamp.attestor);
  const fromHex = hexFromBytesOrHex(stamp.attestorHex, 32);
  if (fromHex) return fromHex;
  return hexFromBytesOrHex(stamp.attestor, 32) || normalizeHex(stamp.attestorHex || stamp.attestor);
}

export function verifyStampLookup({ requestedHash, tx, preimage }) {
  const hash = normalizeHex(requestedHash);
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, match: false, error: "Enter a 64-character transaction hash." };
  }
  if (tx?.tx && normalizeHex(tx.tx) !== hash) {
    return {
      ok: false,
      match: false,
      error: "Mismatch: the chain transaction id does not match the requested hash.",
    };
  }
  if (!tx || tx.included !== true || !tx.payload) {
    return {
      ok: false,
      match: false,
      error: "Not found now: that transaction is not found on the testnet right now. An older hash can read this way after it leaves the index.",
    };
  }

  let payload;
  try {
    payload = parseAnchorPayload(tx.payload);
  } catch (err) {
    return { ok: false, match: false, error: err.message || "Transaction payload is invalid." };
  }

  if (payload.amount !== 0n) {
    return {
      ok: false,
      match: false,
      error: "Mismatch: the on-chain payload is not a zero-amount anchor.",
    };
  }
  if (payload.chainId !== PINNED_CHAIN_ID) {
    return {
      ok: false,
      match: false,
      error: "Mismatch: the on-chain chain id is not the pinned " + THYREOS_NETWORK.name + ".",
    };
  }

  const attestorHex =
    hexFromBytesOrHex(preimage.attestorHex, 32) ||
    hexFromBytesOrHex(preimage.attestor, 32) ||
    preimage.attestorHex ||
    preimage.attestor;
  const chainValue = preimage.thyreosChainId;
  const chainHex = hexFromBytesOrHex(chainValue, 32);
  const thyreosChainId = chainHex || (chainValue == null || chainValue === "" ? PINNED_CHAIN_ID : chainValue);
  const built = buildAgentBvStamp({
    botId: preimage.botId,
    fingerprint: preimage.fingerprint,
    sourceChainId: preimage.sourceChainId ?? BASE_SEPOLIA_CHAIN_ID,
    attestorHex,
    issuedAt: preimage.issuedAt,
    expiresAt: preimage.expiresAt,
    sequence: preimage.sequence,
    allowlistEpoch: preimage.allowlistEpoch,
    denied: preimage.denied ?? 0,
    erc8004: preimage.erc8004 ?? null,
    thyreosChainId,
  });
  const recomputed = stampCommitmentHex(encodeStampBody(built.stamp));
  const attestor = stampAttestorHex(built.stamp) || stampAttestorHex(preimage);
  if (payload.sender.toLowerCase() !== attestor.toLowerCase()) {
    return {
      ok: false,
      match: false,
      error: "Mismatch: the on-chain sender does not equal the stamp attestor.",
    };
  }
  if (recomputed !== payload.commitment) {
    return {
      ok: false,
      match: false,
      error: "Mismatch: the recomputed commitment does not equal the on-chain value.",
    };
  }

  const anchorMessage = buildAnchorMessage({
    chainIdHex: payload.chainId,
    senderAddress: payload.sender,
    commitment: payload.commitment,
    nonce: payload.nonce,
  });
  const recomputedTx = bytesToHex(computeAnchorTxId(anchorMessage));
  if (recomputedTx !== hash) {
    return {
      ok: false,
      match: false,
      error: "Mismatch: the recomputed anchor transaction id does not match the requested hash.",
    };
  }

  return {
    ok: true,
    match: true,
    commitment: recomputed,
    stamp: built.stamp,
    payload,
    tx: recomputedTx,
  };
}
