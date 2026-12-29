/**
 * Durable Agent BV stamp store.
 * File, snapshot, and Cloudflare KV backends share one JSON record format.
 * Verify-only: secret key fields are refused on every load and write.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { bytesToHex, hexToBytes, taggedSha3 } from "../shared/thyreos-client/wallet.mjs";
import { assertVerifyOnly } from "./botIdentity.mjs";

export const STAMP_STORE_VERSION = 1;
export const KV_STORE_KEY = "agentbv-stamp-store";
export const KV_LAYOUT_KEY = "layout:agentbv-stamp-kv";
export const KV_DENYLIST_KEY = "denylist:agentbv-stamp-kv";
export const KV_LAYOUT_VERSION_V1 = 1;
export const KV_LAYOUT_ID_V1 = "agentbv-stamp-kv/v1";
export const KV_LAYOUT_VERSION = 2;
export const KV_LAYOUT_ID = "agentbv-stamp-kv/v2";
export const KV_FP_PREFIX = "fp:";
export const KV_BOT_PREFIX = "bot:";
export const KV_ADDR_PREFIX = "addr:";

function emptyState() {
  return { version: STAMP_STORE_VERSION, records: {}, denylist: [] };
}

function badDenylist(message) {
  return Object.assign(new Error(message), { code: "bad_denylist" });
}

export function normalizeDenylist(denylist, { required = false } = {}) {
  if (denylist == null) {
    if (required) throw badDenylist("Stamp store denylist is missing.");
    return [];
  }
  if (!Array.isArray(denylist)) {
    throw badDenylist("Stamp store denylist is corrupt.");
  }
  const seen = new Set();
  for (const item of denylist) {
    let hex;
    try {
      hex = normalizeFingerprintHex(item);
    } catch {
      throw badDenylist("Stamp store denylist is corrupt.");
    }
    seen.add(hex);
  }
  return [...seen].sort();
}

export function unionDenylist(left, right) {
  return normalizeDenylist([...(left || []), ...(right || [])]);
}

function addFingerprintValue(target, value) {
  if (value == null || value === "") return;
  try {
    target.add(normalizeFingerprintHex(value));
  } catch {
    // Ignore malformed historical fingerprints; valid ones still match.
  }
}

export function recordFingerprints(record) {
  const fingerprints = new Set();
  if (!record || typeof record !== "object") return fingerprints;
  addFingerprintValue(fingerprints, record.fingerprintHash);
  addFingerprintValue(fingerprints, record.fingerprint);
  addFingerprintValue(fingerprints, record.stamp?.fingerprintHash);
  addFingerprintValue(fingerprints, record.stamp?.fingerprint);
  for (const entry of Array.isArray(record.history) ? record.history : []) {
    if (!entry || typeof entry !== "object") continue;
    addFingerprintValue(fingerprints, entry.fingerprintHash);
    addFingerprintValue(fingerprints, entry.fingerprint);
    addFingerprintValue(fingerprints, entry.stamp?.fingerprintHash);
    addFingerprintValue(fingerprints, entry.stamp?.fingerprint);
  }
  return fingerprints;
}

export function recordHasFingerprint(record, fingerprintHex) {
  const key = normalizeFingerprintHex(fingerprintHex);
  return recordFingerprints(record).has(key);
}

function normalizeFingerprintHex(value) {
  if (value instanceof Uint8Array) {
    if (value.length !== 32) {
      throw Object.assign(new Error("Fingerprint must be 32 bytes."), { code: "bad_fingerprint" });
    }
    return bytesToHex(value);
  }
  const hex = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (hex.length !== 64 || /[^0-9a-f]/.test(hex)) {
    throw Object.assign(new Error("Fingerprint must be 64 hex characters."), { code: "bad_fingerprint" });
  }
  return hex;
}

function normalizeAddressHex(value) {
  const hex = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (hex.length !== 64 || /[^0-9a-f]/.test(hex)) {
    throw Object.assign(new Error("Bot address must be 64 hex characters."), { code: "bad_bot_address" });
  }
  return hex;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function badStore(message) {
  return Object.assign(new Error(message), { code: "bad_store" });
}

function collectParsedRecords(records) {
  const collected = [];
  if (Array.isArray(records)) {
    for (const record of records) collected.push(normalizeRecord(record));
    return collected;
  }
  if (records && typeof records === "object") {
    for (const record of Object.values(records)) collected.push(normalizeRecord(record));
    return collected;
  }
  throw badStore("Stamp store JSON is not a recognized snapshot.");
}

function stateFromRecords(records, denylist) {
  const state = emptyState();
  for (const record of consolidateStampRecords(records)) {
    state.records[record.fingerprintHash] = record;
  }
  if (denylist !== undefined) state.denylist = denylist;
  return state;
}

function parseState(raw) {
  if (raw == null) {
    throw badStore("Stamp store is missing.");
  }
  if (typeof raw === "string") {
    if (raw.trim() === "") {
      throw badStore("Stamp store JSON is empty.");
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw badStore("Stamp store JSON is unreadable.");
    }
    return parseState(parsed);
  }
  const parsed = raw;
  assertVerifyOnly(parsed);
  if (Array.isArray(parsed)) {
    return stateFromRecords(collectParsedRecords(parsed));
  }
  if (parsed && typeof parsed === "object" && parsed.records && typeof parsed.records === "object") {
    const denylist = Object.prototype.hasOwnProperty.call(parsed, "denylist")
      ? normalizeDenylist(parsed.denylist, { required: true })
      : undefined;
    return stateFromRecords(collectParsedRecords(parsed.records), denylist);
  }
  throw badStore("Stamp store JSON is not a recognized snapshot.");
}

function stampToJson(stamp) {
  if (!stamp || typeof stamp !== "object") return stamp;
  const erc = stamp.erc8004;
  return {
    thyreosChainId: hexField(stamp.thyreosChainId ?? stamp.thyreos_chain_id, 32),
    sourceChainId: Number(stamp.sourceChainId ?? stamp.source_chain_id),
    fingerprintHash: hexField(stamp.fingerprintHash ?? stamp.fingerprint_hash ?? stamp.fingerprint, 32),
    botId: stamp.botId ?? stamp.bot_id,
    scoringMode: stamp.scoringMode ?? stamp.scoring_mode ?? 1,
    attestationGrade: stamp.attestationGrade ?? stamp.attestation_grade ?? 1,
    denied: stamp.denied,
    issuedAt: Number(stamp.issuedAt ?? stamp.issued_at),
    expiresAt: Number(stamp.expiresAt ?? stamp.expires_at),
    sequence: Number(stamp.sequence),
    allowlistEpoch: Number(stamp.allowlistEpoch ?? stamp.allowlist_epoch),
    attestor: hexField(stamp.attestor, 32),
    erc8004: erc
      ? {
          agentId: Number(erc.agentId ?? erc.agent_id),
          registry: hexField(erc.registry, 20),
        }
      : null,
  };
}

function hexField(value, length) {
  if (value instanceof Uint8Array) {
    if (length != null && value.length !== length) {
      throw Object.assign(new Error("Hex field has the wrong length."), { code: "bad_record" });
    }
    return bytesToHex(value);
  }
  const hex = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (!hex || hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) {
    throw Object.assign(new Error("Hex field is invalid."), { code: "bad_record" });
  }
  if (length != null && hex.length !== length * 2) {
    throw Object.assign(new Error("Hex field has the wrong length."), { code: "bad_record" });
  }
  return hex;
}

function normalizeRecord(record) {
  if (!record || typeof record !== "object") {
    throw Object.assign(new Error("Stamp record must be an object."), { code: "bad_record" });
  }
  assertVerifyOnly(record);
  const fingerprintHash = normalizeFingerprintHex(record.fingerprintHash ?? record.fingerprint);
  const identityPreimage = record.identityPreimage || {};
  assertVerifyOnly(identityPreimage);
  const botAddress = identityPreimage.botAddress
    ? normalizeAddressHex(identityPreimage.botAddress)
    : record.botAddress
      ? normalizeAddressHex(record.botAddress)
      : null;
  return {
    botId: record.botId,
    botAddress,
    fingerprintHash,
    identityPreimage: {
      botAddress: identityPreimage.botAddress
        ? normalizeAddressHex(identityPreimage.botAddress)
        : botAddress,
      erc8004AgentId: String(identityPreimage.erc8004AgentId ?? ""),
      erc8004Registry: identityPreimage.erc8004Registry
        ? hexField(identityPreimage.erc8004Registry, 20)
        : undefined,
      profileId: identityPreimage.profileId ?? record.botId,
      sourceChainId: Number(identityPreimage.sourceChainId ?? 84532),
    },
    stamp: stampToJson(record.stamp),
    bodyHex: hexField(record.bodyHex),
    commitmentHex: record.commitmentHex ? hexField(record.commitmentHex, 32) : null,
    attestorVerifyingKeyHex: record.attestorVerifyingKeyHex
      ? hexField(record.attestorVerifyingKeyHex, 2592)
      : null,
    signatureHex: record.signatureHex ? hexField(record.signatureHex, 4627) : null,
    txHash: record.txHash ? hexField(record.txHash, 32) : null,
    blockHeight: record.blockHeight ?? null,
    anchoredAt: record.anchoredAt ?? null,
    priorSequence: record.priorSequence ?? null,
    history: Array.isArray(record.history) ? record.history : [],
    denied: record.denied,
    revoked: record.revoked,
  };
}

export function recordIsDenied(record) {
  if (!record || typeof record !== "object") return false;
  if (Number(record.stamp?.denied) === 1) return true;
  if (record.denied === 1 || record.denied === true || record.denied === "1") return true;
  if (record.revoked === true || record.revoked === 1 || record.revoked === "1") return true;
  if (record.stamp?.revoked === true || Number(record.stamp?.revoked) === 1) return true;
  return false;
}

export function botIdOf(record) {
  return record?.botId || record?.identityPreimage?.profileId || null;
}

export function recordSequence(record) {
  const sequence = Number(record?.stamp?.sequence ?? 0);
  return Number.isFinite(sequence) ? sequence : 0;
}

export function historyEntryFromRecord(record) {
  return {
    sequence: recordSequence(record),
    commitmentHex: record?.commitmentHex ?? null,
    txHash: record?.txHash ?? null,
    expiresAt: record?.stamp?.expiresAt ?? null,
    denied: recordIsDenied(record) ? 1 : 0,
    botAddress: record?.botAddress || record?.identityPreimage?.botAddress || null,
    fingerprintHash: record?.fingerprintHash ?? null,
  };
}

function historyEntryKey(entry) {
  return JSON.stringify({
    sequence: entry?.sequence ?? null,
    fingerprintHash: entry?.fingerprintHash ?? null,
    botAddress: entry?.botAddress ?? null,
    commitmentHex: entry?.commitmentHex ?? null,
    txHash: entry?.txHash ?? null,
    action: entry?.action ?? null,
    at: entry?.at ?? null,
    priorSequence: entry?.priorSequence ?? null,
  });
}

function recordsEquivalent(left, right) {
  return (
    left.fingerprintHash === right.fingerprintHash &&
    botIdOf(left) === botIdOf(right) &&
    String(left.bodyHex || "") === String(right.bodyHex || "") &&
    recordIsDenied(left) === recordIsDenied(right) &&
    currentBotAddressSafe(left) === currentBotAddressSafe(right) &&
    recordSequence(left) === recordSequence(right)
  );
}

function currentBotAddressSafe(record) {
  try {
    return currentBotAddress(record);
  } catch {
    return null;
  }
}

export function mergeRecordHistory(winner, records) {
  const merged = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry || typeof entry !== "object") return;
    const key = historyEntryKey(entry);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(clone(entry));
  };
  for (const record of records) {
    for (const entry of Array.isArray(record?.history) ? record.history : []) add(entry);
  }
  for (const record of records) {
    if (!record || recordsEquivalent(record, winner)) continue;
    add(historyEntryFromRecord(record));
  }
  return merged;
}

export function selectCurrentRecord(records) {
  if (!Array.isArray(records) || records.length === 0) return null;
  const maxSequence = Math.max(...records.map((record) => recordSequence(record)));
  const latest = records.filter((record) => recordSequence(record) === maxSequence);
  const distinct = [];
  for (const record of latest) {
    if (!distinct.some((item) => recordsEquivalent(item, record))) distinct.push(record);
  }
  if (distinct.length !== 1) {
    throw badStore("Stamp store has ambiguous records for one bot.");
  }
  return distinct[0];
}

export function consolidateStampRecords(records) {
  const groups = new Map();
  const ungrouped = [];
  for (const record of Array.isArray(records) ? records : []) {
    const botId = botIdOf(record);
    if (!botId) {
      ungrouped.push(record);
      continue;
    }
    if (!groups.has(botId)) groups.set(botId, []);
    groups.get(botId).push(record);
  }
  const consolidated = [];
  for (const group of groups.values()) {
    const winner = clone(selectCurrentRecord(group));
    winner.history = mergeRecordHistory(winner, group);
    consolidated.push(winner);
  }
  const fingerprints = new Set(consolidated.map((record) => record.fingerprintHash));
  for (const record of ungrouped) {
    if (fingerprints.has(record.fingerprintHash)) {
      throw badStore("Stamp store has ambiguous records for one bot.");
    }
    fingerprints.add(record.fingerprintHash);
    consolidated.push(record);
  }
  return consolidated;
}

function recordsForBot(records, botId) {
  if (!botId) return [];
  return records.filter((record) => botIdOf(record) === botId);
}

function assertNoSharedBotAddress(records) {
  const owners = new Map();
  for (const record of records) {
    const botId = botIdOf(record);
    const addresses = recordBotAddresses(record, { strict: true });
    const current = currentBotAddressSafe(record);
    if (current) addresses.add(current);
    for (const address of addresses) {
      const existing = owners.get(address);
      if (existing && existing !== botId) {
        throw layoutError("Two different bots share the same Thyreos address.", "bot_address_conflict");
      }
      owners.set(address, botId);
    }
  }
}

function replaceBotRecord(records, incoming) {
  const botId = botIdOf(incoming);
  const related = recordsForBot(records, botId);
  const others = records.filter((record) => !related.includes(record) && record.fingerprintHash !== incoming.fingerprintHash);
  const next = clone(incoming);
  next.history = mergeRecordHistory(next, [...related, next]);
  const replaced = [...others, next];
  assertNoSharedBotAddress(replaced);
  return replaced;
}

function recordBotAddresses(record, { strict = false } = {}) {
  const addresses = new Set();
  const add = (value) => {
    if (!value) return;
    try {
      addresses.add(normalizeAddressHex(value));
    } catch (err) {
      if (strict) throw err;
      // Ignore malformed historical addresses; current lookup still uses valid ones.
    }
  };
  add(record?.botAddress);
  add(record?.identityPreimage?.botAddress);
  for (const entry of Array.isArray(record?.history) ? record.history : []) {
    if (!entry || typeof entry !== "object") continue;
    add(entry.botAddress);
    add(entry.identityPreimage?.botAddress);
  }
  return addresses;
}

function currentBotAddress(record) {
  if (record?.botAddress) return normalizeAddressHex(record.botAddress);
  if (record?.identityPreimage?.botAddress) return normalizeAddressHex(record.identityPreimage.botAddress);
  return null;
}

function layoutError(message, code = "bot_key_lookup_failed") {
  return Object.assign(new Error(message), { code });
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function layoutGeneration(records, addressIndex, denylist = []) {
  const payload = JSON.stringify({
    fingerprints: records.map((record) => record.fingerprintHash).sort(),
    addresses: [...addressIndex.keys()].sort(),
    denylist: sortedUnique(denylist),
    records: records
      .slice()
      .sort((left, right) => left.fingerprintHash.localeCompare(right.fingerprintHash))
      .map((record) => ({
        fingerprintHash: record.fingerprintHash,
        botId: record.botId ?? null,
        botAddress: currentBotAddress(record),
        history: Array.isArray(record.history) ? record.history : [],
      })),
  });
  return bytesToHex(taggedSha3("abv/stamp-kv-layout/v2", new TextEncoder().encode(payload)));
}

function indexAddresses(records) {
  const addressIndex = new Map();
  for (const record of records) {
    const fingerprintHash = normalizeFingerprintHex(record.fingerprintHash);
    const botId = record.botId ?? record.identityPreimage?.profileId ?? null;
    const current = currentBotAddress(record);
    const addresses = recordBotAddresses(record, { strict: true });
    if (current) addresses.add(current);
    for (const address of addresses) {
      const existing = addressIndex.get(address);
      if (existing && (existing.fingerprintHash !== fingerprintHash || existing.botId !== botId)) {
        throw layoutError(
          "Two different bots share the same Thyreos address.",
          "bot_address_conflict",
        );
      }
      addressIndex.set(address, {
        fingerprintHash,
        botId,
        addressRole: current === address ? "current" : "history",
        record,
      });
    }
  }
  return addressIndex;
}

function kvEnvelope({ generation, kind, record, address = null, addressRole = null }) {
  return {
    version: KV_LAYOUT_VERSION,
    layout: KV_LAYOUT_ID,
    generation,
    kind,
    fingerprintHash: record.fingerprintHash,
    botId: record.botId ?? null,
    address,
    addressRole,
    record,
  };
}

function denylistEnvelope({ generation, denylist }) {
  return {
    version: KV_LAYOUT_VERSION,
    layout: KV_LAYOUT_ID,
    generation,
    kind: "denylist",
    denylist,
    denylistCount: denylist.length,
  };
}

export function buildKvLayoutFromRecords(rawRecords, rawDenylist = []) {
  const records = consolidateStampRecords(
    (Array.isArray(rawRecords) ? rawRecords : []).map((record) => normalizeRecord(record)),
  );
  const denylist = normalizeDenylist(rawDenylist);
  const fingerprints = new Set();
  const botIds = new Set();
  for (const record of records) {
    if (fingerprints.has(record.fingerprintHash)) {
      throw layoutError("Duplicate fingerprint in stamp store.", "bot_address_conflict");
    }
    fingerprints.add(record.fingerprintHash);
    if (record.botId) {
      if (botIds.has(record.botId)) {
        throw layoutError("Duplicate bot id in stamp store.", "bot_address_conflict");
      }
      botIds.add(record.botId);
    }
  }
  const addressIndex = indexAddresses(records);
  const generation = layoutGeneration(records, addressIndex, denylist);
  const layout = {
    version: KV_LAYOUT_VERSION,
    layout: KV_LAYOUT_ID,
    generation,
    recordCount: records.length,
    addressCount: addressIndex.size,
    denylistCount: denylist.length,
    fingerprints: sortedUnique(records.map((record) => record.fingerprintHash)),
    botIds: sortedUnique(records.map((record) => record.botId).filter(Boolean)),
    addresses: sortedUnique([...addressIndex.keys()]),
    denylist,
  };
  const entries = [];
  for (const record of records) {
    const json = JSON.stringify(
      kvEnvelope({ generation, kind: "record", record, address: currentBotAddress(record) }),
    );
    entries.push({ key: `${KV_FP_PREFIX}${record.fingerprintHash}`, value: json });
    if (record.botId) entries.push({ key: `${KV_BOT_PREFIX}${record.botId}`, value: json });
  }
  for (const [address, info] of addressIndex.entries()) {
    entries.push({
      key: `${KV_ADDR_PREFIX}${address}`,
      value: JSON.stringify(
        kvEnvelope({
          generation,
          kind: "address",
          record: info.record,
          address,
          addressRole: info.addressRole,
        }),
      ),
    });
  }
  entries.push({
    key: KV_DENYLIST_KEY,
    value: JSON.stringify(denylistEnvelope({ generation, denylist })),
  });
  entries.push({ key: KV_LAYOUT_KEY, value: JSON.stringify(layout) });
  return { layout, entries, records, denylist };
}

function parseLayoutMarker(raw) {
  if (raw == null || raw === "") {
    throw layoutError("Stamp KV layout marker is missing.");
  }
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw layoutError("Stamp KV layout marker is unreadable.");
  }
  assertVerifyOnly(parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw layoutError("Stamp KV layout marker is invalid.");
  }
  const isV1 = parsed.version === KV_LAYOUT_VERSION_V1 && parsed.layout === KV_LAYOUT_ID_V1;
  const isV2 = parsed.version === KV_LAYOUT_VERSION && parsed.layout === KV_LAYOUT_ID;
  if (!isV1 && !isV2) {
    throw layoutError("Stamp KV layout version is unknown.");
  }
  if (typeof parsed.generation !== "string" || parsed.generation.length !== 64) {
    throw layoutError("Stamp KV layout generation is missing.");
  }
  if (!Array.isArray(parsed.fingerprints) || !Array.isArray(parsed.addresses) || !Array.isArray(parsed.botIds)) {
    throw layoutError("Stamp KV layout lists are missing.");
  }
  if (Number(parsed.recordCount) !== parsed.fingerprints.length) {
    throw layoutError("Stamp KV layout record count is inconsistent.");
  }
  if (Number(parsed.addressCount) !== parsed.addresses.length) {
    throw layoutError("Stamp KV layout address count is inconsistent.");
  }
  if (isV2) {
    if (!Object.prototype.hasOwnProperty.call(parsed, "denylist")) {
      throw layoutError("Stamp KV layout denylist is missing.");
    }
    try {
      parsed.denylist = normalizeDenylist(parsed.denylist, { required: true });
    } catch (err) {
      throw layoutError(err?.message || "Stamp KV layout denylist is corrupt.");
    }
    if (Number(parsed.denylistCount) !== parsed.denylist.length) {
      throw layoutError("Stamp KV layout denylist count is inconsistent.");
    }
  } else if (Object.prototype.hasOwnProperty.call(parsed, "denylist")) {
    try {
      parsed.denylist = normalizeDenylist(parsed.denylist, { required: true });
    } catch (err) {
      throw layoutError(err?.message || "Stamp KV layout denylist is corrupt.");
    }
  }
  return parsed;
}

function parseKvEnvelope(raw, expected) {
  if (raw == null) return null;
  if (raw === "") {
    throw layoutError("Stamp KV entry is unreadable.");
  }
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw layoutError("Stamp KV entry is unreadable.");
  }
  assertVerifyOnly(parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw layoutError("Stamp KV entry is invalid.");
  }
  const isV1 = parsed.version === KV_LAYOUT_VERSION_V1 && parsed.layout === KV_LAYOUT_ID_V1;
  const isV2 = parsed.version === KV_LAYOUT_VERSION && parsed.layout === KV_LAYOUT_ID;
  if (!isV1 && !isV2) {
    throw layoutError("Stamp KV entry layout version is unknown.");
  }
  if (expected.layoutVersion != null && parsed.version !== expected.layoutVersion) {
    throw layoutError("Stamp KV entry layout version does not match the layout marker.");
  }
  if (expected.layoutId && parsed.layout !== expected.layoutId) {
    throw layoutError("Stamp KV entry layout id does not match the layout marker.");
  }
  if (parsed.generation !== expected.generation) {
    throw layoutError("Stamp KV entry generation does not match the layout marker.");
  }
  const record = parsed.record && typeof parsed.record === "object" ? normalizeRecord(parsed.record) : null;
  if (!record) throw layoutError("Stamp KV entry record is missing.");
  if (parsed.fingerprintHash && normalizeFingerprintHex(parsed.fingerprintHash) !== record.fingerprintHash) {
    throw layoutError("Stamp KV entry fingerprint does not match the record.");
  }
  if (expected.fingerprintHash && record.fingerprintHash !== expected.fingerprintHash) {
    throw layoutError("Stamp KV entry does not match the fingerprint key.");
  }
  if (expected.botId && record.botId !== expected.botId) {
    throw layoutError("Stamp KV entry does not match the bot key.");
  }
  if (expected.address) {
    const address = normalizeAddressHex(expected.address);
    if (!parsed.address || normalizeAddressHex(parsed.address) !== address) {
      throw layoutError("Stamp KV address entry does not match the address key.");
    }
    if (!recordHasBotAddress(record, address)) {
      throw layoutError("Stamp KV address entry record does not contain the keyed address.");
    }
    const current = currentBotAddress(record);
    const role = current === address ? "current" : "history";
    if (parsed.addressRole && parsed.addressRole !== role) {
      throw layoutError("Stamp KV address entry role is inconsistent.");
    }
  }
  return { envelope: parsed, record };
}

export function recordHasBotAddress(record, botAddressHex) {
  const address = normalizeAddressHex(botAddressHex);
  return recordBotAddresses(record).has(address);
}

export async function knownBotAddressInStore(store, botAddressHex) {
  if (!store) {
    throw Object.assign(new Error("Stamp store is missing."), { code: "stamp_store_unconfigured" });
  }
  const address = normalizeAddressHex(botAddressHex);
  if (typeof store.lookupKnownBotAddress === "function") {
    return store.lookupKnownBotAddress(address);
  }
  let scanned = false;
  if (typeof store.listRecords === "function") {
    const records = await store.listRecords();
    scanned = true;
    if (!Array.isArray(records)) {
      throw Object.assign(new Error("Stamp store records are unreadable."), {
        code: "bot_key_lookup_failed",
      });
    }
    for (const record of records) {
      if (!record || typeof record !== "object") {
        throw Object.assign(new Error("Stamp record is unreadable."), { code: "bot_key_lookup_failed" });
      }
      assertVerifyOnly(record);
      if (recordHasBotAddress(record, address)) return true;
    }
  }
  if (typeof store.loadStampByBotAddress === "function") {
    const loaded = await store.loadStampByBotAddress(address);
    scanned = true;
    if (loaded?.record) {
      assertVerifyOnly(loaded.record);
      if (recordHasBotAddress(loaded.record, address)) return true;
    }
  }
  if (!scanned) {
    throw Object.assign(new Error("Stamp store cannot look up bot keys."), {
      code: "bot_key_lookup_failed",
    });
  }
  return false;
}

function loadResult(record) {
  if (!record) return null;
  return {
    body: hexToBytes(record.bodyHex),
    bodyHex: record.bodyHex,
    priorSequence: record.priorSequence ?? null,
    txHash: record.txHash ?? null,
    commitmentHex: record.commitmentHex ?? null,
    record: clone(record),
  };
}

function createMemoryBackend(initial) {
  let state = parseState(initial);
  return {
    async read() {
      assertVerifyOnly(state);
      return clone(state);
    },
    async write(next) {
      assertVerifyOnly(next);
      state = parseState(next);
    },
  };
}

function wrapStore(backend) {
  async function readState() {
    const state = await backend.read();
    assertVerifyOnly(state);
    return parseState(state);
  }

  async function writeState(state) {
    assertVerifyOnly(state);
    await backend.write(state);
  }

  function indexRecord(state, record) {
    state.records[record.fingerprintHash] = record;
  }

  return {
    async loadStamp(fingerprintHex) {
      const state = await readState();
      const key = normalizeFingerprintHex(fingerprintHex);
      const record = state.records[key] || null;
      if (record) assertVerifyOnly(record);
      return loadResult(record);
    },
    async loadStampByBotId(botId) {
      const state = await readState();
      const record = Object.values(state.records).find((item) => botIdOf(item) === botId) || null;
      if (record) assertVerifyOnly(record);
      return loadResult(record);
    },
    async loadStampByBotAddress(botAddressHex) {
      const state = await readState();
      const address = normalizeAddressHex(botAddressHex);
      const record =
        Object.values(state.records).find((item) => currentBotAddressSafe(item) === address) || null;
      if (record) assertVerifyOnly(record);
      return loadResult(record);
    },
    async putRecord(record) {
      assertVerifyOnly(record);
      const normalized = normalizeRecord(record);
      const state = await readState();
      const replaced = replaceBotRecord(Object.values(state.records), normalized);
      state.records = {};
      for (const item of replaced) indexRecord(state, item);
      await writeState(state);
      return clone(state.records[normalized.fingerprintHash]);
    },
    async listRecords() {
      const state = await readState();
      return Object.values(state.records).map((record) => {
        assertVerifyOnly(record);
        return clone(record);
      });
    },
    async snapshot() {
      return readState();
    },
    async loadDenylist() {
      const state = await readState();
      return clone(state.denylist || []);
    },
    async addDenylistEntries(entries) {
      const added = normalizeDenylist(entries, { required: true });
      const state = await readState();
      state.denylist = unionDenylist(state.denylist, added);
      await writeState(state);
      return clone(state.denylist);
    },
    async removeDenylistEntry(fingerprintHex) {
      const key = normalizeFingerprintHex(fingerprintHex);
      const state = await readState();
      state.denylist = (state.denylist || []).filter((item) => item !== key);
      await writeState(state);
      return clone(state.denylist);
    },
  };
}

export function createSnapshotStampStore(recordsOrJson) {
  const initial = arguments.length === 0 || recordsOrJson === undefined ? emptyState() : recordsOrJson;
  return wrapStore(createMemoryBackend(initial));
}

function isRelevantStampKvKey(key) {
  return (
    key === KV_LAYOUT_KEY ||
    key === KV_STORE_KEY ||
    key === KV_DENYLIST_KEY ||
    key.startsWith(KV_FP_PREFIX) ||
    key.startsWith(KV_BOT_PREFIX) ||
    key.startsWith(KV_ADDR_PREFIX)
  );
}

async function listKvKeyNames(kvNamespace) {
  if (!kvNamespace || typeof kvNamespace.list !== "function") return null;
  const names = [];
  let cursor;
  for (let pageCount = 0; pageCount < 10000; pageCount += 1) {
    let page;
    try {
      page = cursor ? await kvNamespace.list({ cursor }) : await kvNamespace.list();
    } catch (err) {
      throw layoutError(err?.message || "Stamp KV list failed.");
    }
    const keys = Array.isArray(page) ? page : page?.keys;
    if (!Array.isArray(keys)) {
      throw layoutError("Stamp KV list result is unreadable.");
    }
    for (const entry of keys) {
      const name = typeof entry === "string" ? entry : entry?.name;
      if (typeof name !== "string" || !name) {
        throw layoutError("Stamp KV list entry is unreadable.");
      }
      names.push(name);
    }
    const complete = Array.isArray(page) || page?.list_complete !== false;
    if (complete || !page?.cursor) return names;
    cursor = page.cursor;
  }
  throw layoutError("Stamp KV list did not complete.");
}

async function kvGet(kvNamespace, key) {
  try {
    return await kvNamespace.get(key);
  } catch (err) {
    throw layoutError(err?.message || "Stamp KV read failed.");
  }
}

export function createKvStampStore(kvNamespace, options = {}) {
  if (!kvNamespace || typeof kvNamespace.get !== "function" || typeof kvNamespace.put !== "function") {
    throw Object.assign(new Error("A Cloudflare KV namespace with get and put is required."), {
      code: "bad_kv",
    });
  }
  const allowInitialize = options?.allowInitialize === true;

  async function readLayout() {
    return parseLayoutMarker(await kvGet(kvNamespace, KV_LAYOUT_KEY));
  }

  async function loadDenylistFromLayout(layout) {
    if (layout.version === KV_LAYOUT_VERSION_V1) {
      const leftover = await kvGet(kvNamespace, KV_DENYLIST_KEY);
      if (leftover != null && leftover !== "") {
        throw layoutError("Stamp KV denylist key is present without a v2 layout marker.");
      }
      if (Object.prototype.hasOwnProperty.call(layout, "denylist")) {
        return normalizeDenylist(layout.denylist, { required: true });
      }
      return [];
    }
    const raw = await kvGet(kvNamespace, KV_DENYLIST_KEY);
    if (raw == null || raw === "") {
      throw layoutError("Stamp KV denylist is missing.");
    }
    let parsed;
    try {
      parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      throw layoutError("Stamp KV denylist is unreadable.");
    }
    assertVerifyOnly(parsed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw layoutError("Stamp KV denylist is invalid.");
    }
    if (parsed.version !== KV_LAYOUT_VERSION || parsed.layout !== KV_LAYOUT_ID) {
      throw layoutError("Stamp KV denylist layout version is unknown.");
    }
    if (parsed.generation !== layout.generation) {
      throw layoutError("Stamp KV denylist generation does not match the layout marker.");
    }
    let denylist;
    try {
      denylist = normalizeDenylist(parsed.denylist, { required: true });
    } catch (err) {
      throw layoutError(err?.message || "Stamp KV denylist is corrupt.");
    }
    if (Number(parsed.denylistCount) !== denylist.length) {
      throw layoutError("Stamp KV denylist count is inconsistent.");
    }
    const markerDenylist = normalizeDenylist(layout.denylist, { required: true });
    if (JSON.stringify(denylist) !== JSON.stringify(markerDenylist)) {
      throw layoutError("Stamp KV denylist does not match the layout marker.");
    }
    return denylist;
  }

  async function writeRecordsAndDenylist(records, denylist) {
    const built = buildKvLayoutFromRecords(records, denylist);
    for (const entry of built.entries) {
      if (entry.key === KV_LAYOUT_KEY) continue;
      await kvNamespace.put(entry.key, entry.value);
    }
    await kvNamespace.put(KV_LAYOUT_KEY, JSON.stringify(built.layout));
    return built;
  }

  async function loadWriteState(writeOptions = {}) {
    const markerRaw = await kvGet(kvNamespace, KV_LAYOUT_KEY);
    if (markerRaw != null && markerRaw !== "") {
      const layout = parseLayoutMarker(markerRaw);
      return {
        records: await listRecordsFromLayout(),
        denylist: await loadDenylistFromLayout(layout),
      };
    }
    if (markerRaw === "") {
      throw layoutError("Stamp KV layout marker is unreadable.");
    }
    const initialize = writeOptions.allowInitialize === true || allowInitialize;
    const names = await listKvKeyNames(kvNamespace);
    if (names == null) {
      if (!initialize) {
        throw layoutError("Cannot confirm the stamp KV namespace is a new empty store.");
      }
      return { records: [], denylist: [] };
    }
    if (names.some((name) => isRelevantStampKvKey(name))) {
      throw layoutError("Stamp KV namespace has stamp keys but no layout marker.");
    }
    return { records: [], denylist: [] };
  }

  async function readEnvelope(key, expected) {
    const layout = expected.layout || (await readLayout());
    const parsed = parseKvEnvelope(await kvGet(kvNamespace, key), {
      ...expected,
      generation: layout.generation,
      layoutVersion: layout.version,
      layoutId: layout.layout,
    });
    return parsed;
  }

  async function listRecordsFromLayout() {
    const layout = await readLayout();
    const records = [];
    for (const fingerprintHash of layout.fingerprints) {
      const key = normalizeFingerprintHex(fingerprintHash);
      const loaded = await readEnvelope(`${KV_FP_PREFIX}${key}`, { layout, fingerprintHash: key });
      if (!loaded) throw layoutError("Stamp KV layout lists a fingerprint with no record.");
      records.push(clone(loaded.record));
    }
    return records;
  }

  return {
    async lookupKnownBotAddress(botAddressHex) {
      const address = normalizeAddressHex(botAddressHex);
      const layout = await readLayout();
      const listed = layout.addresses.includes(address);
      const loaded = await readEnvelope(`${KV_ADDR_PREFIX}${address}`, { layout, address });
      if (listed && !loaded) {
        throw layoutError("Stamp KV layout lists an address with no addr entry.");
      }
      if (!listed && loaded) {
        throw layoutError("Stamp KV addr entry is not listed in the layout marker.");
      }
      return Boolean(loaded);
    },
    async loadStamp(fingerprintHex) {
      const key = normalizeFingerprintHex(fingerprintHex);
      const layout = await readLayout();
      if (!layout.fingerprints.includes(key)) return null;
      const loaded = await readEnvelope(`${KV_FP_PREFIX}${key}`, { layout, fingerprintHash: key });
      if (!loaded) throw layoutError("Stamp KV layout lists a fingerprint with no record.");
      return loadResult(loaded.record);
    },
    async loadStampByBotId(botId) {
      const layout = await readLayout();
      if (!layout.botIds.includes(botId)) return null;
      const loaded = await readEnvelope(`${KV_BOT_PREFIX}${botId}`, { layout, botId });
      if (!loaded) throw layoutError("Stamp KV layout lists a bot id with no record.");
      return loadResult(loaded.record);
    },
    async loadStampByBotAddress(botAddressHex) {
      const address = normalizeAddressHex(botAddressHex);
      const layout = await readLayout();
      if (!layout.addresses.includes(address)) return null;
      const loaded = await readEnvelope(`${KV_ADDR_PREFIX}${address}`, { layout, address });
      if (!loaded) throw layoutError("Stamp KV layout lists an address with no addr entry.");
      if (loaded.envelope.addressRole === "history" || currentBotAddress(loaded.record) !== address) {
        return null;
      }
      return loadResult(loaded.record);
    },
    async putRecord(record, writeOptions = {}) {
      assertVerifyOnly(record);
      const normalized = normalizeRecord(record);
      const existingState = await loadWriteState(writeOptions);
      const next = replaceBotRecord(existingState.records, normalized);
      await writeRecordsAndDenylist(next, existingState.denylist);
      return clone(next.find((item) => item.fingerprintHash === normalized.fingerprintHash));
    },
    async listRecords() {
      const markerRaw = await kvGet(kvNamespace, KV_LAYOUT_KEY);
      if (markerRaw == null) {
        const names = await listKvKeyNames(kvNamespace);
        if (names && !names.some((name) => isRelevantStampKvKey(name))) {
          return [];
        }
        throw layoutError("Stamp KV layout marker is missing.");
      }
      return consolidateStampRecords(await listRecordsFromLayout());
    },
    async snapshot() {
      const layout = await readLayout();
      const records = consolidateStampRecords(await listRecordsFromLayout());
      const state = emptyState();
      for (const record of records) state.records[record.fingerprintHash] = record;
      state.denylist = await loadDenylistFromLayout(layout);
      return state;
    },
    async loadDenylist() {
      const markerRaw = await kvGet(kvNamespace, KV_LAYOUT_KEY);
      if (markerRaw == null) {
        const names = await listKvKeyNames(kvNamespace);
        if (names && !names.some((name) => isRelevantStampKvKey(name))) {
          return [];
        }
        throw layoutError("Stamp KV layout marker is missing.");
      }
      const layout = parseLayoutMarker(markerRaw);
      return clone(await loadDenylistFromLayout(layout));
    },
    async addDenylistEntries(entries, writeOptions = {}) {
      const added = normalizeDenylist(entries, { required: true });
      const existingState = await loadWriteState(writeOptions);
      const denylist = unionDenylist(existingState.denylist, added);
      await writeRecordsAndDenylist(consolidateStampRecords(existingState.records), denylist);
      return clone(denylist);
    },
    async removeDenylistEntry(fingerprintHex, writeOptions = {}) {
      const key = normalizeFingerprintHex(fingerprintHex);
      const existingState = await loadWriteState(writeOptions);
      const denylist = existingState.denylist.filter((item) => item !== key);
      await writeRecordsAndDenylist(consolidateStampRecords(existingState.records), denylist);
      return clone(denylist);
    },
  };
}

export function createFileStampStore(filePath) {
  if (!filePath || typeof filePath !== "string") {
    throw Object.assign(new Error("A stamp store file path is required."), { code: "bad_store_path" });
  }
  const backend = {
    async read() {
      try {
        const raw = await readFile(filePath, "utf8");
        return parseState(raw);
      } catch (err) {
        if (err && err.code === "ENOENT") return emptyState();
        throw err;
      }
    },
    async write(state) {
      assertVerifyOnly(state);
      await mkdir(dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await rename(tmp, filePath);
    },
  };
  return wrapStore(backend);
}
