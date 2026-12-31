import { THYREOS_NETWORK } from '../shared/thyreos-client/network.mjs';
/**
 * Agent BV stamp v1 codec and commitment helper.
 * Byte layout matches cross_chain/stamp_v1.py. Mainnet source chains are refused.
 */

import {
  THYREOS,
  thyreosAddress,
  createKillSwitches,
  createSubmitTransport,
} from "../vendor/networkSeam.mjs";
import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import {
  bytesToHex,
  hexToBytes,
  taggedSha3,
} from "../shared/thyreos-client/wallet.mjs";

export { THYREOS, thyreosAddress, createKillSwitches, createSubmitTransport };

export const STAMP_DOMAIN = "abv/stamp/v1";
export const STAMP_VERSION = 1;
export const REFUSED_SOURCE_CHAIN_IDS = new Set([1, 8453]);
export const BOT_ID_MAX = 64;
export const SCORING_SOFTWARE = 1;
export const GRADE_ATTESTED = 1;
export const BASE_SEPOLIA_CHAIN_ID = 84532;

const FRIENDLY = {
  bad_stamp: "Stamp data is missing or not an object.",
  bad_thyreos_chain: "Thyreos chain id must be 32 bytes and not all zeros.",
  mainnet_refused: "Mainnet source chains 1 and 8453 are refused. Use Base Sepolia 84532.",
  bad_fingerprint: "Fingerprint must be 64 hex characters, with an optional 0x prefix.",
  bad_bot_id: "Bot ID must be 1 to 64 UTF-8 bytes, with no leading or trailing spaces and no NUL.",
  bad_scoring_mode: "Scoring mode must be 1 (software).",
  bad_grade: "Attestation grade must be 1.",
  bad_denied: "Denied must be 0 or 1.",
  bad_expiry: "Expiry must be strictly after the issue time.",
  bad_attestor: "Attestor must be a 32-byte Thyreos address that is not all zeros.",
  bad_erc8004: "ERC-8004 link needs an agent id and a 20-byte registry that is not all zeros.",
  bad_erc8004_partial: "Fill both the ERC-8004 agent id and the registry address, or leave both empty.",
  bad_registry: "ERC-8004 registry must be a 20-byte hex address that is not all zeros.",
  bad_source_chain_id: "Source chain id must be an unsigned 64-bit integer.",
  bad_issued_at: "Issue time must be an unsigned 64-bit integer.",
  bad_expires_at: "Expiry must be an unsigned 64-bit integer.",
  bad_sequence: "Sequence must be an unsigned 64-bit integer.",
  bad_allowlist_epoch: "Allowlist epoch must be an unsigned 64-bit integer.",
  bad_agent_id: "ERC-8004 agent id must be an unsigned 64-bit integer.",
  truncated: "Stamp bytes ended before a required field.",
  bad_version: "Stamp version must be 1.",
  trailing_bytes: "Stamp bytes have extra trailing data.",
  noncanonical: "Stamp bytes are not the canonical encoding.",
  bad_verifying_key: "Verifying key must be 2592 bytes.",
};

export class StampError extends Error {
  constructor(code, message) {
    super(message || FRIENDLY[code] || code);
    this.name = "StampError";
    this.code = code;
    this.friendly = FRIENDLY[code] || message || code;
  }
}

function reject(code) {
  throw new StampError(code);
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer?.(value)) {
    return new Uint8Array(value);
  }
  return null;
}

function exact(buf, length, code) {
  const bytes = asBytes(buf);
  if (!bytes || bytes.length !== length) reject(code);
  return bytes;
}

function u64(name, value) {
  if (typeof value === "boolean" || value === null || value === undefined) {
    reject(`bad_${name}`);
  }
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number") {
    if (!Number.isInteger(value)) reject(`bad_${name}`);
    n = BigInt(value);
  } else {
    reject(`bad_${name}`);
  }
  if (n < 0n || n > 0xffffffffffffffffn) reject(`bad_${name}`);
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function readU64(buf, offset) {
  if (offset + 8 > buf.length) reject("truncated");
  let n = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    n = (n << 8n) + BigInt(buf[offset + i]);
  }
  const asNumber = Number(n);
  return [Number.isSafeInteger(asNumber) ? asNumber : n, offset + 8];
}

function isZero(bytes) {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function botIdBytes(botId) {
  if (typeof botId !== "string") reject("bad_bot_id");
  if (botId !== botId.trim() || !botId || botId.includes("\0")) reject("bad_bot_id");
  const raw = new TextEncoder().encode(botId);
  if (raw.length > BOT_ID_MAX) reject("bad_bot_id");
  return raw;
}

export function normalizeFingerprint(value) {
  const bytes = asBytes(value);
  if (bytes) {
    if (bytes.length !== 32) reject("bad_fingerprint");
    return bytes;
  }
  if (typeof value !== "string") reject("bad_fingerprint");
  let text = value.trim().toLowerCase();
  if (text.startsWith("0x")) text = text.slice(2);
  if (text.length !== 64 || /[^0-9a-f]/.test(text)) reject("bad_fingerprint");
  return hexToBytes(text);
}

function parseHexOrBytes(value, length, code) {
  const bytes = asBytes(value);
  if (bytes) return exact(bytes, length, code);
  if (typeof value === "string") {
    try {
      return exact(hexToBytes(value), length, code);
    } catch {
      reject(code);
    }
  }
  reject(code);
}

const U64_MAX = 0xffffffffffffffffn;

export function parseErc8004AgentId(value) {
  if (typeof value === "boolean" || value === null || value === undefined) {
    reject("bad_agent_id");
  }
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number") {
    if (!Number.isInteger(value)) reject("bad_agent_id");
    n = BigInt(value);
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!text) reject("bad_agent_id");
    if (/^0x[0-9a-fA-F]+$/.test(text)) {
      n = BigInt(text);
    } else if (/^[0-9]+$/.test(text)) {
      n = BigInt(text);
    } else {
      reject("bad_agent_id");
    }
  } else {
    reject("bad_agent_id");
  }
  if (n < 0n || n > U64_MAX) reject("bad_agent_id");
  const asNumber = Number(n);
  return Number.isSafeInteger(asNumber) ? asNumber : n;
}

export function parseErc8004Registry(value) {
  const registry = parseHexOrBytes(value, 20, "bad_registry");
  if (isZero(registry)) reject("bad_registry");
  return registry;
}

export function normalizeErc8004Link(link) {
  if (link == null) return null;
  if (typeof link !== "object") reject("bad_erc8004");
  return {
    agentId: parseErc8004AgentId(link.agentId ?? link.agent_id),
    registry: parseErc8004Registry(link.registry),
  };
}

export function parseOptionalErc8004Fields(agentIdText, registryText) {
  const agent = String(agentIdText ?? "").trim();
  const registry = String(registryText ?? "").trim();
  if (!agent && !registry) return null;
  if (!agent || !registry) reject("bad_erc8004_partial");
  const link = normalizeErc8004Link({ agentId: agent, registry });
  return {
    agentId: link.agentId,
    registry: bytesToHex(link.registry),
  };
}

export function encodeStampBody(stamp) {
  if (!stamp || typeof stamp !== "object") reject("bad_stamp");
  const chain = parseHexOrBytes(
    stamp.thyreosChainId ?? stamp.thyreos_chain_id,
    32,
    "bad_thyreos_chain",
  );
  if (isZero(chain)) reject("bad_thyreos_chain");
  const sourceChainId = stamp.sourceChainId ?? stamp.source_chain_id;
  if (REFUSED_SOURCE_CHAIN_IDS.has(Number(sourceChainId))) reject("mainnet_refused");
  const fingerprint = normalizeFingerprint(stamp.fingerprintHash ?? stamp.fingerprint_hash ?? stamp.fingerprint);
  const bot = botIdBytes(stamp.botId ?? stamp.bot_id);
  const scoringMode = stamp.scoringMode ?? stamp.scoring_mode ?? SCORING_SOFTWARE;
  const grade = stamp.attestationGrade ?? stamp.attestation_grade ?? GRADE_ATTESTED;
  const denied = stamp.denied;
  if (scoringMode !== SCORING_SOFTWARE) reject("bad_scoring_mode");
  if (grade !== GRADE_ATTESTED) reject("bad_grade");
  if (denied !== 0 && denied !== 1) reject("bad_denied");
  const issuedAt = stamp.issuedAt ?? stamp.issued_at;
  const expiresAt = stamp.expiresAt ?? stamp.expires_at;
  const sequence = stamp.sequence;
  const allowlistEpoch = stamp.allowlistEpoch ?? stamp.allowlist_epoch;
  const issuedBytes = u64("issued_at", issuedAt);
  const expiresBytes = u64("expires_at", expiresAt);
  const sequenceBytes = u64("sequence", sequence);
  const epochBytes = u64("allowlist_epoch", allowlistEpoch);
  const issuedN = typeof issuedAt === "bigint" ? issuedAt : BigInt(issuedAt);
  const expiresN = typeof expiresAt === "bigint" ? expiresAt : BigInt(expiresAt);
  if (expiresN <= issuedN) reject("bad_expiry");
  const attestor = parseHexOrBytes(stamp.attestor, 32, "bad_attestor");
  if (isZero(attestor)) reject("bad_attestor");

  const parts = [];
  parts.push(Uint8Array.of(STAMP_VERSION));
  parts.push(chain);
  parts.push(u64("source_chain_id", sourceChainId));
  parts.push(fingerprint);
  parts.push(Uint8Array.of(bot.length));
  parts.push(bot);
  parts.push(Uint8Array.of(scoringMode, grade, denied));
  parts.push(issuedBytes, expiresBytes, sequenceBytes, epochBytes);
  parts.push(attestor);

  let link;
  try {
    link = normalizeErc8004Link(stamp.erc8004 ?? null);
  } catch (err) {
    if (err instanceof StampError && err.code === "bad_registry") {
      reject("bad_erc8004");
    }
    throw err;
  }
  if (link == null) {
    parts.push(Uint8Array.of(0));
  } else {
    parts.push(Uint8Array.of(1));
    parts.push(u64("agent_id", link.agentId));
    parts.push(link.registry);
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function decodeStampBody(buf) {
  const raw = asBytes(buf) ?? (typeof buf === "string" ? hexToBytes(buf) : null);
  if (!raw || raw.length === 0) reject("truncated");
  if (raw[0] !== 1) reject("bad_version");
  let offset = 1;
  if (offset + 32 > raw.length) reject("truncated");
  const chain = raw.slice(offset, offset + 32);
  offset += 32;
  let sourceChainId;
  [sourceChainId, offset] = readU64(raw, offset);
  if (offset + 32 > raw.length) reject("truncated");
  const fingerprint = raw.slice(offset, offset + 32);
  offset += 32;
  if (offset >= raw.length) reject("truncated");
  const botLen = raw[offset];
  offset += 1;
  if (botLen < 1 || offset + botLen > raw.length) reject("truncated");
  const botRaw = raw.slice(offset, offset + botLen);
  offset += botLen;
  if (botRaw.includes(0)) reject("bad_bot_id");
  let botId;
  try {
    botId = new TextDecoder("utf-8", { fatal: true }).decode(botRaw);
  } catch {
    reject("bad_bot_id");
  }
  if (offset + 3 > raw.length) reject("truncated");
  const scoringMode = raw[offset];
  const grade = raw[offset + 1];
  const denied = raw[offset + 2];
  offset += 3;
  let issuedAt;
  let expiresAt;
  let sequence;
  let epoch;
  [issuedAt, offset] = readU64(raw, offset);
  [expiresAt, offset] = readU64(raw, offset);
  [sequence, offset] = readU64(raw, offset);
  [epoch, offset] = readU64(raw, offset);
  if (offset + 32 > raw.length) reject("truncated");
  const attestor = raw.slice(offset, offset + 32);
  offset += 32;
  if (offset >= raw.length) reject("truncated");
  const flag = raw[offset];
  offset += 1;
  let erc8004 = null;
  if (flag === 1) {
    let agentId;
    [agentId, offset] = readU64(raw, offset);
    if (offset + 20 !== raw.length) reject("truncated");
    erc8004 = { agentId, registry: raw.slice(offset, offset + 20) };
  } else if (flag !== 0 || offset !== raw.length) {
    reject("trailing_bytes");
  }
  const stamp = {
    thyreosChainId: chain,
    sourceChainId,
    fingerprintHash: fingerprint,
    botId,
    scoringMode,
    attestationGrade: grade,
    denied,
    issuedAt,
    expiresAt,
    sequence,
    allowlistEpoch: epoch,
    attestor,
    erc8004,
  };
  const encoded = encodeStampBody(stamp);
  if (encoded.length !== raw.length || encoded.some((byte, i) => byte !== raw[i])) {
    reject("noncanonical");
  }
  return stamp;
}

export function stampCommitment(stampBodyBytes) {
  const body = asBytes(stampBodyBytes);
  if (!body || body.length === 0) reject("bad_stamp");
  return taggedSha3(STAMP_DOMAIN, body);
}

export function stampCommitmentHex(stampBodyBytes) {
  return bytesToHex(stampCommitment(stampBodyBytes));
}

export function buildAgentBvStamp({
  botId,
  fingerprint,
  sourceChainId,
  attestorHex,
  issuedAt,
  expiresAt,
  sequence,
  allowlistEpoch,
  denied = 0,
  erc8004 = null,
  thyreosChainId = PINNED_CHAIN_ID,
} = {}) {
  try {
    const stamp = {
      thyreosChainId,
      sourceChainId,
      fingerprintHash: normalizeFingerprint(fingerprint),
      botId,
      scoringMode: SCORING_SOFTWARE,
      attestationGrade: GRADE_ATTESTED,
      denied,
      issuedAt,
      expiresAt,
      sequence,
      allowlistEpoch,
      attestor: attestorHex,
      erc8004,
    };
    const body = encodeStampBody(stamp);
    const commitment = stampCommitment(body);
    return {
      stamp: decodeStampBody(body),
      body,
      bodyHex: bytesToHex(body),
      commitment,
      commitmentHex: bytesToHex(commitment),
    };
  } catch (err) {
    if (err instanceof StampError) {
      err.message = `${err.friendly} (${err.code})`;
      throw err;
    }
    throw err;
  }
}

export function createAgentBvSubmitGate() {
  const killSwitches = createKillSwitches();
  const transport = createSubmitTransport({
    killSwitches,
    send: async (network, payload) => {
      if (network !== THYREOS) {
        throw Object.assign(new Error("Only " + THYREOS_NETWORK.name + " submit is allowed."), {
          code: "wrong_network",
        });
      }
      return payload;
    },
  });
  return { killSwitches, transport, network: THYREOS };
}
