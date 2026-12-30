/**
 * Adapter wiring bot_registration/src/botGate.mjs into services/thyreos-rewards.
 *
 * Modes:
 *   - "off" (default when unset): no gate checks; private-key fields in botGate are still refused.
 *   - "observe": runs full checks and records what would have failed without blocking.
 *   - "enforce": enforces for known roster bot keys (including historical keys), fails closed when
 *                the stamp store, durable roster, attestor key, or replay store is missing/unreadable.
 *   - Any other mode value fails closed (never silently becomes "off").
 *
 * Always keeps verifyOnChain: false. Never accepts private keys.
 */

import {
  checkRegisteredBotStatus,
  isRegisteredBotSessionResult,
  verifyRegisteredBot,
} from "../../../bot_registration/src/botGate.mjs";
import { assertVerifyOnly } from "../../../bot_registration/src/botIdentity.mjs";
import { DEFAULT_PROOF_SKEW_SECONDS, replayStoreKey, replayTtlSeconds } from "../../../bot_registration/src/replayStore.mjs";
import {
  createKvStampStore,
  createSnapshotStampStore,
} from "../../../bot_registration/src/stampStore.mjs";
import {
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SECRET_KEY_LEN,
} from "./constants.mjs";
import {
  bytesToHex,
  canonicalJson,
  deriveThyreosAddress,
  hexToBytes,
  isAllZeroHex,
  normalizeHex,
  sha256Hex,
} from "./crypto.mjs";

export const BOT_GATE_MODES = Object.freeze(["off", "observe", "enforce"]);
export const DEFAULT_ROSTER_KV_KEY = "agentbv-bot-roster";
export const DEFAULT_ATTESTOR_VK_KV_KEY = "agentbv-attestor-vk";
// The proof is still valid at the final second of its skew window.
const DEFAULT_REPLAY_TTL_SECONDS = replayTtlSeconds(DEFAULT_PROOF_SKEW_SECONDS) + 1;
const REPLAY_KEY_PREFIX = "rewards:bot-replay:";
const EXTRA_FORBIDDEN_KEY_FIELDS = new Set([
  "secretkey",
  "privatekey",
  "signingkey",
  "seed",
  "seedhex",
  "mnemonic",
  "sk",
  "secret_key",
  "private_key",
  "signing_key",
  "secretkeyhex",
  "privatekeyhex",
]);

function assertVerifyOnlyStrict(value) {
  assertVerifyOnly(value);
  const walk = (v) => {
    if (v == null || typeof v !== "object" || v instanceof Uint8Array) return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    for (const key of Object.keys(v)) {
      if (EXTRA_FORBIDDEN_KEY_FIELDS.has(key.toLowerCase())) {
        throw Object.assign(new Error("Secret key fields are refused. Provide verifying keys only."), {
          code: "signing_key_refused",
        });
      }
      walk(v[key]);
    }
  };
  walk(value);
}

export const BOT_GATE_ACTIONS = Object.freeze({
  challengeCreate: "rewards:challenge:create",
  challengeComplete: "rewards:challenge:complete",
  actionRegister: "rewards:action:register",
  actionSubmit: "rewards:action:submit",
  actionEvidence: "rewards:action:evidence",
  actionAppeal: "rewards:action:appeal",
});

export function parseBotGateMode(raw) {
  if (raw === undefined || raw === null) {
    return { mode: "off", valid: true, error: null };
  }
  const text = String(raw).trim();
  if (text === "") {
    return { mode: "off", valid: true, error: null };
  }
  const lowered = text.toLowerCase();
  if (lowered === "off" || lowered === "observe" || lowered === "enforce") {
    return { mode: lowered, valid: true, error: null };
  }
  return {
    mode: "invalid",
    valid: false,
    error: `Unknown BOT_GATE_MODE "${text}". Allowed values are off, observe, or enforce.`,
  };
}

function decodeBase64Strict(raw) {
  if (typeof raw !== "string") {
    throw Object.assign(new Error("Attestor public key must be a base64 string."), {
      code: "bot_gate_unconfigured",
    });
  }
  const cleaned = raw.trim();
  if (
    cleaned.length === 0 ||
    cleaned.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)
  ) {
    throw Object.assign(new Error("Attestor public key is not valid base64."), {
      code: "bot_gate_unconfigured",
    });
  }
  let bin;
  try {
    bin = atob(cleaned);
  } catch {
    throw Object.assign(new Error("Attestor public key base64 decoding failed."), {
      code: "bot_gate_unconfigured",
    });
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function validateAttestorKeyBytes(bytes, expectedSha256Hex = null) {
  if (!(bytes instanceof Uint8Array)) {
    throw Object.assign(new Error("Attestor public key must decode to bytes."), {
      code: "bot_gate_unconfigured",
    });
  }
  if (bytes.length === ML_DSA_87_SECRET_KEY_LEN || bytes.length === 32) {
    throw Object.assign(
      new Error("Refusing private key or seed material for attestor verifying key."),
      { code: "signing_key_refused" },
    );
  }
  if (bytes.length !== ML_DSA_87_PUBLIC_KEY_LEN) {
    throw Object.assign(
      new Error(
        `Attestor public key must be exactly ${ML_DSA_87_PUBLIC_KEY_LEN} bytes (got ${bytes.length}).`,
      ),
      { code: "bot_gate_unconfigured" },
    );
  }
  const hex = bytesToHex(bytes);
  if (expectedSha256Hex !== null && expectedSha256Hex !== undefined) {
    const pin = normalizeHex(expectedSha256Hex, 32);
    if (!pin || isAllZeroHex(pin)) {
      throw Object.assign(new Error("BOT_GATE_ATTESTOR_VK_SHA256 must be a valid 64-hex SHA-256 hash."), {
        code: "bot_gate_unconfigured",
      });
    }
    const actual = sha256Hex(bytes);
    if (actual !== pin) {
      throw Object.assign(
        new Error("Loaded attestor public key does not match BOT_GATE_ATTESTOR_VK_SHA256."),
        { code: "bot_gate_unconfigured" },
      );
    }
  }
  return hex;
}

export function decodeAttestorKeyFromBase64(b64, expectedSha256Hex = null) {
  const bytes = decodeBase64Strict(b64);
  return validateAttestorKeyBytes(bytes, expectedSha256Hex);
}

export function decodeAttestorKeyValue(raw, expectedSha256Hex = null) {
  if (raw === null || raw === undefined) {
    throw Object.assign(new Error("Attestor public key is missing."), {
      code: "bot_gate_unconfigured",
    });
  }
  if (typeof raw === "object") {
    assertVerifyOnlyStrict(raw);
    if (typeof raw.publicKeyB64 === "string") {
      return decodeAttestorKeyFromBase64(raw.publicKeyB64, expectedSha256Hex);
    }
    const hexCandidate =
      typeof raw.publicKeyHex === "string"
        ? raw.publicKeyHex
        : typeof raw.publicKey === "string"
          ? raw.publicKey
          : null;
    if (hexCandidate !== null) {
      return decodeAttestorKeyValue(hexCandidate, expectedSha256Hex);
    }
    throw Object.assign(new Error("Attestor public key object is missing publicKeyB64 or publicKeyHex."), {
      code: "bot_gate_unconfigured",
    });
  }
  if (typeof raw !== "string") {
    throw Object.assign(new Error("Attestor public key must be a string or verify-only object."), {
      code: "bot_gate_unconfigured",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw Object.assign(new Error("Attestor public key JSON is malformed."), {
        code: "bot_gate_unconfigured",
      });
    }
    return decodeAttestorKeyValue(parsed, expectedSha256Hex);
  }
  // Check hex encoding first (5184 hex chars = 2592 bytes, 9792 hex chars = 4896-byte secret key, 64 hex chars = 32-byte seed)
  const noPrefix = trimmed.replace(/^0x/i, "");
  if (/^[0-9a-fA-F]+$/.test(noPrefix) && noPrefix.length % 2 === 0) {
    const byteLen = noPrefix.length / 2;
    if (byteLen === ML_DSA_87_SECRET_KEY_LEN || byteLen === 32) {
      throw Object.assign(
        new Error("Refusing private key or seed material for attestor verifying key."),
        { code: "signing_key_refused" },
      );
    }
    if (byteLen === ML_DSA_87_PUBLIC_KEY_LEN) {
      return validateAttestorKeyBytes(hexToBytes(noPrefix), expectedSha256Hex);
    }
  }
  return decodeAttestorKeyFromBase64(trimmed, expectedSha256Hex);
}

function addRosterAddress(targetSet, raw) {
  const addr = normalizeHex(raw, 32);
  if (!addr || isAllZeroHex(addr)) {
    throw Object.assign(new Error("Roster contains an invalid 64-hex Thyreos address."), {
      code: "bot_gate_unconfigured",
    });
  }
  targetSet.add(addr);
}

/**
 * Parse a durable roster payload into a Set of 64-hex lowercase Thyreos addresses,
 * including current and historical keys. Rejects any private key material.
 */
export function parseRosterPayload(raw) {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      throw Object.assign(new Error("Durable bot roster JSON is malformed."), {
        code: "bot_gate_unconfigured",
      });
    }
  }
  if (!data || typeof data !== "object") {
    throw Object.assign(new Error("Durable bot roster must be a JSON object or array."), {
      code: "bot_gate_unconfigured",
    });
  }
  assertVerifyOnlyStrict(data);

  const addresses = new Set();
  const ingestEntry = (entry) => {
    if (typeof entry === "string") {
      addRosterAddress(addresses, entry);
      return;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw Object.assign(new Error("Durable bot roster entry must be an object or address string."), {
        code: "bot_gate_unconfigured",
      });
    }
    assertVerifyOnlyStrict(entry);
    let found = false;
    for (const field of ["address", "botAddress"]) {
      if (entry[field] !== undefined && entry[field] !== null && entry[field] !== "") {
        addRosterAddress(addresses, entry[field]);
        found = true;
      }
    }
    for (const listField of ["addresses", "historicalAddresses", "previousAddresses", "keys"]) {
      if (entry[listField] !== undefined) {
        if (!Array.isArray(entry[listField])) {
          throw Object.assign(new Error(`Roster field ${listField} must be an array.`), {
            code: "bot_gate_unconfigured",
          });
        }
        for (const item of entry[listField]) {
          addRosterAddress(addresses, item);
          found = true;
        }
      }
    }
    if (typeof entry.publicKey === "string" && entry.publicKey.length > 0) {
      const pk = normalizeHex(entry.publicKey, ML_DSA_87_PUBLIC_KEY_LEN);
      if (!pk) {
        throw Object.assign(new Error("Roster entry publicKey must be a 2592-byte ML-DSA-87 hex key."), {
          code: "bot_gate_unconfigured",
        });
      }
      addresses.add(deriveThyreosAddress(pk));
      found = true;
    }
    if (!found) {
      throw Object.assign(new Error("Roster bot entry has no valid Thyreos address."), {
        code: "bot_gate_unconfigured",
      });
    }
  };

  if (Array.isArray(data)) {
    for (const entry of data) ingestEntry(entry);
  } else {
    if (Array.isArray(data.addresses)) {
      for (const addr of data.addresses) addRosterAddress(addresses, addr);
    }
    if (Array.isArray(data.bots)) {
      for (const entry of data.bots) ingestEntry(entry);
    } else if (data.bots && typeof data.bots === "object") {
      for (const entry of Object.values(data.bots)) ingestEntry(entry);
    }
    if (!Array.isArray(data.addresses) && data.bots === undefined) {
      throw Object.assign(new Error("Durable bot roster must define bots or addresses."), {
        code: "bot_gate_unconfigured",
      });
    }
  }

  if (addresses.size === 0) {
    throw Object.assign(new Error("Durable bot roster is empty."), {
      code: "bot_gate_unconfigured",
    });
  }
  return addresses;
}

export function createSnapshotRosterStore(raw) {
  let parsed = null;
  let parseError = null;
  try {
    parsed = parseRosterPayload(raw);
  } catch (err) {
    parseError = err;
  }
  return {
    async loadAddresses() {
      if (parseError) throw parseError;
      return new Set(parsed);
    },
  };
}


export const BOT_GATE_KV_READ_TIMEOUT_MS = 3000;

const kvTimeoutErrors = new WeakSet();

function kvReadTimeoutError(label) {
  const err = Object.assign(new Error(label + " timed out."), { code: "bot_gate_unconfigured" });
  kvTimeoutErrors.add(err);
  return err;
}

async function readKvWithTimeout(read, label, timeoutMs = BOT_GATE_KV_READ_TIMEOUT_MS) {
  let timer;
  let timedOut = false;
  const pending = Promise.resolve().then(read);
  // A late settlement after the timeout must not become an unhandled rejection
  // and must not be returned to the caller.
  pending.then(() => {}, () => {});
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(kvReadTimeoutError(label));
      }, timeoutMs);
      pending.then(
        (value) => {
          if (!timedOut) resolve(value);
        },
        (err) => {
          if (!timedOut) reject(err);
        },
      );
    });
  } finally {
    clearTimeout(timer);
  }
}

const STAMP_STORE_READ_METHODS = new Set([
  "listRecords",
  "loadStamp",
  "loadStampByBotId",
  "loadStampByBotAddress",
  "loadDenylist",
  "snapshot",
  "lookupKnownBotAddress",
]);

// One deadline for every stamp-store read in one rewards gate check.
// The original store is not changed, so other users of bot_registration keep its behavior.
function createTimedStampStore(original) {
  let deadline = null;
  let timeoutError = null;
  if (!original || typeof original !== "object") {
    return { store: original, timeout: () => null };
  }

  async function timedRead(name, args) {
    if (timeoutError) throw timeoutError;
    const now = performance.now();
    if (deadline === null) {
      deadline = now + BOT_GATE_KV_READ_TIMEOUT_MS;
    }
    const remaining = deadline - now;
    if (remaining <= 0) {
      timeoutError = kvReadTimeoutError("Stamp store read");
      throw timeoutError;
    }
    try {
      const value = await readKvWithTimeout(
        () => original[name](...args),
        "Stamp store read",
        Math.ceil(remaining),
      );
      if (timeoutError) throw timeoutError;
      if (performance.now() >= deadline) {
        timeoutError = kvReadTimeoutError("Stamp store read");
        throw timeoutError;
      }
      return value;
    } catch (err) {
      if (kvTimeoutErrors.has(err)) {
        timeoutError = err;
        throw err;
      }
      if (timeoutError) throw timeoutError;
      throw err;
    }
  }

  const store = { ...original };
  for (const [name, value] of Object.entries(store)) {
    if (typeof value === "function") store[name] = value.bind(original);
  }
  for (const name of STAMP_STORE_READ_METHODS) {
    if (typeof original[name] === "function") {
      store[name] = (...args) => timedRead(name, args);
    }
  }
  return { store, timeout: () => timeoutError };
}

export function createKvRosterStore(kvNamespace, key = DEFAULT_ROSTER_KV_KEY) {
  if (!kvNamespace || typeof kvNamespace.get !== "function") {
    throw Object.assign(new Error("A Cloudflare KV namespace with get is required for roster storage."), {
      code: "bot_gate_unconfigured",
    });
  }
  return {
    async loadAddresses() {
      const raw = await readKvWithTimeout(() => kvNamespace.get(key), "Durable bot roster read");
      if (raw === null || raw === undefined || raw === "") {
        throw Object.assign(new Error(`Durable bot roster key "${key}" is missing from KV.`), {
          code: "bot_gate_unconfigured",
        });
      }
      return parseRosterPayload(raw);
    },
  };
}

/**
 * Durable single-writer replay store backed by the rewards ledger storage adapter.
 * Uses a separate key prefix ("rewards:bot-replay:") so it never collides with ledger state keys.
 */
export function createLedgerReplayStore(storage, { now = () => Date.now() } = {}) {
  if (!storage || typeof storage.get !== "function" || typeof storage.put !== "function") {
    throw Object.assign(new Error("Replay store requires durable storage with get and put."), {
      code: "bot_gate_unconfigured",
    });
  }
  async function inspect({ botAddressHex, proofNonce, verifiedAtSec } = {}) {
      let replayKey;
      try {
        replayKey = replayStoreKey(botAddressHex, proofNonce);
      } catch (err) {
        return { ok: false, code: "bad_bot_proof", reason: err?.message || "Invalid bot address or proof nonce." };
      }
      const key = REPLAY_KEY_PREFIX + replayKey;
      // Entries written before nonce normalization may still use a 0x prefix.
      const [addr, nonce] = replayKey.split(":");
      const legacyKey = REPLAY_KEY_PREFIX + addr + ":0x" + nonce;
      const nowSec = Math.floor(now() / 1000);
      const existing = await storage.get(key);
      const legacy = await storage.get(legacyKey);
      const checkSec = Number.isFinite(verifiedAtSec) ? Math.min(nowSec, verifiedAtSec) : nowSec;
      for (const entry of [existing, legacy]) {
        if (entry && Number(entry.expiresAtSec || 0) > checkSec) {
          return {
            ok: false,
            code: "proof_replayed",
            reason: "This bot proof nonce was already used.",
          };
        }
      }
      return { ok: true, key, nowSec };
    }

    async function prepare(args = {}) {
      const checked = await inspect(args);
      if (!checked.ok) return checked;
      const { ttlSeconds, proofSkewSeconds, proofTimestamp, verifiedAtSec } = args;
      const { key, nowSec } = checked;
      const ttl = Math.max(Number(ttlSeconds) || 0, DEFAULT_REPLAY_TTL_SECONDS, replayTtlSeconds(proofSkewSeconds) + 1);
      let expiresAtSec = nowSec + ttl;
      if (Number.isFinite(proofTimestamp)) {
        const skew = Number(proofSkewSeconds);
        const effectiveSkew = Number.isFinite(skew) && skew >= 0 ? skew : DEFAULT_PROOF_SKEW_SECONDS;
        expiresAtSec = Math.max(expiresAtSec, proofTimestamp + effectiveSkew + 1);
      }
      if (Number.isFinite(verifiedAtSec)) {
        expiresAtSec = Math.max(expiresAtSec, verifiedAtSec + ttl);
      }
      return {
        ok: true,
        key,
        record: {
          usedAtSec: nowSec,
          expiresAtSec,
        },
      };
    }

    async function consume(args = {}) {
      const prepared = await prepare(args);
      if (!prepared.ok) return prepared;
      await storage.put(prepared.key, prepared.record);
      return { ok: true };
    }

    return { consume, inspect, prepare, storage };
}

export const REPLAY_PRUNE_LIMIT = 100;
const REPLAY_PRUNE_CURSOR_KEY = "rewards-maintenance:bot-replay-prune";

/**
 * Delete a bounded page of expired replay records. The cursor advances across
 * unexpired records too, so later records are eventually inspected.
 * Records with missing or invalid timestamps are retained.
 */
export async function pruneExpiredBotReplayRecords(storage, { now = () => Date.now() } = {}) {
  if (
    !storage ||
    typeof storage.get !== "function" ||
    typeof storage.put !== "function" ||
    typeof storage.listPage !== "function" ||
    typeof storage.commit !== "function"
  ) {
    return { scanned: 0, deleted: 0 };
  }
  const saved = await storage.get(REPLAY_PRUNE_CURSOR_KEY);
  const cursor =
    saved && typeof saved.after === "string" && saved.after.startsWith(REPLAY_KEY_PREFIX) ? saved.after : null;
  const page = await storage.listPage(REPLAY_KEY_PREFIX, {
    limit: REPLAY_PRUNE_LIMIT,
    ...(cursor ? { startAfter: cursor } : {}),
  });
  const entries = Object.entries(page || {}).slice(0, REPLAY_PRUNE_LIMIT);
  const nowMs = now();
  if (!Number.isFinite(nowMs)) return { scanned: entries.length, deleted: 0 };
  const nowSec = Math.floor(nowMs / 1000);
  const deletes = [];
  for (const [key, entry] of entries) {
    if (!key.startsWith(REPLAY_KEY_PREFIX)) continue;
    if (!entry || typeof entry !== "object") continue;
    const expires = entry.expiresAtSec;
    const used = entry.usedAtSec;
    if (!Number.isFinite(expires) || !Number.isFinite(used)) continue;
    // Keep the record through its expiry second. Older records used a shorter
    // lifetime, so also retain them for the full current lifetime after use.
    const safeFrom = Math.max(expires + 1, used + DEFAULT_REPLAY_TTL_SECONDS);
    if (nowSec >= safeFrom) deletes.push(key);
  }
  const next = entries.length === REPLAY_PRUNE_LIMIT ? entries[entries.length - 1][0] : null;
  const puts = {};
  if (next !== cursor) puts[REPLAY_PRUNE_CURSOR_KEY] = { after: next };
  if (deletes.length > 0 || Object.keys(puts).length > 0) {
    await storage.commit({ puts, deletes });
  }
  return { scanned: entries.length, deleted: deletes.length };
}

function parseDenylistJson(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return [];
  }
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw Object.assign(new Error("BOT_GATE_DENYLIST_JSON is invalid JSON."), {
      code: "bot_gate_unconfigured",
    });
  }
  if (!Array.isArray(parsed)) {
    throw Object.assign(new Error("BOT_GATE_DENYLIST_JSON must be a JSON array."), {
      code: "bot_gate_unconfigured",
    });
  }
  assertVerifyOnlyStrict(parsed);
  return parsed;
}

export const BOT_GATE_COMMITMENT_DOMAIN = "thyreos-rewards/bot-gate-commitment/v1";

function commitmentError(message) {
  return Object.assign(new Error(message), { code: "invalid_request", status: 400 });
}

/**
 * Canonical request commitment that botProof.commitment must equal.
 *
 * canonical = canonicalJson({
 *   domain: "thyreos-rewards/bot-gate-commitment/v1",
 *   app,
 *   action,
 *   pathParams,
 *   body,                       // request body with the top-level botGate field removed
 *   ...(challengeMessage === undefined ? {} : { challengeMessage }),
 * })
 * commitment = lowercase hex SHA-256 of the UTF-8 bytes of canonical.
 *
 * canonicalJson sorts object keys by UTF-16 code unit order, writes no whitespace,
 * drops object members whose value is undefined, keeps array order, and encodes
 * strings, numbers, booleans, and null as JSON.stringify does (-0 becomes 0).
 * pathParams is {} when the route has no path parameter, { challengeId } for
 * challenge completion, and { actionId } for submission, evidence, and appeal.
 * challengeMessage is included only for challenge completion and is the exact
 * message string returned by POST /v1/challenges for that challenge.
 */
export function computeBotGateCommitment({ app, action, pathParams = {}, body = {}, challengeMessage } = {}) {
  if (typeof app !== "string" || app === "") throw commitmentError("Bot gate commitment requires the app name.");
  if (typeof action !== "string" || action === "") throw commitmentError("Bot gate commitment requires the route action.");
  if (pathParams === null || typeof pathParams !== "object" || Array.isArray(pathParams)) {
    throw commitmentError("Bot gate commitment pathParams must be an object.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw commitmentError("Bot gate commitment body must be a JSON object.");
  }
  const stripped = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "botGate") continue;
    stripped[key] = value;
  }
  const payload = {
    domain: BOT_GATE_COMMITMENT_DOMAIN,
    app,
    action,
    pathParams: { ...pathParams },
    body: stripped,
  };
  if (challengeMessage !== undefined) {
    if (typeof challengeMessage !== "string" || challengeMessage === "") {
      throw commitmentError("Bot gate commitment challengeMessage must be the challenge message string.");
    }
    payload.challengeMessage = challengeMessage;
  }
  return sha256Hex(canonicalJson(payload));
}

function recordAddresses(record) {
  const out = new Set();
  const add = (raw) => {
    const addr = normalizeHex(raw, 32);
    if (addr && !isAllZeroHex(addr)) out.add(addr);
  };
  if (!record || typeof record !== "object") return out;
  add(record.botAddress);
  add(record.identityPreimage?.botAddress);
  for (const entry of Array.isArray(record.history) ? record.history : []) {
    if (!entry || typeof entry !== "object") continue;
    add(entry.botAddress);
    add(entry.identityPreimage?.botAddress);
  }
  return out;
}

export function validateBotGateProofInput(botGate) {
  if (botGate === undefined || botGate === null) return null;
  if (typeof botGate !== "object" || Array.isArray(botGate)) {
    throw Object.assign(new Error("botGate must be an object."), {
      code: "invalid_request",
      status: 400,
    });
  }
  try {
    assertVerifyOnlyStrict(botGate);
  } catch (err) {
    throw Object.assign(new Error(err.message || "Secret key fields are refused."), {
      code: "signing_key_refused",
      status: 400,
    });
  }
  const allowed = new Set(["botPublicKeyHex", "botProof"]);
  for (const key of Object.keys(botGate)) {
    if (!allowed.has(key)) {
      throw Object.assign(new Error(`Unknown field "${key}" in botGate.`), {
        code: "invalid_request",
        status: 400,
      });
    }
  }
  if (typeof botGate.botPublicKeyHex !== "string" || !botGate.botProof || typeof botGate.botProof !== "object" || Array.isArray(botGate.botProof)) {
    throw Object.assign(new Error("botGate requires botPublicKeyHex and botProof."), {
      code: "invalid_request",
      status: 400,
    });
  }
  return botGate;
}

/**
 * Create the runtime bot registration gate adapter for RewardsService.
 */
export function createRewardsBotGate({
  mode = "off",
  stampStore = null,
  rosterStore = null,
  replayStore = null,
  attestorVkB64 = null,
  attestorVkHex = null,
  attestorVkSha256 = null,
  attestorVkKv = null,
  attestorVkKey = DEFAULT_ATTESTOR_VK_KV_KEY,
  denylist = [],
  configError = null,
} = {}) {
  const parsedMode = parseBotGateMode(mode);
  let staticConfigError = configError || (!parsedMode.valid ? parsedMode.error : null);
  let cachedAttestorVkHex = null;
  let parsedDenylist = [];

  if (!staticConfigError && parsedMode.mode !== "off") {
    try {
      parsedDenylist = parseDenylistJson(denylist);
    } catch (err) {
      staticConfigError = err.message || "Bot gate denylist configuration is invalid.";
    }
  }

  async function resolveAttestorVkHex() {
    if (cachedAttestorVkHex) return cachedAttestorVkHex;
    const pin =
      attestorVkSha256 !== undefined && attestorVkSha256 !== null && String(attestorVkSha256).trim() !== ""
        ? String(attestorVkSha256).trim()
        : null;

    if (attestorVkB64 !== undefined && attestorVkB64 !== null && String(attestorVkB64).trim() !== "") {
      cachedAttestorVkHex = decodeAttestorKeyFromBase64(String(attestorVkB64), pin);
      return cachedAttestorVkHex;
    }
    if (attestorVkHex !== undefined && attestorVkHex !== null && String(attestorVkHex).trim() !== "") {
      cachedAttestorVkHex = decodeAttestorKeyValue(String(attestorVkHex), pin);
      return cachedAttestorVkHex;
    }
    if (pin && attestorVkKv && typeof attestorVkKv.get === "function") {
      const stored = await readKvWithTimeout(() => attestorVkKv.get(attestorVkKey), "Attestor public key read");
      if (stored === null || stored === undefined || stored === "") {
        throw Object.assign(
          new Error(`Attestor public key "${attestorVkKey}" is missing from KV.`),
          { code: "bot_gate_unconfigured" },
        );
      }
      cachedAttestorVkHex = decodeAttestorKeyValue(stored, pin);
      return cachedAttestorVkHex;
    }
    throw Object.assign(
      new Error("Bot gate attestor verifying key is not configured."),
      { code: "bot_gate_unconfigured" },
    );
  }

  async function loadDependencies({ requireReplayStore }) {
    if (staticConfigError) {
      throw Object.assign(new Error(staticConfigError), { code: "bot_gate_unconfigured" });
    }
    if (!stampStore || (typeof stampStore.loadStampByBotAddress !== "function" && typeof stampStore.loadStamp !== "function")) {
      throw Object.assign(new Error("Bot gate stamp store is missing or invalid."), {
        code: "bot_gate_unconfigured",
      });
    }
    if (!rosterStore || typeof rosterStore.loadAddresses !== "function") {
      throw Object.assign(new Error("Bot gate durable roster store is missing or invalid."), {
        code: "bot_gate_unconfigured",
      });
    }
    if (requireReplayStore && (!replayStore || typeof replayStore.consume !== "function")) {
      throw Object.assign(new Error("Bot gate replay store is missing or invalid."), {
        code: "bot_gate_unconfigured",
      });
    }
    const [trustedAttestorVkHex, rosterAddresses] = await Promise.all([
      resolveAttestorVkHex(),
      rosterStore.loadAddresses(),
    ]);
    if (!(rosterAddresses instanceof Set) || rosterAddresses.size === 0) {
      throw Object.assign(new Error("Bot gate durable roster is empty or unreadable."), {
        code: "bot_gate_unconfigured",
      });
    }
    return { trustedAttestorVkHex, rosterAddresses };
  }

  /**
   * Enforcement set: the durable roster, plus historical addresses recorded in the
   * stamp store for a bot whose current or historical address is on that roster.
   * A stamp alone never makes an outside bot a roster bot.
   */
  async function loadEnforcementSet(rosterAddresses, store = stampStore) {
    const enforced = new Set(rosterAddresses);
    if (typeof store.listRecords !== "function") return enforced;
    const records = await store.listRecords();
    if (!Array.isArray(records)) {
      throw Object.assign(new Error("Stamp store records are unreadable."), { code: "bot_gate_unconfigured" });
    }
    for (const record of records) {
      if (!record || typeof record !== "object") {
        throw Object.assign(new Error("Stamp record is unreadable."), { code: "bot_gate_unconfigured" });
      }
      assertVerifyOnlyStrict(record);
      const addresses = recordAddresses(record);
      let linked = false;
      for (const addr of addresses) {
        if (rosterAddresses.has(addr)) {
          linked = true;
          break;
        }
      }
      if (linked) {
        for (const addr of addresses) enforced.add(addr);
      }
    }
    return enforced;
  }

  function matchedRosterKeys(candidateAddresses, enforced) {
    const matched = [];
    for (const raw of candidateAddresses || []) {
      const addr = normalizeHex(raw, 32);
      if (addr && !isAllZeroHex(addr) && enforced.has(addr) && !matched.includes(addr)) matched.push(addr);
    }
    return matched;
  }

  /**
   * Which involved roster key must sign the bot proof.
   * If the request's own agent key is an involved roster key, that agent key must prove.
   * Otherwise, if any other involved agent key is a roster key, the lowest such address must prove.
   * Otherwise the lowest involved roster key must prove.
   */
  function requiredProofKey(matchedKeys, agentAddresses, requestAgentAddress) {
    const matched = new Set(matchedKeys);
    const requestAgent = normalizeHex(requestAgentAddress, 32);
    if (requestAgent && matched.has(requestAgent)) return requestAgent;
    const agents = [];
    for (const raw of agentAddresses || []) {
      const addr = normalizeHex(raw, 32);
      if (addr && matched.has(addr) && !agents.includes(addr)) agents.push(addr);
    }
    if (agents.length > 0) return agents.sort()[0];
    return [...matchedKeys].sort()[0];
  }

  function statusAccepted(status, requestedAddress) {
    return Boolean(
      status &&
        status.ok === true &&
        status.kind === "status" &&
        normalizeHex(status.botAddress, 32) === requestedAddress,
    );
  }

  const gate = {
    mode: parsedMode.mode,
    modeValid: parsedMode.valid,
    configError: staticConfigError,

    describeStatus() {
      return {
        mode: parsedMode.mode,
        modeValid: parsedMode.valid,
        verifyOnChain: false,
        hasStampStore: Boolean(stampStore),
        hasRosterStore: Boolean(rosterStore),
        hasReplayStore: Boolean(replayStore && typeof replayStore.consume === "function"),
        hasAttestorConfig: Boolean(
          (attestorVkB64 && String(attestorVkB64).trim()) ||
            (attestorVkHex && String(attestorVkHex).trim()) ||
            (attestorVkSha256 && attestorVkKv),
        ),
        configError: staticConfigError,
      };
    },

    /**
     * Request-time gate check for mutating app endpoints.
     * Enforces verifyRegisteredBot (with replay guard, verifyOnChain: false) + status checks
     * for every roster key involved in the request.
     */
    async checkRequest({
      candidateAddresses,
      agentAddresses = [],
      requestAgentAddress = null,
      botGate,
      expectedAction,
      expectedCommitment,
      nowMs,
      deferConsume = false,
    }, timedStamps) {
      const validatedProof = validateBotGateProofInput(botGate);
      const deferred = deferConsume === true && parsedMode.valid && parsedMode.mode === "enforce";
      let pendingConsume = null;
      if (parsedMode.valid && parsedMode.mode === "off") {
        return { ok: true, enforced: false, observedFailure: null, matchedKeys: [], verifiedBot: null };
      }
      if (!parsedMode.valid) {
        return {
          ok: false,
          unconfigured: true,
          code: "bot_gate_unconfigured",
          reason: staticConfigError,
          matchedKeys: [],
        };
      }

      let deps;
      let matchedKeys;
      try {
        deps = await loadDependencies({ requireReplayStore: true });
        matchedKeys = matchedRosterKeys(candidateAddresses, await loadEnforcementSet(deps.rosterAddresses, timedStamps.store));
      } catch (err) {
        const failure = {
          ok: false,
          unconfigured: true,
          code: err?.code === "signing_key_refused" ? "signing_key_refused" : "bot_gate_unconfigured",
          reason: err?.message || "Bot registration gate is not configured or unreadable.",
          matchedKeys: [],
        };
        if (parsedMode.mode === "observe") {
          return { ok: true, enforced: false, observedFailure: failure, matchedKeys: [], verifiedBot: null };
        }
        return failure;
      }

      if (matchedKeys.length === 0) {
        return { ok: true, enforced: false, observedFailure: null, matchedKeys: [], verifiedBot: null };
      }

      const nowSec = Math.floor(nowMs / 1000);
      let failure = null;
      let verifiedBot = null;
      const proofKey = requiredProofKey(matchedKeys, agentAddresses, requestAgentAddress);
      const commitment = normalizeHex(expectedCommitment, 32);

      if (!commitment || isAllZeroHex(commitment)) {
        failure = {
          ok: false,
          unconfigured: true,
          code: "bot_gate_unconfigured",
          reason: "Bot gate request commitment was not computed.",
          matchedKeys,
        };
      } else if (!validatedProof) {
        failure = {
          ok: false,
          unconfigured: false,
          code: "bot_proof_required",
          reason: "Registered roster bot key requires a valid botGate proof.",
          matchedKeys,
        };
      } else {
        let verified;
        try {
          verified = await verifyRegisteredBot({
            botPublicKeyHex: validatedProof.botPublicKeyHex,
            botProof: validatedProof.botProof,
            now: nowSec,
            store: timedStamps.store,
            replayStore: {
              async consume(args) {
                if (timedStamps.timeout()) throw timedStamps.timeout();
                const full = {
                  ...args,
                  proofTimestamp: Number(validatedProof.botProof.timestamp),
                  verifiedAtSec: nowSec,
                };
                if (!deferred) return replayStore.consume(full);
                if (typeof replayStore.inspect !== "function") {
                  throw Object.assign(new Error("Bot gate replay store cannot check a proof without using it."), {
                    code: "bot_gate_unconfigured",
                  });
                }
                const checked = await replayStore.inspect(full);
                if (checked && checked.ok === true) pendingConsume = full;
                return checked;
              },
            },
            trustedAttestorVkHex: deps.trustedAttestorVkHex,
            denylist: parsedDenylist,
            verifyOnChain: false,
            expectedAction,
            expectedCommitment: commitment,
          });
        } catch (err) {
          failure = {
            ok: false,
            unconfigured: true,
            code: "bot_gate_unconfigured",
            reason: err?.message || "Bot registration gate verification failed due to storage error.",
            matchedKeys,
          };
        }
        if (!failure && (!verified || !verified.ok || !isRegisteredBotSessionResult(verified))) {
          const isUnconfigured = verified?.code === "gate_unconfigured";
          failure = {
            ok: false,
            unconfigured: isUnconfigured,
            code: verified?.code || "bot_gate_denied",
            reason: verified?.reason || "Bot registration gate verification failed.",
            matchedKeys,
          };
        } else if (!failure) {
          const provenAddress = normalizeHex(verified.botAddress, 32);
          const proofPublicKey = normalizeHex(validatedProof.botPublicKeyHex, ML_DSA_87_PUBLIC_KEY_LEN);
          const derivedProofAddress = proofPublicKey ? deriveThyreosAddress(proofPublicKey) : null;
          if (provenAddress !== proofKey || derivedProofAddress !== proofKey) {
            failure = {
              ok: false,
              unconfigured: false,
              code: "bot_key_mismatch",
              reason: "botGate proof must be signed by the roster key required for this request.",
              matchedKeys,
            };
          } else if (normalizeHex(validatedProof.botProof?.commitment, 32) !== commitment) {
            failure = {
              ok: false,
              unconfigured: false,
              code: "bad_bot_proof",
              reason: "botProof.commitment does not match this request.",
              matchedKeys,
            };
          } else {
            verifiedBot = verified;
          }
        }
      }

      // Also verify every other matched roster key (including historical keys) has a valid current stamp.
      if (!failure) {
        const provenAddress = normalizeHex(verifiedBot?.botAddress, 32);
        for (const addr of matchedKeys) {
          if (addr === provenAddress) continue;
          let status;
          try {
            status = await checkRegisteredBotStatus({
              botAddressHex: addr,
              store: timedStamps.store,
              trustedAttestorVkHex: deps.trustedAttestorVkHex,
              denylist: parsedDenylist,
              now: nowSec,
            });
          } catch (err) {
            failure = {
              ok: false,
              unconfigured: true,
              code: "bot_gate_unconfigured",
              reason: err?.message || "Stamp store is unreadable.",
              matchedKeys,
            };
            break;
          }
          if (!statusAccepted(status, addr)) {
            const mismatch = Boolean(status?.ok);
            failure = {
              ok: false,
              unconfigured: status?.code === "gate_unconfigured",
              code: mismatch ? "bot_key_mismatch" : status?.code || "bot_gate_denied",
              reason: mismatch
                ? "Status result for roster key " + addr + " is not a status result for that address."
                : status?.reason || "Roster key " + addr + " does not have a valid current stamp.",
              matchedKeys,
            };
            break;
          }
        }
      }

      if (failure) {
        if (parsedMode.mode === "observe") {
          return { ok: true, enforced: false, observedFailure: failure, matchedKeys, verifiedBot: null };
        }
        return failure;
      }

      const result = { ok: true, enforced: parsedMode.mode === "enforce", observedFailure: null, matchedKeys, verifiedBot };
      if (deferred && pendingConsume) {
        result.commitProof = () => replayStore.consume(pendingConsume);
        result.prepareProof = () => {
          if (typeof replayStore.prepare !== "function") {
            throw Object.assign(new Error("Bot gate replay store cannot prepare a proof record."), {
              code: "bot_gate_unconfigured",
            });
          }
          return replayStore.prepare(pendingConsume);
        };
      }
      return result;
    },

    /**
     * Payment-time / review-time status check (no fresh bot signature required).
     * Checks every involved roster key (including historical keys) with checkRegisteredBotStatus.
     */
    async checkStatus({ candidateAddresses, nowMs }, timedStamps) {
      if (parsedMode.valid && parsedMode.mode === "off") {
        return { ok: true, enforced: false, observedFailure: null, matchedKeys: [] };
      }
      if (!parsedMode.valid) {
        return {
          ok: false,
          unconfigured: true,
          code: "bot_gate_unconfigured",
          reason: staticConfigError,
          matchedKeys: [],
        };
      }

      let deps;
      let matchedKeys;
      try {
        deps = await loadDependencies({ requireReplayStore: true });
        matchedKeys = matchedRosterKeys(candidateAddresses, await loadEnforcementSet(deps.rosterAddresses, timedStamps.store));
      } catch (err) {
        const failure = {
          ok: false,
          unconfigured: true,
          code: err?.code === "signing_key_refused" ? "signing_key_refused" : "bot_gate_unconfigured",
          reason: err?.message || "Bot registration gate is not configured or unreadable.",
          matchedKeys: [],
        };
        if (parsedMode.mode === "observe") {
          return { ok: true, enforced: false, observedFailure: failure, matchedKeys: [] };
        }
        return failure;
      }

      if (matchedKeys.length === 0) {
        return { ok: true, enforced: false, observedFailure: null, matchedKeys: [] };
      }

      const nowSec = Math.floor(nowMs / 1000);
      let failure = null;
      for (const addr of matchedKeys) {
        let status;
        try {
          status = await checkRegisteredBotStatus({
            botAddressHex: addr,
            store: timedStamps.store,
            trustedAttestorVkHex: deps.trustedAttestorVkHex,
            denylist: parsedDenylist,
            now: nowSec,
          });
        } catch (err) {
          failure = {
            ok: false,
            unconfigured: true,
            code: "bot_gate_unconfigured",
            reason: err?.message || "Stamp store is unreadable.",
            matchedKeys,
          };
          break;
        }
        if (!statusAccepted(status, addr)) {
          const mismatch = Boolean(status?.ok);
          failure = {
            ok: false,
            unconfigured: status?.code === "gate_unconfigured",
            code: mismatch ? "bot_key_mismatch" : status?.code || "bot_gate_denied",
            reason: mismatch
              ? "Status result for roster key " + addr + " is not a status result for that address."
              : status?.reason || "Roster key " + addr + " does not have a valid current stamp.",
            matchedKeys,
          };
          break;
        }
      }

      if (failure) {
        if (parsedMode.mode === "observe") {
          return { ok: true, enforced: false, observedFailure: failure, matchedKeys };
        }
        return failure;
      }

      return { ok: true, enforced: parsedMode.mode === "enforce", observedFailure: null, matchedKeys };
    },
  };
  function withStampTimeout(name) {
    const check = gate[name];
    return async (args) => {
      const timedStamps = createTimedStampStore(stampStore);
      let result;
      try {
        result = await check(args, timedStamps);
      } catch (err) {
        if (!timedStamps.timeout()) throw err;
        result = null;
      }
      const timeoutError = timedStamps.timeout();
      if (!timeoutError) return result;
      const matchedKeys = result?.matchedKeys || [];
      const failure = {
        ok: false,
        unconfigured: true,
        code: "bot_gate_unconfigured",
        reason: timeoutError.message,
        matchedKeys,
      };
      if (parsedMode.mode === "observe") {
        const observed = { ok: true, enforced: false, observedFailure: failure, matchedKeys };
        if (name === "checkRequest") observed.verifiedBot = null;
        return observed;
      }
      return failure;
    };
  }
  gate.replayStorage = replayStore && replayStore.storage ? replayStore.storage : null;
  gate.checkRequest = withStampTimeout("checkRequest");
  gate.checkStatus = withStampTimeout("checkStatus");
  return gate;
}

/**
 * Build a RewardsBotGate from Cloudflare Worker env bindings and Durable Object storage.
 */
export function buildRewardsBotGateFromEnv(env, storage, { now = () => Date.now() } = {}) {
  const parsedMode = parseBotGateMode(env?.BOT_GATE_MODE);
  if (parsedMode.valid && parsedMode.mode === "off") {
    return createRewardsBotGate({ mode: "off" });
  }
  if (!parsedMode.valid) {
    return createRewardsBotGate({ mode: env?.BOT_GATE_MODE });
  }

  let configError = null;
  let stampStore = null;
  try {
    if (env?.AGENTBV_STAMP_STORE && typeof env.AGENTBV_STAMP_STORE.get === "function") {
      stampStore = createKvStampStore(env.AGENTBV_STAMP_STORE);
    } else if (env?.AGENTBV_STAMP_STORE_JSON) {
      stampStore = createSnapshotStampStore(env.AGENTBV_STAMP_STORE_JSON);
    }
  } catch (err) {
    configError = err?.message || "Bot gate stamp store configuration is invalid.";
  }

  let rosterStore = null;
  if (!configError) {
    try {
      const rosterKey = env?.BOT_GATE_ROSTER_KEY || DEFAULT_ROSTER_KV_KEY;
      if (env?.BOT_GATE_ROSTER_KV && typeof env.BOT_GATE_ROSTER_KV.get === "function") {
        rosterStore = createKvRosterStore(env.BOT_GATE_ROSTER_KV, rosterKey);
      } else if (env?.BOT_GATE_ROSTER_JSON) {
        rosterStore = createSnapshotRosterStore(env.BOT_GATE_ROSTER_JSON);
      } else if (env?.BOT_GATE_ROSTER_KEY && env?.AGENTBV_STAMP_STORE && typeof env.AGENTBV_STAMP_STORE.get === "function") {
        rosterStore = createKvRosterStore(env.AGENTBV_STAMP_STORE, rosterKey);
      }
    } catch (err) {
      configError = err?.message || "Bot gate roster configuration is invalid.";
    }
  }

  let replayStore = null;
  if (!configError && storage) {
    try {
      replayStore = createLedgerReplayStore(storage, { now });
    } catch (err) {
      configError = err?.message || "Bot gate replay store configuration is invalid.";
    }
  }

  const attestorVkKv =
    env?.BOT_GATE_ROSTER_KV && typeof env.BOT_GATE_ROSTER_KV.get === "function"
      ? env.BOT_GATE_ROSTER_KV
      : env?.AGENTBV_STAMP_STORE && typeof env.AGENTBV_STAMP_STORE.get === "function"
        ? env.AGENTBV_STAMP_STORE
        : null;

  return createRewardsBotGate({
    mode: parsedMode.mode,
    stampStore,
    rosterStore,
    replayStore,
    attestorVkB64: env?.BOT_GATE_ATTESTOR_VK_B64 || null,
    attestorVkSha256: env?.BOT_GATE_ATTESTOR_VK_SHA256 || null,
    attestorVkKv,
    attestorVkKey: env?.BOT_GATE_ATTESTOR_VK_KEY || DEFAULT_ATTESTOR_VK_KV_KEY,
    denylist: env?.BOT_GATE_DENYLIST_JSON || env?.AGENTBV_DENYLIST_JSON || [],
    configError,
  });
}
