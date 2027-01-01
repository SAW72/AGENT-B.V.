/**
 * Browser rewards client for Agent BV.
 * Signs challenge messages in memory. Never sends a secret key to the network.
 */

import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SECRET_KEY_LEN,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
} from "../shared/thyreos-client/version.mjs";
import {
  bytesToHex,
  deriveThyreosAddress,
  hexToBytes,
} from "../shared/thyreos-client/wallet.mjs";

export const REWARDS_SIGN_CONTEXT = "thyreos/rewards/v1";
export const REWARDS_DISCLAIMER =
  "Testnet only. These tokens have no monetary value. No conversion to a future mainnet token is promised.";
export const REWARDS_REQUEST_TIMEOUT_MS = 12000;
export const REWARDS_OFFLINE_MESSAGE =
  "Can't reach the rewards service right now. Try again in a minute.";
export const REWARDS_WALLET_STORE_KEY = "thyreos-abv-rewards-wallet";
export const REWARDS_UNLOCK_THROTTLE_KEY = "thyreos-abv-rewards-unlock-throttle";
export const MIN_NEW_WALLET_PASSWORD_LENGTH = 16;
export const LEGACY_PBKDF2_ITERATIONS = 210000;
export const PBKDF2_ITERATIONS = 600000;
export const UNLOCK_FAILURE_LIMIT = 5;
export const UNLOCK_LOCKOUT_MS = 30000;
export const UNLOCK_LOCKOUT_MAX_MS = 15 * 60 * 1000;
export const UNLOCK_LOCKOUT_MESSAGE = "Too many unlock attempts. Wait and try again.";
export const SAVED_WALLET_STORAGE_WARNING =
  "A saved wallet ciphertext in this browser can be copied by any script or profile reader on this origin. Client-side lockout does not stop offline password guessing, so security depends on a strong unique password.";

const textEncoder = new TextEncoder();

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export function parseChallengeMessage(message) {
  if (message && typeof message === "object" && !Array.isArray(message)) {
    return message;
  }
  const parsed = JSON.parse(String(message ?? ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Rewards challenge message must be a JSON object.");
  }
  return parsed;
}

export function expectedChallengeDomain(purpose) {
  return `thyreos/rewards/${purpose}/v1`;
}

export function challengeSignBytes(message) {
  if (typeof message === "string") {
    return textEncoder.encode(message);
  }
  if (message && typeof message === "object") {
    return textEncoder.encode(canonicalJson(message));
  }
  return textEncoder.encode(String(message ?? ""));
}

export function signRewardsChallenge(wallet, message, purpose) {
  if (!wallet?.secretKey || !wallet?.publicKey) {
    throw new Error("A wallet is required to sign a rewards challenge.");
  }
  const parsed = parseChallengeMessage(message);
  const expectedPurpose = String(purpose || parsed.purpose || "");
  if (!expectedPurpose || parsed.domain !== expectedChallengeDomain(expectedPurpose)) {
    throw new Error("Rewards challenge domain is not valid.");
  }
  const bytes = challengeSignBytes(message);
  const signature = ml_dsa87.sign(bytes, wallet.secretKey, {
    context: textEncoder.encode(REWARDS_SIGN_CONTEXT),
  });
  return {
    publicKey: wallet.publicKeyHex || bytesToHex(wallet.publicKey),
    signature: bytesToHex(signature),
  };
}

function randomIdempotencyKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `abv-${bytesToHex(bytes)}`;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Rewards response was not JSON.");
  }
}

export function rewardsErrorInfo(parsed, status) {
  const nested = parsed?.error;
  const nestedObject = nested && typeof nested === "object" ? nested : null;
  const code = String(nestedObject?.code || parsed?.code || "");
  if (status === 404 || code === "not_found") {
    return {
      code: code || "not_found",
      message: "That rewards challenge or action was not found. It may have expired. Start sign-in again.",
    };
  }
  if (status === 410 || code === "expired") {
    return {
      code: code || "expired",
      message: "That rewards challenge expired. Sign in again.",
    };
  }
  const message =
    (nestedObject && nestedObject.message) ||
    (typeof nested === "string" ? nested : "") ||
    parsed?.message ||
    `Rewards request failed with HTTP ${status}.`;
  return {
    code,
    message: String(message),
    details: nestedObject?.details || parsed?.details || null,
  };
}

export function capReachedPartialChoice(err) {
  const details = err?.details || err?.body?.error?.details || null;
  const options = Array.isArray(details?.options) ? details.options : [];
  if (err?.code !== "cap_reached" && err?.body?.error?.code !== "cap_reached") return null;
  if (!options.includes("accept_partial")) return null;
  return {
    requestedAmount: details.requestedAmount ?? null,
    availableAmount: details.availableAmount ?? null,
    nextAvailableAt: details.nextAvailableAt ?? null,
    limit: details.limit ?? null,
    options,
  };
}

export function signAgentEvidence(agentWallet, payload) {
  if (!agentWallet?.secretKey || !agentWallet?.publicKey) {
    throw new Error("An agent wallet is required to sign evidence.");
  }
  const bytes = textEncoder.encode(canonicalJson(payload));
  const signature = ml_dsa87.sign(bytes, agentWallet.secretKey, {
    context: textEncoder.encode(REWARDS_SIGN_CONTEXT),
  });
  return {
    publicKey: agentWallet.publicKeyHex || bytesToHex(agentWallet.publicKey),
    signature: bytesToHex(signature),
  };
}

function rewardsTransportError(kind, cause) {
  return Object.assign(new Error(REWARDS_OFFLINE_MESSAGE), {
    code: kind === "timeout" ? "rewards_timeout" : "rewards_unreachable",
    friendly: REWARDS_OFFLINE_MESSAGE,
    rewardsTransport: true,
    cause,
  });
}

/** The exact JSON body reserveAction sends. Used to tell one reservation action from another. */
export function reservationRequestBody(body) {
  return {
    ...body,
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
  };
}

export const REWARDS_RESERVATION_STORE_KEY = "thyreos-abv-rewards-reservations";
const RESERVATION_KEY_RE = /^[A-Za-z0-9._:-]{16,128}$/;

function reservationStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

const TX_HEX_RE = /^[0-9a-f]{64}$/;

function validTxOrNull(value) {
  return value == null || (typeof value === "string" && TX_HEX_RE.test(value));
}

const SET_ASIDE_MAX_CHARS = 16384;
const SET_ASIDE_MAX_ENTRIES = 3;

export const REWARDS_RESERVATION_SET_ASIDE_KEY = `${REWARDS_RESERVATION_STORE_KEY}-set-aside`;

function validKey(key) {
  return typeof key === "string" && RESERVATION_KEY_RE.test(key);
}

// Keep the saved key when it is valid, even if other fields are damaged.
// A damaged transaction or commitment is never trusted: it is cleared, so the
// record is treated as not anchored and nothing is reported from it.
function repairReservationRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  if (!validKey(record.key)) return null;
  const clean = { ...record };
  let changed = false;
  const anchorOk = validTxOrNull(record.anchorTx) && record.anchorTx != null;
  if (!validTxOrNull(record.anchorTx)) {
    // The hash is not trusted, but a damaged hash means this stamp may already
    // have been anchored. Keep that doubt so the page can ask before sending.
    if (record.anchorTx != null) clean.maybeAnchored = true;
    clean.anchorTx = null;
    clean.anchorCommitment = null;
    changed = true;
  } else if (!validTxOrNull(record.anchorCommitment)) {
    clean.anchorCommitment = null;
    changed = true;
  }
  if (record.partialBody != null && (typeof record.partialBody !== "object" || Array.isArray(record.partialBody))) {
    delete clean.partialBody;
    changed = true;
  }
  if (record.expiresAt != null && typeof record.expiresAt !== "string") {
    delete clean.expiresAt;
    changed = true;
  }
  if (record.actionId != null && typeof record.actionId !== "string") {
    delete clean.actionId;
    changed = true;
  }
  if (record.previousUnrewardedTx != null && !validTxOrNull(record.previousUnrewardedTx)) {
    delete clean.previousUnrewardedTx;
    changed = true;
  }
  return { record: clean, changed };
}

// Data that cannot be read at all is set aside under a separate name, bounded in
// size and count. It is never read back for retries, so it cannot anchor or pay.
function setAsideUnreadable(storage, raw) {
  const target = reservationStorage(storage);
  if (!target) return;
  try {
    let list = [];
    try {
      const parsed = JSON.parse(target.getItem(REWARDS_RESERVATION_SET_ASIDE_KEY) || "[]");
      if (Array.isArray(parsed)) list = parsed.filter((item) => typeof item === "string");
    } catch {
      list = [];
    }
    list.push(String(raw ?? "").slice(0, SET_ASIDE_MAX_CHARS));
    list = list.slice(-SET_ASIDE_MAX_ENTRIES);
    target.setItem(REWARDS_RESERVATION_SET_ASIDE_KEY, JSON.stringify(list));
  } catch {
    // Ignore.
  }
}

function readReservationStore(storage) {
  const target = reservationStorage(storage);
  let raw = null;
  try {
    raw = target?.getItem(REWARDS_RESERVATION_STORE_KEY) ?? null;
  } catch {
    return {};
  }
  if (raw == null || raw === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    setAsideUnreadable(storage, raw);
    try {
      target?.removeItem?.(REWARDS_RESERVATION_STORE_KEY);
    } catch {
      // Ignore.
    }
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    setAsideUnreadable(storage, raw);
    try {
      target?.removeItem?.(REWARDS_RESERVATION_STORE_KEY);
    } catch {
      // Ignore.
    }
    return {};
  }
  const clean = {};
  let changed = false;
  for (const [id, record] of Object.entries(parsed)) {
    const repaired = repairReservationRecord(record);
    if (!repaired) {
      // No usable key. Set this one entry aside; the other entries stay.
      setAsideUnreadable(storage, JSON.stringify({ [id]: record }));
      changed = true;
      continue;
    }
    if (repaired.changed) changed = true;
    clean[id] = repaired.record;
  }
  if (changed) {
    try {
      writeReservationStore(storage, clean);
    } catch {
      // Ignore.
    }
  }
  return clean;
}

function writeReservationStore(storage, store) {
  const target = reservationStorage(storage);
  if (!target) throw new Error("Browser storage is not available.");
  target.setItem(REWARDS_RESERVATION_STORE_KEY, JSON.stringify(store));
}

/**
 * One Idempotency-Key per reservation action (the exact request body, sender included).
 * The key is saved before the first request and kept across reloads until the action settles.
 */
export function reservationActionId(body) {
  return canonicalJson(reservationRequestBody(body));
}

export function loadReservationRecord(body, storage) {
  const record = readReservationStore(storage)[reservationActionId(body)];
  if (!record || typeof record.key !== "string" || !RESERVATION_KEY_RE.test(record.key)) return null;
  return record;
}

export function ensureReservationRecord(body, storage) {
  const id = reservationActionId(body);
  const store = readReservationStore(storage);
  const existing = store[id];
  if (existing && typeof existing.key === "string" && RESERVATION_KEY_RE.test(existing.key)) return existing;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const record = { key: `abv-${bytesToHex(bytes)}`, anchorTx: null, anchorCommitment: null };
  store[id] = record;
  writeReservationStore(storage, store);
  return record;
}

export function updateReservationRecord(body, patch, storage) {
  const id = reservationActionId(body);
  const store = readReservationStore(storage);
  if (!store[id]) return null;
  store[id] = { ...store[id], ...patch };
  writeReservationStore(storage, store);
  return store[id];
}

// All saved reservation records, as [{ id, record }]. Corrupted entries are discarded first.
export function listReservationRecords(storage) {
  return Object.entries(readReservationStore(storage)).map(([id, record]) => ({ id, record }));
}

export function dropReservationRecordById(id, storage) {
  const store = readReservationStore(storage);
  if (!(id in store)) return;
  delete store[id];
  try {
    writeReservationStore(storage, store);
  } catch {
    // Ignore.
  }
}

export function dropReservationRecord(body, storage) {
  const id = reservationActionId(body);
  const store = readReservationStore(storage);
  if (!store[id]) return;
  delete store[id];
  try {
    writeReservationStore(storage, store);
  } catch {
    // A stale record is replayed safely by the service, so a failed delete is not fatal.
  }
}

export const REWARDS_REGISTRATION_WAIT_KEY = "thyreos-abv-rewards-registration-wait";
export const REGISTRATION_WAIT_DEFAULT_SECONDS = 60;
export const REGISTRATION_WAIT_MAX_SECONDS = 600;

export function registrationWaitSeconds(value) {
  if (typeof value !== "string") return REGISTRATION_WAIT_DEFAULT_SECONDS;
  const text = value.trim();
  if (!/^[0-9]+$/.test(text)) return REGISTRATION_WAIT_DEFAULT_SECONDS;
  const seconds = Number(text);
  if (seconds === 0) return REGISTRATION_WAIT_DEFAULT_SECONDS;
  return Math.min(seconds, REGISTRATION_WAIT_MAX_SECONDS);
}

function rateLimitError(remaining, cause = null) {
  const err = cause || new Error("The rewards service is limiting reward requests.");
  err.registrationRateLimited = true;
  err.status = 429;
  err.code = "rate_limited";
  err.retryAfterSeconds = remaining;
  return err;
}

export function createRewardsClient({
  fetchImpl = globalThis.fetch,
  timeoutMs = REWARDS_REQUEST_TIMEOUT_MS,
  getWaitScope = () => "",
} = {}) {
  let sessionToken = "";
  let registrationWaitUntil = 0;
  let registrationWaitScope = "";
  let registrationWaitUnsaved = false;

  async function request(path, { method = "GET", body, auth = false, idempotencyKey = "" } = {}) {
    const headers = { accept: "application/json" };
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["Idempotency-Key"] = idempotencyKey || randomIdempotencyKey();
    }
    if (auth) {
      if (!sessionToken) throw new Error("Sign in to rewards first.");
      headers["X-Builder-Session"] = sessionToken;
    }
    const controller = new AbortController();
    let timer;
    let expired = false;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(rewardsTransportError("timeout"));
        controller.abort();
      }, timeoutMs);
    });
    let response;
    let parsed;
    try {
      const result = await Promise.race([
        (async () => {
          let res;
          try {
            res = await fetchImpl(path, {
              method,
              headers,
              body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
              signal: controller.signal,
            });
          } catch (err) {
            throw rewardsTransportError(expired ? "timeout" : "unreachable", err);
          }
          try {
            return { response: res, parsed: await readJson(res) };
          } catch (err) {
            if (expired) throw rewardsTransportError("timeout", err);
            if (err?.message === "Rewards response was not JSON.") throw err;
            throw rewardsTransportError("unreachable", err);
          }
        })(),
        deadline,
      ]);
      response = result.response;
      parsed = result.parsed;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const relayFailure =
        response.headers && typeof response.headers.get === "function"
          ? response.headers.get("X-Thyreos-Rewards-Failure")
          : null;
      if (relayFailure === "timeout" || relayFailure === "unreachable") {
        const err = rewardsTransportError(relayFailure);
        err.status = response.status;
        throw err;
      }
      const info = rewardsErrorInfo(parsed || {}, response.status);
      const err = new Error(info.message);
      err.status = response.status;
      err.body = parsed;
      err.code = info.code;
      err.rewardsPath = path;
      err.rewardsMethod = method;
      err.details = info.details;
      if (response.headers && typeof response.headers.get === "function") {
        err.retryAfter = response.headers.get("Retry-After");
      }
      throw err;
    }
    return parsed;
  }

  return {
    getStatus() {
      return request("/api/rewards/status");
    },
    getRules() {
      return request("/api/rewards/rules");
    },
    getBuilder() {
      return request("/api/rewards/builder", { auth: true });
    },
    createChallenge(body, { auth = false } = {}) {
      return request("/api/rewards/challenges", { method: "POST", body, auth });
    },
    completeChallenge(challengeId, body, { auth = false } = {}) {
      return request(`/api/rewards/challenges/${challengeId}/complete`, {
        method: "POST",
        body,
        auth,
      });
    },
    waitKey() {
      const scope = String(getWaitScope() || "").toLowerCase().replace(/^0x/, "");
      return scope ? REWARDS_REGISTRATION_WAIT_KEY + ":" + scope : REWARDS_REGISTRATION_WAIT_KEY;
    },
    readWait() {
      const key = this.waitKey();
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(key) || "null"); } catch { saved = null; }
      if (saved && Number.isFinite(saved.until)) return saved;
      // Old browser-wide key from 9b71e00. Use it only for the wallet that saved it.
      try {
        const legacy = JSON.parse(localStorage.getItem(REWARDS_REGISTRATION_WAIT_KEY) || "null");
        if (!legacy || !Number.isFinite(legacy.until)) return null;
        const scope = String(getWaitScope() || "").toLowerCase().replace(/^0x/, "");
        if (legacy.wallet && scope && String(legacy.wallet).toLowerCase().replace(/^0x/, "") === scope) return legacy;
        if (!legacy.wallet && scope) {
          const owners = new Set();
          try {
            const store = JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}");
            for (const id of Object.keys(store || {})) {
              try {
                const body = JSON.parse(id);
                if (body?.sender) owners.add(String(body.sender).toLowerCase().replace(/^0x/, ""));
              } catch {}
            }
          } catch {}
          if (owners.size === 1 && owners.has(scope)) {
            localStorage.setItem(key, JSON.stringify({ until: legacy.until, wallet: scope }));
            localStorage.removeItem(REWARDS_REGISTRATION_WAIT_KEY);
            return legacy;
          }
        }
      } catch {}
      return null;
    },
    reserveAction(body, { idempotencyKey = "" } = {}) {
      // This limit is per builder, so it applies to every reservation request,
      // including checks of earlier reservations, later clicks and reloads.
      const now = Date.now();
      const scopeNow = String(getWaitScope() || "").toLowerCase().replace(/^0x/, "");
      if (scopeNow !== registrationWaitScope) {
        registrationWaitUntil = 0;
        registrationWaitScope = scopeNow;
      }
      let until = registrationWaitUntil;
      try {
        const saved = this.readWait();
        if (saved && Number.isFinite(saved.until)) until = Math.max(until, saved.until);
        else if (saved === null && !registrationWaitUnsaved) until = 0;
      } catch {
        // Keep the in-memory wait.
      }
      const maxMs = REGISTRATION_WAIT_MAX_SECONDS * 1000;
      if (until - now > maxMs) {
        // The clock moved back or the saved value is damaged. Bound the wait.
        until = now + maxMs;
        registrationWaitUntil = until;
        try {
          localStorage.setItem(this.waitKey(), JSON.stringify({ until, wallet: String(getWaitScope() || "").toLowerCase().replace(/^0x/, "") }));
        } catch {
          registrationWaitUnsaved = true;
        }
      }
      if (until > now) {
        return Promise.reject(rateLimitError(Math.max(1, Math.ceil((until - now) / 1000))));
      }
      if (until) {
        registrationWaitUntil = 0;
        registrationWaitUnsaved = false;
        try {
          localStorage.removeItem(this.waitKey());
        } catch {
          // An expired value does not block requests.
        }
      }
      return request("/api/rewards/actions", {
        method: "POST",
        auth: true,
        idempotencyKey,
        body: reservationRequestBody(body),
      }).catch((err) => {
        const serviceError = err?.body?.error;
        if (
          err?.status === 429 &&
          serviceError &&
          typeof serviceError === "object" &&
          serviceError.code === "rate_limited"
        ) {
          const seconds = registrationWaitSeconds(err.retryAfter);
          registrationWaitUntil = Date.now() + seconds * 1000;
          try {
            localStorage.setItem(this.waitKey(), JSON.stringify({ until: registrationWaitUntil, wallet: String(getWaitScope() || "").toLowerCase().replace(/^0x/, "") }));
            registrationWaitUnsaved = false;
          } catch {
            registrationWaitUnsaved = true;
          }
          throw rateLimitError(seconds, err);
        }
        throw err;
      });
    },
    reportSubmission(actionId, tx) {
      return request(`/api/rewards/actions/${actionId}/submission`, {
        method: "POST",
        auth: true,
        body: {
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
          tx,
        },
      });
    },
    getAction(actionId) {
      return request(`/api/rewards/actions/${actionId}`, { auth: true });
    },
    submitEvidence(actionId, body) {
      return request(`/api/rewards/actions/${actionId}/evidence`, {
        method: "POST",
        auth: true,
        body,
      });
    },
    setSessionToken(token) {
      sessionToken = String(token || "");
    },
    getSessionToken() {
      return sessionToken;
    },
    clearSession() {
      sessionToken = "";
    },
    hasSession() {
      return Boolean(sessionToken);
    },
  };
}

function b64encode(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
  return btoa(text);
}

function b64decode(text) {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

async function deriveAesKey(password, salt, iterations) {
  const material = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function walletStoreError(message, code) {
  return Object.assign(new Error(message), { code, friendly: message });
}

function bytesEqual(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array) || left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

function assertSavableWalletKey(secretKey, publicKey, wallet) {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== ML_DSA_87_SECRET_KEY_LEN) {
    throw walletStoreError("The wallet secret key is missing or the wrong length.", "bad_wallet_key");
  }
  let nonzero = 0;
  for (let i = 0; i < secretKey.length; i += 1) nonzero |= secretKey[i];
  if (nonzero === 0) {
    throw walletStoreError("The wallet secret key is wiped and cannot be saved.", "bad_wallet_key");
  }
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== ML_DSA_87_PUBLIC_KEY_LEN) {
    throw walletStoreError("The wallet public key is missing or the wrong length.", "bad_wallet_key");
  }
  let derivedPublic;
  try {
    derivedPublic = ml_dsa87.getPublicKey(secretKey);
  } catch {
    throw walletStoreError("The wallet secret key does not match the public key.", "bad_wallet_key");
  }
  if (!bytesEqual(derivedPublic, publicKey)) {
    throw walletStoreError("The wallet secret key does not match the public key.", "bad_wallet_key");
  }
  const derivedAddress = deriveThyreosAddress(derivedPublic);
  if (wallet?.address instanceof Uint8Array && !bytesEqual(derivedAddress, wallet.address)) {
    throw walletStoreError("The wallet secret key does not match the address.", "bad_wallet_key");
  }
}

function savedWalletIterations(saved) {
  if (!saved || typeof saved !== "object") {
    throw walletStoreError("The saved wallet record is incomplete.", "bad_record");
  }
  if (!Object.prototype.hasOwnProperty.call(saved, "iterations")) {
    if (saved.v === 1) return LEGACY_PBKDF2_ITERATIONS;
    throw walletStoreError("The saved wallet uses an unsupported password setting.", "bad_iterations");
  }
  if (!Number.isInteger(saved.iterations) || saved.iterations < LEGACY_PBKDF2_ITERATIONS) {
    throw walletStoreError("The saved wallet uses an unsupported password setting.", "bad_iterations");
  }
  if (saved.iterations === LEGACY_PBKDF2_ITERATIONS || saved.iterations === PBKDF2_ITERATIONS) {
    return saved.iterations;
  }
  throw walletStoreError("The saved wallet uses an unsupported password setting.", "bad_iterations");
}

function capLockedUntil(lockedUntil, now = Date.now()) {
  if (!Number.isFinite(lockedUntil) || lockedUntil <= 0) return 0;
  const maxLockedUntil = now + UNLOCK_LOCKOUT_MAX_MS;
  return lockedUntil > maxLockedUntil ? maxLockedUntil : lockedUntil;
}

function lockoutDurationMs(lockoutCount) {
  const steps = Number.isInteger(lockoutCount) && lockoutCount > 0 ? lockoutCount : 0;
  const duration = UNLOCK_LOCKOUT_MS * (2 ** steps);
  return duration > UNLOCK_LOCKOUT_MAX_MS ? UNLOCK_LOCKOUT_MAX_MS : duration;
}

function failClosedThrottle(storage, now = Date.now()) {
  const lockedUntil = now + UNLOCK_LOCKOUT_MS;
  const state = {
    failures: UNLOCK_FAILURE_LIMIT,
    lockedUntil,
    lockoutCount: 1,
    lockoutMs: UNLOCK_LOCKOUT_MS,
  };
  try {
    writeUnlockThrottle(storage, state);
  } catch {
    // The in-memory fail-closed state still blocks this attempt.
  }
  return state;
}

function readUnlockThrottle(storage, now = Date.now()) {
  const raw = storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY);
  if (!raw) return { failures: 0, lockedUntil: 0, lockoutCount: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return failClosedThrottle(storage, now);
    }
    const failures = Number(parsed.failures);
    const lockedUntil = Number(parsed.lockedUntil);
    const lockoutCount = Number(parsed.lockoutCount);
    if (
      (parsed.failures != null && !(Number.isInteger(failures) && failures >= 0)) ||
      (parsed.lockedUntil != null && !Number.isFinite(lockedUntil)) ||
      (parsed.lockoutCount != null && !(Number.isInteger(lockoutCount) && lockoutCount >= 0))
    ) {
      return failClosedThrottle(storage, now);
    }
    return {
      failures: Number.isInteger(failures) && failures > 0 ? failures : 0,
      lockedUntil: capLockedUntil(lockedUntil, now),
      lockoutCount: Number.isInteger(lockoutCount) && lockoutCount > 0 ? lockoutCount : 0,
    };
  } catch {
    return failClosedThrottle(storage, now);
  }
}

function writeUnlockThrottle(storage, state) {
  storage.setItem(REWARDS_UNLOCK_THROTTLE_KEY, JSON.stringify(state));
}

function clearUnlockThrottle(storage) {
  storage.removeItem(REWARDS_UNLOCK_THROTTLE_KEY);
}

function unlockThrottleState(storage, now = Date.now()) {
  const state = readUnlockThrottle(storage, now);
  if (state.lockedUntil && state.lockedUntil <= now) {
    return { failures: 0, lockedUntil: 0, lockoutCount: state.lockoutCount || 0 };
  }
  return state;
}

function assertUnlockAllowed(storage, now = Date.now()) {
  const state = unlockThrottleState(storage, now);
  if (state.lockedUntil > now) {
    throw walletStoreError(UNLOCK_LOCKOUT_MESSAGE, "unlock_throttled");
  }
}

function recordUnlockFailure(storage, now = Date.now()) {
  const current = unlockThrottleState(storage, now);
  const failures = current.failures + 1;
  const lockoutCount = current.lockoutCount || 0;
  if (failures >= UNLOCK_FAILURE_LIMIT) {
    const lockoutMs = lockoutDurationMs(lockoutCount);
    const lockedUntil = now + lockoutMs;
    const next = { failures, lockedUntil, lockoutCount: lockoutCount + 1, lockoutMs };
    writeUnlockThrottle(storage, next);
    return next;
  }
  const next = { failures, lockedUntil: 0, lockoutCount };
  writeUnlockThrottle(storage, next);
  return next;
}

export function newWalletPasswordError(password) {
  if (typeof password !== "string" || password.length < MIN_NEW_WALLET_PASSWORD_LENGTH) {
    return walletStoreError("Use a password of at least 16 characters.", "short_password");
  }
  if (password !== password.trim() || password.trim() === "") {
    return walletStoreError(
      "Do not use leading or trailing spaces in the wallet password.",
      "weak_password",
    );
  }
  if ([...password].every((ch) => ch === password[0])) {
    return walletStoreError("Do not use a password made of one repeated character.", "weak_password");
  }
  return null;
}

function resolveWalletSaveArgs(storageOrOptions, maybeOptions) {
  if (storageOrOptions && typeof storageOrOptions.getItem === "function") {
    return {
      storage: storageOrOptions,
      options: maybeOptions && typeof maybeOptions === "object" ? maybeOptions : {},
    };
  }
  if (storageOrOptions && typeof storageOrOptions === "object") {
    return {
      storage:
        maybeOptions && typeof maybeOptions.getItem === "function"
          ? maybeOptions
          : globalThis.localStorage,
      options: storageOrOptions,
    };
  }
  return { storage: globalThis.localStorage, options: {} };
}

export async function saveEncryptedWallet(
  wallet,
  password,
  storageOrOptions = globalThis.localStorage,
  maybeOptions = {},
) {
  const { storage, options } = resolveWalletSaveArgs(storageOrOptions, maybeOptions);
  if (!wallet?.secretKey || !wallet?.publicKey) {
    throw new Error("A wallet is required to save.");
  }
  if (!password) throw new Error("A password is required to save the wallet.");
  const passwordError = newWalletPasswordError(password);
  if (passwordError) throw passwordError;
  const secretSnapshot = wallet.secretKey instanceof Uint8Array
    ? new Uint8Array(wallet.secretKey)
    : null;
  const publicSnapshot = wallet.publicKey instanceof Uint8Array
    ? new Uint8Array(wallet.publicKey)
    : null;
  try {
    assertSavableWalletKey(secretSnapshot, publicSnapshot, wallet);
    const existing = storage.getItem(REWARDS_WALLET_STORE_KEY);
    if (options?.expectedRaw != null) {
      if (existing !== options.expectedRaw) return false;
    } else if (existing && options?.overwrite !== true) {
      throw walletStoreError(
        "A saved wallet already exists. Confirm overwrite to replace it.",
        "saved_wallet_exists",
      );
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(password, salt, PBKDF2_ITERATIONS);
    assertSavableWalletKey(secretSnapshot, publicSnapshot, {
      address: wallet.address,
    });
    const packed = new Uint8Array(secretSnapshot.length + publicSnapshot.length);
    packed.set(secretSnapshot, 0);
    packed.set(publicSnapshot, secretSnapshot.length);
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, packed),
    );
    packed.fill(0);
    if (
      options?.expectedRaw != null
      && storage.getItem(REWARDS_WALLET_STORE_KEY) !== options.expectedRaw
    ) {
      return false;
    }
    storage.setItem(
      REWARDS_WALLET_STORE_KEY,
      JSON.stringify({
        v: 1,
        salt: b64encode(salt),
        iv: b64encode(iv),
        ciphertext: b64encode(ciphertext),
        addressHex: wallet.addressHex,
        publicKeyHex: wallet.publicKeyHex,
        iterations: PBKDF2_ITERATIONS,
      }),
    );
    clearUnlockThrottle(storage);
    return true;
  } finally {
    if (secretSnapshot) secretSnapshot.fill(0);
    if (publicSnapshot) publicSnapshot.fill(0);
  }
}

export async function unlockEncryptedWallet(password, storage = globalThis.localStorage) {
  const raw = storage.getItem(REWARDS_WALLET_STORE_KEY);
  if (!raw) throw new Error("No saved rewards wallet was found.");
  const saved = JSON.parse(raw);
  const iterations = savedWalletIterations(saved);
  assertUnlockAllowed(storage);
  const salt = b64decode(saved.salt);
  const iv = b64decode(saved.iv);
  const ciphertext = b64decode(saved.ciphertext);
  const key = await deriveAesKey(password, salt, iterations);
  let packed;
  try {
    packed = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
  } catch {
    recordUnlockFailure(storage);
    throw walletStoreError("The wallet password did not unlock the saved wallet.", "unlock_failed");
  }
  const secretKey = packed.slice(0, 4896);
  const publicKey = packed.slice(4896);
  packed.fill(0);
  const address = deriveThyreosAddress(publicKey);
  clearUnlockThrottle(storage);
  const wallet = {
    publicKey,
    secretKey,
    address,
    publicKeyHex: bytesToHex(publicKey),
    addressHex: bytesToHex(address),
    legacyKdf: iterations < PBKDF2_ITERATIONS,
    upgradedKdf: false,
  };
  // Legacy records used fewer PBKDF2 iterations. Re-encrypt when the password
  // already meets the current policy. localStorage ciphertext can be copied by
  // any script or profile reader on this origin, and client-side lockout does
  // not stop offline password guessing.
  if (wallet.legacyKdf && !newWalletPasswordError(password)) {
    try {
      const current = storage.getItem(REWARDS_WALLET_STORE_KEY);
      if (current === raw) {
        const wrote = await saveEncryptedWallet(wallet, password, storage, {
          overwrite: true,
          expectedRaw: raw,
        });
        if (wrote !== false) {
          wallet.legacyKdf = false;
          wallet.upgradedKdf = true;
        }
      }
    } catch {
      // Keep the unlocked in-memory wallet even if the upgrade write fails.
    }
  }
  return wallet;
}

export function hasSavedEncryptedWallet(storage = globalThis.localStorage) {
  try {
    return Boolean(storage.getItem(REWARDS_WALLET_STORE_KEY));
  } catch {
    return false;
  }
}

function backupError(message) {
  return walletStoreError(message, "bad_backup");
}

export function validateEncryptedWalletRecord(saved) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
    throw backupError("The wallet backup file is incomplete.");
  }
  if (saved.secretKey != null || saved.privateKey != null || saved.secret != null) {
    throw backupError("The wallet backup must not contain a plaintext secret key.");
  }
  if (typeof saved.salt !== "string" || typeof saved.iv !== "string" || typeof saved.ciphertext !== "string") {
    throw backupError("The wallet backup file is incomplete.");
  }
  savedWalletIterations(saved);
  return saved;
}

export function parseEncryptedWalletBackup(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ""));
  } catch {
    throw backupError("The wallet backup file is not valid JSON.");
  }
  return validateEncryptedWalletRecord(parsed);
}

export function readSavedEncryptedWalletRecord(storage = globalThis.localStorage) {
  const raw = storage.getItem(REWARDS_WALLET_STORE_KEY);
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw backupError("The saved wallet record is not valid JSON.");
  }
  return validateEncryptedWalletRecord(parsed);
}

export function encryptedWalletBackupJson(storage = globalThis.localStorage) {
  const record = readSavedEncryptedWalletRecord(storage);
  if (!record) {
    throw walletStoreError("Save the wallet before exporting an encrypted backup.", "missing_backup");
  }
  const exported = {
    v: record.v ?? 1,
    salt: record.salt,
    iv: record.iv,
    ciphertext: record.ciphertext,
  };
  if (typeof record.addressHex === "string") exported.addressHex = record.addressHex;
  if (typeof record.publicKeyHex === "string") exported.publicKeyHex = record.publicKeyHex;
  if (record.iterations != null) exported.iterations = record.iterations;
  return JSON.stringify(exported);
}

export async function decryptEncryptedWalletRecord(
  recordOrJson,
  password,
  storage = globalThis.localStorage,
) {
  const record =
    typeof recordOrJson === "string"
      ? parseEncryptedWalletBackup(recordOrJson)
      : validateEncryptedWalletRecord(recordOrJson);
  const iterations = savedWalletIterations(record);
  if (!password) {
    throw walletStoreError("A password is required to unlock the wallet backup.", "unlock_failed");
  }
  assertUnlockAllowed(storage);
  const salt = b64decode(record.salt);
  const iv = b64decode(record.iv);
  const ciphertext = b64decode(record.ciphertext);
  const key = await deriveAesKey(password, salt, iterations);
  let packed;
  try {
    packed = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
  } catch {
    recordUnlockFailure(storage);
    throw walletStoreError("The wallet password did not unlock the saved wallet.", "unlock_failed");
  }
  const secretKey = packed.slice(0, 4896);
  const publicKey = packed.slice(4896);
  packed.fill(0);
  const address = deriveThyreosAddress(publicKey);
  clearUnlockThrottle(storage);
  return {
    publicKey,
    secretKey,
    address,
    publicKeyHex: bytesToHex(publicKey),
    addressHex: bytesToHex(address),
    legacyKdf: iterations < PBKDF2_ITERATIONS,
    upgradedKdf: false,
  };
}

export function formatRewardState(status) {
  const value = String(status || "").toLowerCase();
  if (value === "pending") return "pending";
  if (value === "reserved") return "reserved";
  if (value === "paid") return "paid";
  if (value === "approved" || value === "paying") return "pending";
  if (value === "held" || value === "review") return "held (review)";
  if (value === "cap_reached") return "cap_reached";
  if (value === "rejected") return "rejected";
  if (value === "expired") return "expired";
  return value || "pending";
}

export function formatRewardAmount(amount) {
  const text = String(amount ?? "").trim();
  if (!/^[0-9]+$/.test(text)) return "unknown amount";
  return `${text} test tokens`;
}

export { hexToBytes };
