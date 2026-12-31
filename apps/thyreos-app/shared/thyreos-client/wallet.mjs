import { THYREOS_NETWORK } from './network.mjs';
/**
 * In-memory ML-DSA-87 wallet helpers for the Thyreos testnet.
 * Throwaway keys stay in caller memory. This module never logs or persists them.
 */

import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import {
  ADDR_DOMAIN,
  ANCHOR_CONTEXT,
  ANCHOR_MESSAGE_LEN,
  BLOCK_CONTEXT,
  HANDSHAKE_CONTEXT,
  HANDSHAKE_MESSAGE_LEN,
  HANDSHAKE_PREFIX,
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SIGNATURE_LEN,
  PINNED_CHAIN_ID,
  THYREOS_ADDRESS_LEN,
  TRANSFER_CONTEXT,
  TRANSFER_MESSAGE_LEN,
  TX_ID_DOMAIN,
  TX_PAYLOAD_LEN,
} from "./version.mjs";

const textEncoder = new TextEncoder();

export class ChainMismatchError extends Error {
  constructor(message = "Thyreos chain id does not match the pinned testnet chain id.") {
    super(message);
    this.name = "ChainMismatchError";
    this.code = "chain_mismatch";
  }
}

export class WalletError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WalletError";
    this.code = code;
  }
}

export function bytesToHex(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new WalletError("bad_bytes", "Expected a byte array.");
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== "string") {
    throw new WalletError("bad_hex", "Expected a hex string.");
  }
  const text = hex.trim().toLowerCase().replace(/^0x/, "");
  if (text.length === 0 || text.length % 2 !== 0 || /[^0-9a-f]/.test(text)) {
    throw new WalletError("bad_hex", "Hex string is empty, odd length, or not hexadecimal.");
  }
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function taggedSha3(domain, data) {
  const tag = typeof domain === "string" ? textEncoder.encode(domain) : domain;
  if (!(tag instanceof Uint8Array) || tag.length === 0 || tag.length > 0xffff) {
    throw new WalletError("bad_domain", "Domain tag must be 1 to 65535 bytes.");
  }
  const payload = data instanceof Uint8Array ? data : hexToBytes(String(data));
  const input = new Uint8Array(2 + tag.length + payload.length);
  input[0] = tag.length & 0xff;
  input[1] = (tag.length >> 8) & 0xff;
  input.set(tag, 2);
  input.set(payload, 2 + tag.length);
  return sha3_256(input);
}

export function normalizeChainIdHex(chainIdHex) {
  if (typeof chainIdHex !== "string") {
    throw new ChainMismatchError("Chain id must be a 64-character hex string.");
  }
  const hex = chainIdHex.trim().toLowerCase().replace(/^0x/, "");
  if (hex.length !== 64 || /[^0-9a-f]/.test(hex)) {
    throw new ChainMismatchError("Chain id must be a 64-character hex string.");
  }
  return hex;
}

export function assertPinnedChainId(chainIdHex) {
  const hex = normalizeChainIdHex(chainIdHex);
  if (hex !== PINNED_CHAIN_ID) {
    throw new ChainMismatchError(
      "Refusing to sign: chain id is not the pinned " + THYREOS_NETWORK.name + " chain id.",
    );
  }
  return hex;
}

function asBytes(value, length, code, label) {
  let bytes;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (typeof value === "string") {
    bytes = hexToBytes(value);
  } else {
    throw new WalletError(code, `${label} must be bytes or hex.`);
  }
  if (bytes.length !== length) {
    throw new WalletError(code, `${label} must be ${length} bytes.`);
  }
  return bytes;
}

function u64le(value) {
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number" && Number.isInteger(value)) {
    n = BigInt(value);
  } else if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    n = BigInt(value);
  } else {
    throw new WalletError("bad_nonce", "Nonce must be an integer greater than or equal to 0.");
  }
  if (n < 0n || n > 0xffffffffffffffffn) {
    throw new WalletError("bad_nonce", "Nonce must fit in an unsigned 64-bit integer.");
  }
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function parseAmount(value) {
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number" && Number.isInteger(value)) {
    n = BigInt(value);
  } else if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) {
    n = BigInt(value.trim());
  } else {
    throw new WalletError("bad_amount", "Amount must be a positive integer.");
  }
  if (n <= 0n) {
    throw new WalletError("zero_amount", "Transfer amount must be greater than zero.");
  }
  if (n > 0xffffffffffffffffffffffffffffffffn) {
    throw new WalletError("bad_amount", "Amount must fit in an unsigned 128-bit integer.");
  }
  return n;
}

function u128le(value) {
  let n = parseAmount(value);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function u32le(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new WalletError("bad_block", "Block bits must fit in an unsigned 32-bit integer.");
  }
  const out = new Uint8Array(4);
  out[0] = n & 0xff;
  out[1] = (n >> 8) & 0xff;
  out[2] = (n >> 16) & 0xff;
  out[3] = (n >> 24) & 0xff;
  return out;
}

export function deriveThyreosAddress(publicKey) {
  const key = asBytes(publicKey, ML_DSA_87_PUBLIC_KEY_LEN, "bad_public_key", "Public key");
  return taggedSha3(ADDR_DOMAIN, key);
}

export function createThrowawayWallet() {
  const keys = ml_dsa87.keygen();
  const address = deriveThyreosAddress(keys.publicKey);
  return {
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    address,
    publicKeyHex: bytesToHex(keys.publicKey),
    addressHex: bytesToHex(address),
  };
}

export function buildAnchorMessage({ chainIdHex, senderAddress, commitment, nonce }) {
  const chainHex = assertPinnedChainId(chainIdHex);
  const chainId = hexToBytes(chainHex);
  const sender = asBytes(senderAddress, THYREOS_ADDRESS_LEN, "bad_address", "Sender address");
  const commit = asBytes(commitment, 32, "bad_commitment", "Commitment");
  const nonceBytes = u64le(nonce);
  const message = new Uint8Array(ANCHOR_MESSAGE_LEN);
  message.set(chainId, 0);
  message.set(sender, 32);
  message.set(commit, 64);
  message.set(nonceBytes, 96);
  return message;
}

export function buildHandshakeMessage({ chainIdHex, challengeNonce }) {
  const chainHex = assertPinnedChainId(chainIdHex);
  const chainId = hexToBytes(chainHex);
  const nonce = asBytes(challengeNonce, 32, "bad_challenge", "Challenge nonce");
  const prefix = textEncoder.encode(HANDSHAKE_PREFIX);
  const message = new Uint8Array(HANDSHAKE_MESSAGE_LEN);
  message.set(prefix, 0);
  message.set(chainId, prefix.length);
  message.set(nonce, prefix.length + chainId.length);
  return message;
}

function requireWalletKeys(wallet) {
  if (!wallet || !(wallet.secretKey instanceof Uint8Array) || !(wallet.publicKey instanceof Uint8Array)) {
    throw new WalletError("bad_wallet", "Wallet must hold in-memory ML-DSA-87 keys.");
  }
  if (wallet.publicKey.length !== ML_DSA_87_PUBLIC_KEY_LEN) {
    throw new WalletError("bad_public_key", "Wallet public key length is not ML-DSA-87.");
  }
}

function signWithContext(wallet, message, contextLabel) {
  requireWalletKeys(wallet);
  const context = textEncoder.encode(contextLabel);
  const signature = ml_dsa87.sign(message, wallet.secretKey, { context });
  if (!(signature instanceof Uint8Array) || signature.length !== ML_DSA_87_SIGNATURE_LEN) {
    throw new WalletError("bad_signature", "ML-DSA-87 signing did not return a 4627-byte signature.");
  }
  return signature;
}

export function verifyWithContext(publicKey, message, signature, contextLabel) {
  const key = asBytes(publicKey, ML_DSA_87_PUBLIC_KEY_LEN, "bad_public_key", "Public key");
  const sig = asBytes(signature, ML_DSA_87_SIGNATURE_LEN, "bad_signature", "Signature");
  const context = textEncoder.encode(contextLabel);
  return ml_dsa87.verify(sig, message, key, { context }) === true;
}

export function signAnchor({ wallet, chainIdHex, commitment, nonce }) {
  const senderAddress = wallet?.address ?? deriveThyreosAddress(wallet?.publicKey);
  const message = buildAnchorMessage({
    chainIdHex,
    senderAddress,
    commitment,
    nonce,
  });
  const signature = signWithContext(wallet, message, ANCHOR_CONTEXT);
  const ok = verifyWithContext(wallet.publicKey, message, signature, ANCHOR_CONTEXT);
  if (!ok) {
    throw new WalletError("self_verify_failed", "Anchor signature failed local ML-DSA-87 self-verify.");
  }
  return { message, signature, signatureHex: bytesToHex(signature) };
}

export function signHandshake({ wallet, chainIdHex, challengeNonce }) {
  const message = buildHandshakeMessage({ chainIdHex, challengeNonce });
  const signature = signWithContext(wallet, message, HANDSHAKE_CONTEXT);
  const ok = verifyWithContext(wallet.publicKey, message, signature, HANDSHAKE_CONTEXT);
  if (!ok) {
    throw new WalletError("self_verify_failed", "Handshake signature failed local ML-DSA-87 self-verify.");
  }
  return { message, signature, signatureHex: bytesToHex(signature) };
}

export function buildTransferMessage({ chainIdHex, fromAddress, toAddress, amount, nonce }) {
  const chainHex = assertPinnedChainId(chainIdHex);
  const chainId = hexToBytes(chainHex);
  const from = asBytes(fromAddress, THYREOS_ADDRESS_LEN, "bad_address", "Sender address");
  const to = asBytes(toAddress, THYREOS_ADDRESS_LEN, "bad_address", "Recipient address");
  const amountBytes = u128le(amount);
  const nonceBytes = u64le(nonce);
  const message = new Uint8Array(TRANSFER_MESSAGE_LEN);
  message.set(chainId, 0);
  message.set(from, 32);
  message.set(to, 64);
  message.set(amountBytes, 96);
  message.set(nonceBytes, 112);
  return message;
}

export function signTransfer({ wallet, chainIdHex, toAddress, amount, nonce }) {
  const fromAddress = wallet?.address ?? deriveThyreosAddress(wallet?.publicKey);
  const message = buildTransferMessage({
    chainIdHex,
    fromAddress,
    toAddress,
    amount,
    nonce,
  });
  const signature = signWithContext(wallet, message, TRANSFER_CONTEXT);
  const ok = verifyWithContext(wallet.publicKey, message, signature, TRANSFER_CONTEXT);
  if (!ok) {
    throw new WalletError("self_verify_failed", "Transfer signature failed local ML-DSA-87 self-verify.");
  }
  return { message, signature, signatureHex: bytesToHex(signature) };
}

function parseHex32Field(text, label) {
  const hex = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (hex.length !== 64 || /[^0-9a-f]/.test(hex)) {
    throw new WalletError("bad_block", `${label} must be 32-byte hex.`);
  }
  return hexToBytes(hex);
}

function parseU64Field(text, label) {
  if (typeof text !== "string" || !/^[0-9]+$/.test(text)) {
    throw new WalletError("bad_block", `${label} was not an integer.`);
  }
  const n = BigInt(text);
  if (n < 0n || n > 0xffffffffffffffffn) {
    throw new WalletError("bad_block", `${label} must fit in an unsigned 64-bit integer.`);
  }
  return n;
}

export function verifyBlockLine(blockLine, chainIdHex) {
  const chainHex = normalizeChainIdHex(chainIdHex);
  const chainId = hexToBytes(chainHex);
  const parts = String(blockLine || "")
    .trim()
    .split(/\s+/);
  if (parts[0] !== "BLOCK") {
    throw new WalletError("bad_block", "Block line is missing.");
  }
  const height = parseU64Field(parts[1] || "", "Block height");
  const parent = parseHex32Field(parts[2] || "", "Block parent");
  const timestampMs = parseU64Field(parts[3] || "", "Block timestamp");
  if (parts[4] === undefined) {
    throw new WalletError("bad_block", "Block nonce is missing.");
  }
  if (typeof parts[5] !== "string" || !/^[0-9]+$/.test(parts[5])) {
    throw new WalletError("bad_block", "Block bits were not an integer.");
  }
  const bits = Number(parts[5]);
  const txRoot = parseHex32Field(parts[6] || "", "Block tx root");
  const stateRoot = parseHex32Field(parts[7] || "", "Block state root");
  const producer = parseHex32Field(parts[8] || "", "Block producer");
  if (parts[9] === undefined || parts[10] === undefined) {
    throw new WalletError("bad_block", "Block proof fields are missing.");
  }
  let vk;
  let sig;
  try {
    vk = hexToBytes(parts[11] || "");
    sig = hexToBytes(parts[12] || "");
  } catch {
    throw new WalletError("bad_block", "Block key or signature is not hex.");
  }
  const header = new Uint8Array(32 + 8 + 32 + 8 + 8 + 4 + 32 + 32 + 32);
  let offset = 0;
  header.set(chainId, offset);
  offset += 32;
  header.set(u64le(height), offset);
  offset += 8;
  header.set(parent, offset);
  offset += 32;
  header.set(u64le(timestampMs), offset);
  offset += 8;
  header.set(u64le(0), offset);
  offset += 8;
  header.set(u32le(bits), offset);
  offset += 4;
  header.set(txRoot, offset);
  offset += 32;
  header.set(stateRoot, offset);
  offset += 32;
  header.set(producer, offset);
  return verifyWithContext(vk, header, sig, BLOCK_CONTEXT);
}

export function computeAnchorTxId(anchorMessage) {
  const message = asBytes(anchorMessage, ANCHOR_MESSAGE_LEN, "bad_anchor_message", "Anchor message");
  return taggedSha3(TX_ID_DOMAIN, message);
}

export function computeTransferTxId(payloadBytes) {
  const payload = asBytes(payloadBytes, TX_PAYLOAD_LEN, "bad_payload", "Transaction payload");
  return taggedSha3(TX_ID_DOMAIN, payload);
}

export function extractCommitmentFromTxPayload(payload) {
  let bytes;
  if (payload instanceof Uint8Array) {
    bytes = payload;
  } else if (typeof payload === "string") {
    bytes = hexToBytes(payload);
  } else {
    throw new WalletError("bad_payload", "Transaction payload must be hex or bytes.");
  }
  if (bytes.length !== TX_PAYLOAD_LEN) {
    throw new WalletError("bad_payload", "Transaction payload must be 120 bytes.");
  }
  return bytes.slice(64, 96);
}

export function wipeWallet(wallet) {
  if (wallet?.secretKey instanceof Uint8Array) {
    wallet.secretKey.fill(0);
  }
}
