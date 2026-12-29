/**
 * Cryptographic helpers for Thyreos testnet rewards.
 * Pure JS (noble + Web/portable primitives) so it runs identically on Cloudflare Workers and Node.
 */

import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import {
  ADDR_DOMAIN,
  APP_CONFIG,
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SECRET_KEY_LEN,
  ML_DSA_87_SIGNATURE_LEN,
  PINNED_CHAIN_ID,
  REFUSED_SOURCE_CHAIN_IDS,
  STAMP_DOMAIN,
  THYREOS_ADDRESS_LEN,
  TX_ID_DOMAIN,
  TX_PAYLOAD_LEN,
} from "./constants.mjs";

const textEncoder = new TextEncoder();

export function bytesToHex(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("Expected Uint8Array.");
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== "string") {
    throw new Error("Expected hex string.");
  }
  const clean = hex.trim().toLowerCase().replace(/^0x/, "");
  if (clean.length === 0 || clean.length % 2 !== 0 || /[^0-9a-f]/.test(clean)) {
    throw new Error("Invalid hex string.");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function normalizeHex(value, byteLength) {
  if (typeof value !== "string") return null;
  const clean = value.trim().toLowerCase().replace(/^0x/, "");
  if (clean.length !== byteLength * 2 || /[^0-9a-f]/.test(clean)) {
    return null;
  }
  return clean;
}

export function isAllZeroHex(hex) {
  return typeof hex === "string" && /^0+$/.test(hex);
}

export function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function sha256Hex(data) {
  const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
  return bytesToHex(sha256(bytes));
}

export function hmacSha256Hex(secret, message) {
  const key = typeof secret === "string" ? textEncoder.encode(secret) : secret;
  const msg = typeof message === "string" ? textEncoder.encode(message) : message;
  return bytesToHex(hmac(sha256, key, msg));
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function taggedSha3(domain, data) {
  const tag = typeof domain === "string" ? textEncoder.encode(domain) : domain;
  if (!(tag instanceof Uint8Array) || tag.length === 0 || tag.length > 0xffff) {
    throw new Error("Domain tag must be 1 to 65535 bytes.");
  }
  const payload =
    data instanceof Uint8Array
      ? data
      : typeof data === "string"
        ? textEncoder.encode(data)
        : new Uint8Array(0);
  const input = new Uint8Array(2 + tag.length + payload.length);
  input[0] = tag.length & 0xff;
  input[1] = (tag.length >> 8) & 0xff;
  input.set(tag, 2);
  input.set(payload, 2 + tag.length);
  return sha3_256(input);
}

/**
 * RFC 8785 (JCS) canonical JSON serializer for JSON-compatible values.
 */
export function canonicalJson(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite numbers are not valid JSON.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  if (t === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return (
      "{" +
      keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") +
      "}"
    );
  }
  throw new Error(`Unsupported value type in canonicalJson: ${t}`);
}

export function deriveThyreosAddress(publicKey) {
  const bytes = publicKey instanceof Uint8Array ? publicKey : hexToBytes(publicKey);
  if (bytes.length !== ML_DSA_87_PUBLIC_KEY_LEN) {
    throw new Error("ML-DSA-87 public key must be 2592 bytes.");
  }
  return bytesToHex(taggedSha3(ADDR_DOMAIN, bytes));
}

export function generateTestnetKeypair() {
  const keys = ml_dsa87.keygen();
  const address = deriveThyreosAddress(keys.publicKey);
  return {
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    publicKeyHex: bytesToHex(keys.publicKey),
    address,
  };
}

export function verifyMlDsa87(publicKey, message, signature, contextLabel) {
  try {
    const pk = publicKey instanceof Uint8Array ? publicKey : hexToBytes(publicKey);
    const sig = signature instanceof Uint8Array ? signature : hexToBytes(signature);
    const msg = message instanceof Uint8Array ? message : textEncoder.encode(String(message));
    if (pk.length !== ML_DSA_87_PUBLIC_KEY_LEN || sig.length !== ML_DSA_87_SIGNATURE_LEN) {
      return false;
    }
    const opts = contextLabel ? { context: textEncoder.encode(contextLabel) } : {};
    return ml_dsa87.verify(sig, msg, pk, opts) === true;
  } catch {
    return false;
  }
}

export function signMlDsa87(secretKey, publicKey, message, contextLabel) {
  const sk = secretKey instanceof Uint8Array ? secretKey : hexToBytes(secretKey);
  const pk = publicKey instanceof Uint8Array ? publicKey : hexToBytes(publicKey);
  if (sk.length !== ML_DSA_87_SECRET_KEY_LEN || pk.length !== ML_DSA_87_PUBLIC_KEY_LEN) {
    throw new Error("Invalid ML-DSA-87 key length.");
  }
  const msg = message instanceof Uint8Array ? message : textEncoder.encode(String(message));
  const opts = contextLabel ? { context: textEncoder.encode(contextLabel) } : {};
  const sig = ml_dsa87.sign(msg, sk, opts);
  if (sig.length !== ML_DSA_87_SIGNATURE_LEN) {
    throw new Error("Unexpected ML-DSA-87 signature length.");
  }
  if (ml_dsa87.verify(sig, msg, pk, opts) !== true) {
    throw new Error("ML-DSA-87 self-verify failed.");
  }
  return sig;
}

export function u64le(value) {
  const n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) {
    throw new Error("u64 out of range.");
  }
  const out = new Uint8Array(8);
  let cur = n;
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

export function u128le(value) {
  const n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n || n > (1n << 128n) - 1n) {
    throw new Error("u128 out of range.");
  }
  const out = new Uint8Array(16);
  let cur = n;
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

export function computeTransferTxId(payloadBytes) {
  if (!(payloadBytes instanceof Uint8Array) || payloadBytes.length !== TX_PAYLOAD_LEN) {
    throw new Error("Transfer payload must be 120 bytes.");
  }
  return bytesToHex(taggedSha3(TX_ID_DOMAIN, payloadBytes));
}

export function extractCommitmentFromTxPayload(payloadHex) {
  const bytes = hexToBytes(payloadHex);
  if (bytes.length !== TX_PAYLOAD_LEN) {
    throw new Error("Transaction payload must be 120 bytes.");
  }
  return bytesToHex(bytes.slice(64, 96));
}

/**
 * Agent BV abv/stamp/v1 canonical encoder (byte-compatible with apps/thyreos-test-app/src/agentBvStamp.mjs).
 */
export function encodeStampBody(stamp) {
  const chainHex = normalizeHex(stamp.thyreosChainId, 32);
  if (!chainHex || isAllZeroHex(chainHex)) {
    throw new Error("bad_thyreos_chain");
  }
  if (REFUSED_SOURCE_CHAIN_IDS.has(Number(stamp.sourceChainId))) {
    throw new Error("mainnet_refused");
  }
  const fpHex = normalizeHex(stamp.fingerprint, 32);
  if (!fpHex) throw new Error("bad_fingerprint");
  if (typeof stamp.botId !== "string" || stamp.botId !== stamp.botId.trim() || !stamp.botId || stamp.botId.includes("\0")) {
    throw new Error("bad_bot_id");
  }
  const botBytes = textEncoder.encode(stamp.botId);
  if (botBytes.length > 64) throw new Error("bad_bot_id");

  const scoringMode = stamp.scoringMode ?? 1;
  const grade = stamp.attestationGrade ?? 1;
  const denied = stamp.denied ?? 0;
  if (scoringMode !== 1 || grade !== 1 || (denied !== 0 && denied !== 1)) {
    throw new Error("bad_stamp_flags");
  }
  const issuedN = BigInt(stamp.issuedAt);
  const expiresN = BigInt(stamp.expiresAt);
  if (expiresN <= issuedN) throw new Error("bad_expiry");

  const attestorHex = normalizeHex(stamp.attestorHex, THYREOS_ADDRESS_LEN);
  if (!attestorHex || isAllZeroHex(attestorHex)) {
    throw new Error("bad_attestor");
  }

  const parts = [
    Uint8Array.of(1),
    hexToBytes(chainHex),
    u64le(stamp.sourceChainId),
    hexToBytes(fpHex),
    Uint8Array.of(botBytes.length),
    botBytes,
    Uint8Array.of(scoringMode, grade, denied),
    u64le(issuedN),
    u64le(expiresN),
    u64le(stamp.sequence ?? 1),
    u64le(stamp.allowlistEpoch ?? 1),
    hexToBytes(attestorHex),
    Uint8Array.of(0),
  ];

  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function computeStampCommitmentHex(stamp) {
  const body = encodeStampBody(stamp);
  return bytesToHex(taggedSha3(STAMP_DOMAIN, body));
}

export function computeDetailsHash(details) {
  return bytesToHex(taggedSha3("thyreos/rewards/details/v1", canonicalJson(details)));
}

export function computeActionCommitment(app, bindingRecord, stamp) {
  const cfg = APP_CONFIG[app];
  if (!cfg) throw new Error("Unknown app.");
  const bindingHash = bytesToHex(taggedSha3(cfg.bindingDomain, canonicalJson(bindingRecord)));
  if (app === "agent-bv") {
    const fullStamp = { ...stamp, fingerprint: bindingHash, thyreosChainId: PINNED_CHAIN_ID };
    return {
      commitment: computeStampCommitmentHex(fullStamp),
      stamp: fullStamp,
    };
  }
  return {
    commitment: bindingHash,
    stamp: null,
  };
}
