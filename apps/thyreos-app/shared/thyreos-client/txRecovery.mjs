/**
 * Shared classification of an earlier transaction.
 * Read envelopes: { ok: true, body } or { ok: false, status }.
 * Raw response bodies are also accepted.
 * The live node answers an unknown hash with HTTP 200 and included false.
 * That reply means not found now. HTTP 404 is only a defensive branch.
 */
export const TX_RECOVERY_WAIT_MS = 60000;
export const CONFIRMATION_DEPTH = 2;

const TX_HEX = /^[0-9a-f]{64}$/;
const norm = (value) => String(value ?? "").trim().toLowerCase().replace(/^0x/, "");
export const U64_MAX = 18446744073709551615n;
const CANONICAL_U64 = /^(0|[1-9][0-9]*)$/;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isConfirmationCount = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function parseU64Nonce(value) {
  if (typeof value === "bigint") {
    if (value < 0n || value > U64_MAX) return null;
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === "string" && CANONICAL_U64.test(value)) {
    const parsed = BigInt(value);
    if (parsed > U64_MAX) return null;
    return parsed;
  }
  return null;
}

export function isStrictNonce(value) {
  return parseU64Nonce(value) != null;
}

function nonceGreaterThan(left, right) {
  const a = parseU64Nonce(left);
  const b = parseU64Nonce(right);
  return a != null && b != null && a > b;
}

export function nonceForWire(value) {
  const parsed = parseU64Nonce(value);
  if (parsed == null) return null;
  return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : parsed.toString();
}

function unwrap(read) {
  if (isObject(read) && typeof read.ok === "boolean" && ("body" in read || read.ok === false)) return read;
  return { ok: true, body: read };
}

function errorStatus(err) {
  const status = err?.details?.status ?? err?.status;
  return typeof status === "number" ? status : null;
}

function nonceBody(read) {
  const r = unwrap(read);
  if (!r.ok || !isObject(r.body)) return null;
  const body = isObject(r.body.raw) ? r.body.raw : (r.body.raw !== undefined ? null : r.body);
  return body;
}

function confirmedNonce(read) {
  const body = nonceBody(read);
  if (!body || !isStrictNonce(body.confirmed)) return null;
  if ("pending" in body && !isStrictNonce(body.pending)) return null;
  return nonceForWire(body.confirmed);
}

function txIncluded(txRead) {
  const r = unwrap(txRead);
  if (!r.ok) {
    if (r.status !== 404) return { failed: true, included: false };
    return { failed: false, included: false };
  }
  if (!isObject(r.body) || typeof r.body.included !== "boolean") return { failed: true, included: false };
  if (r.body.error) return { failed: true, included: false };
  return { failed: false, included: r.body.included, body: r.body };
}

function payloadNonce(payload) {
  if (typeof payload !== "string" || payload.length !== 240) return null;
  const hex = payload.slice(224, 240);
  if (!/^[0-9a-f]{16}$/.test(hex)) return null;
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) + BigInt(parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  }
  if (value > U64_MAX) return null;
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return value.toString();
  return Number(value);
}

function consumerMatchesSavedNonce(body, wallet, savedNonce) {
  const payload = typeof body?.payload === "string" ? norm(body.payload) : "";
  if (payload.length !== 240) return false;
  const sender = payload.slice(64, 128);
  if (wallet && sender !== norm(wallet)) return false;
  const found = parseU64Nonce(payloadNonce(payload));
  const saved = parseU64Nonce(savedNonce);
  return found != null && saved != null && found === saved;
}

function consumerConfirmations(consumerRead, { wallet, savedNonce } = {}) {
  if (consumerRead == null) return null;
  const seen = txIncluded(consumerRead);
  if (seen.failed) return "read_failed";
  if (!seen.included) return null;
  // A same-wallet included hash is not enough. The payload nonce must be the
  // saved nonce, or recovery stays settling and offers no resend.
  if (!consumerMatchesSavedNonce(seen.body, wallet, savedNonce)) return null;
  const confirmations = seen.body?.confirmations;
  if (!isConfirmationCount(confirmations)) return "read_failed";
  return confirmations;
}

export function hasWaitedEnough(sentAt, now = Date.now()) {
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return true;
  return now - sentAt >= TX_RECOVERY_WAIT_MS;
}

/**
 * @returns {"confirmed"|"never_lands"|"settling"|"unknown"|"read_failed"}
 */
export function classifyTx({ txRead, nonceRead, savedNonce, waitedEnough, consumerRead, wallet } = {}) {
  const confirmed = confirmedNonce(nonceRead);
  if (confirmed === null) return "read_failed";
  const seen = txIncluded(txRead);
  if (seen.failed) return "read_failed";
  if (seen.included) return "confirmed";
  // included false, or a defensive 404, means not found now.
  if (!isStrictNonce(savedNonce)) return "unknown";
  if (nonceGreaterThan(confirmed, savedNonce)) {
    // A passed tip nonce is not enough. never_lands needs the consuming
    // transaction at CONFIRMATION_DEPTH. Until then the nonce is spent on
    // this tip and still settling.
    const depth = consumerConfirmations(consumerRead, { wallet, savedNonce });
    if (depth === "read_failed") return "read_failed";
    if (depth !== null && depth >= CONFIRMATION_DEPTH) return "never_lands";
    return "settling";
  }
  // The result values keep an unfinished wait as unknown. Callers use
  // waitedEnough to decide whether to offer the warned replacement.
  return "unknown";
}

async function readTx(client, tx) {
  try {
    return { ok: true, body: await client.getTransaction(tx) };
  } catch (err) {
    return { ok: false, status: errorStatus(err) };
  }
}

function checkIdentity(read, { wallet, tx, commitment }) {
  if (!read.ok) return read;
  const body = read.body;
  if (!isObject(body)) return { ok: false, status: null };
  if (body.tx !== undefined && norm(body.tx) !== norm(tx)) return { ok: false, status: null };
  const payload = typeof body.payload === "string" ? norm(body.payload) : "";
  if (body.included === true) {
    const sender = payload.length === 240 ? payload.slice(64, 128) : norm(body.sender);
    const foundCommitment = payload.length === 240 ? payload.slice(128, 192) : norm(body.commitment);
    if (wallet && sender !== norm(wallet)) return { ok: false, status: null };
    if (commitment && foundCommitment !== norm(commitment)) return { ok: false, status: null };
  } else if (payload.length === 240 || body.sender || body.commitment) {
    const sender = payload.length === 240 ? payload.slice(64, 128) : norm(body.sender);
    const foundCommitment = payload.length === 240 ? payload.slice(128, 192) : norm(body.commitment);
    if ((wallet && sender && sender !== norm(wallet)) ||
        (commitment && foundCommitment && foundCommitment !== norm(commitment))) {
      return { ok: false, status: null };
    }
  }
  return read;
}

export async function checkNonceForRecovery(client, wallet) {
  try {
    const body = await client.getNonce(wallet);
    return confirmedNonce({ ok: true, body }) === null ? "read_failed" : "unknown";
  } catch {
    return "read_failed";
  }
}

/**
 * Reads the chain and classifies one earlier transaction.
 * When the confirmed nonce has passed the saved nonce, the final result uses a
 * second transaction read. never_lands also reads the consuming transaction.
 */
export async function checkTxRecovery(client, {
  wallet, tx, commitment = "", savedNonce = null, sentAt = undefined, waitedEnough = undefined,
  now = Date.now(), consumerTx = "",
} = {}) {
  const hash = norm(tx);
  const waited = typeof waitedEnough === "boolean" ? waitedEnough : hasWaitedEnough(sentAt, now);
  if (!TX_HEX.test(hash)) {
    const nonceState = await checkNonceForRecovery(client, wallet);
    return { state: nonceState, tx: hash || null, waitedEnough: waited, transaction: null };
  }
  let txRead = checkIdentity(await readTx(client, hash), { wallet, tx: hash, commitment });
  let nonceRead;
  try {
    nonceRead = { ok: true, body: await client.getNonce(wallet) };
  } catch (err) {
    nonceRead = { ok: false, status: errorStatus(err) };
  }
  const confirmed = confirmedNonce(nonceRead);
  if (confirmed !== null && isStrictNonce(savedNonce) && nonceGreaterThan(confirmed, savedNonce)) {
    const first = classifyTx({ txRead, nonceRead, savedNonce, waitedEnough: waited });
    if (first !== "read_failed") {
      txRead = checkIdentity(await readTx(client, hash), { wallet, tx: hash, commitment });
    }
  }
  let consumerRead;
  const consumerHash = norm(consumerTx);
  if (
    confirmed !== null && isStrictNonce(savedNonce) && nonceGreaterThan(confirmed, savedNonce) &&
    TX_HEX.test(consumerHash) && consumerHash !== hash
  ) {
    consumerRead = checkIdentity(await readTx(client, consumerHash), { wallet, tx: consumerHash });
  }
  const state = classifyTx({ txRead, nonceRead, savedNonce, waitedEnough: waited, consumerRead, wallet });
  return {
    state,
    tx: hash,
    savedNonce: isStrictNonce(savedNonce) ? nonceForWire(savedNonce) : null,
    waitedEnough: waited,
    transaction: txRead.ok && isObject(txRead.body) ? txRead.body : null,
    consumerTx: TX_HEX.test(consumerHash) ? consumerHash : null,
  };
}
