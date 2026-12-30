/**
 * Agent BV bot identity fingerprint.
 * Binds profileId, Thyreos ML-DSA-87 address, and the Base Sepolia ERC-8004
 * link. This is not an audit score and does not call xAI.
 */

import { taggedSha3, bytesToHex, hexToBytes } from "../shared/thyreos-client/wallet.mjs";

export const BOT_IDENTITY_DOMAIN = "abv/bot-identity/v1";
export const STAMP_TTL_SECONDS = 30 * 24 * 3600;
export const STAMP_RENEWAL_WINDOW_SECONDS = 7 * 24 * 3600;
export const BASE_SEPOLIA_ERC8004_REGISTRY = "8004a818bfb912233c491871b3d84c89a494bd9e";
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const REFUSED_SOURCE_CHAIN_IDS = new Set([1, 8453]);

const FORBIDDEN_KEY_FIELDS = new Set(["seed", "signing_key", "private_key", "sk", "secret_key"]);
const textEncoder = new TextEncoder();

export class BotIdentityError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "BotIdentityError";
    this.code = code;
  }
}

function reject(code, message) {
  throw new BotIdentityError(code, message);
}

export function assertVerifyOnly(obj) {
  walkVerifyOnly(obj);
}

function walkVerifyOnly(value) {
  if (value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) walkVerifyOnly(item);
    return;
  }
  if (typeof value !== "object") return;
  if (value instanceof Uint8Array) return;
  const keys = Object.keys(value);
  for (const key of keys) {
    if (FORBIDDEN_KEY_FIELDS.has(key)) {
      reject("signing_key_refused", "Secret key fields are refused. Provide verifying keys only.");
    }
  }
  for (const key of keys) {
    walkVerifyOnly(value[key]);
  }
}

function normalizeHex(value, length, code, label) {
  if (value instanceof Uint8Array) {
    if (value.length !== length) reject(code, `${label} must be ${length} bytes.`);
    return bytesToHex(value);
  }
  if (typeof value !== "string") reject(code, `${label} must be hex.`);
  const hex = value.trim().toLowerCase().replace(/^0x/, "");
  if (hex.length !== length * 2 || /[^0-9a-f]/.test(hex)) {
    reject(code, `${label} must be ${length * 2} hex characters.`);
  }
  return hex;
}

function decimalAgentId(value) {
  if (typeof value === "boolean" || value == null) {
    reject("bad_agent_id", "ERC-8004 agent id is required.");
  }
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) reject("bad_agent_id", "ERC-8004 agent id must be a non-negative integer.");
    n = BigInt(value);
  } else if (typeof value === "string") {
    const text = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(text)) n = BigInt(text);
    else if (/^[0-9]+$/.test(text)) n = BigInt(text);
    else reject("bad_agent_id", "ERC-8004 agent id must be a decimal or 0x integer.");
  } else {
    reject("bad_agent_id", "ERC-8004 agent id must be a decimal or 0x integer.");
  }
  if (n < 0n || n > 0xffffffffffffffffn) {
    reject("bad_agent_id", "ERC-8004 agent id must fit in 64 bits.");
  }
  return n.toString(10);
}

export function canonicalIdentityJson(fields) {
  const ordered = {
    botAddress: fields.botAddress,
    erc8004AgentId: fields.erc8004AgentId,
    erc8004Registry: fields.erc8004Registry,
    profileId: fields.profileId,
    sourceChainId: fields.sourceChainId,
  };
  const keys = Object.keys(ordered).sort();
  const sorted = {};
  for (const key of keys) sorted[key] = ordered[key];
  return JSON.stringify(sorted);
}

export function computeBotIdentityFingerprint({
  profileId,
  botAddressHex,
  botAddress,
  erc8004RegistryHex,
  erc8004Registry,
  erc8004AgentId,
  sourceChainId = BASE_SEPOLIA_CHAIN_ID,
} = {}) {
  if (typeof profileId !== "string" || !profileId || profileId !== profileId.trim() || profileId.includes("\0")) {
    reject("bad_bot_id", "profileId must be a non-empty trimmed string without NUL.");
  }
  const profileBytes = textEncoder.encode(profileId);
  if (profileBytes.length > 64) {
    reject("bad_bot_id", "profileId must be 1 to 64 UTF-8 bytes.");
  }
  const chainId = Number(sourceChainId);
  if (!Number.isInteger(chainId) || chainId < 0) {
    reject("bad_source_chain_id", "sourceChainId must be an unsigned integer.");
  }
  if (REFUSED_SOURCE_CHAIN_IDS.has(chainId)) {
    reject("mainnet_refused", "Mainnet source chains 1 and 8453 are refused.");
  }
  const identityPreimage = {
    botAddress: normalizeHex(botAddressHex ?? botAddress, 32, "bad_bot_address", "Bot Thyreos address"),
    erc8004AgentId: decimalAgentId(erc8004AgentId),
    erc8004Registry: normalizeHex(
      erc8004RegistryHex ?? erc8004Registry ?? BASE_SEPOLIA_ERC8004_REGISTRY,
      20,
      "bad_registry",
      "ERC-8004 registry",
    ),
    profileId,
    sourceChainId: chainId,
  };
  if (identityPreimage.erc8004Registry === "00".repeat(20)) {
    reject("bad_registry", "ERC-8004 registry must not be the zero address.");
  }
  const canonicalJson = canonicalIdentityJson(identityPreimage);
  const fingerprint = taggedSha3(BOT_IDENTITY_DOMAIN, textEncoder.encode(canonicalJson));
  return {
    fingerprint,
    fingerprintHash: bytesToHex(fingerprint),
    fingerprintHex: bytesToHex(fingerprint),
    canonicalJson,
    identityPreimage,
  };
}

export function fingerprintBytesFromHex(value) {
  if (value instanceof Uint8Array) {
    if (value.length !== 32) reject("bad_fingerprint", "Fingerprint must be 32 bytes.");
    return value;
  }
  return hexToBytes(normalizeHex(value, 32, "bad_fingerprint", "Fingerprint"));
}
