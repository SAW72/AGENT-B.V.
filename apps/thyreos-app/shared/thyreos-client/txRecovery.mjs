/**
 * Shared classification of an earlier transaction.
 * Read envelopes: { ok: true, body } or { ok: false, status }.
 * Raw response bodies are also accepted. A transaction 404 means not included.
 */
export const TX_RECOVERY_WAIT_MS = 90000;

const TX_HEX = /^[0-9a-f]{64}$/;
const norm = (value) => String(value ?? "").trim().toLowerCase().replace(/^0x/, "");
export const isStrictNonce = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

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
  return body.confirmed;
}

export function hasWaitedEnough(sentAt, now = Date.now()) {
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return true;
  return now - sentAt >= TX_RECOVERY_WAIT_MS;
}

/**
 * @returns {"confirmed"|"never_lands"|"unknown"|"read_failed"}
 */
export function classifyTx({ txRead, nonceRead, savedNonce, waitedEnough } = {}) {
  const confirmed = confirmedNonce(nonceRead);
  if (confirmed === null) return "read_failed";
  const r = unwrap(txRead);
  let included = false;
  if (!r.ok) {
    if (r.status !== 404) return "read_failed";
  } else {
    if (!isObject(r.body) || typeof r.body.included !== "boolean") return "read_failed";
    if (r.body.error) return "read_failed";
    included = r.body.included;
  }
  if (included) return "confirmed";
  if (!isStrictNonce(savedNonce)) return "unknown";
  if (confirmed > savedNonce) return "never_lands";
  // The four result values keep an unfinished wait as unknown. Callers use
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
 * second transaction read.
 */
export async function checkTxRecovery(client, {
  wallet, tx, commitment = "", savedNonce = null, sentAt = undefined, waitedEnough = undefined, now = Date.now(),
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
  if (confirmed !== null && isStrictNonce(savedNonce) && confirmed > savedNonce) {
    const first = classifyTx({ txRead, nonceRead, savedNonce, waitedEnough: waited });
    if (first !== "read_failed") {
      txRead = checkIdentity(await readTx(client, hash), { wallet, tx: hash, commitment });
    }
  }
  const state = classifyTx({ txRead, nonceRead, savedNonce, waitedEnough: waited });
  return {
    state,
    tx: hash,
    savedNonce: isStrictNonce(savedNonce) ? savedNonce : null,
    waitedEnough: waited,
    transaction: txRead.ok && isObject(txRead.body) ? txRead.body : null,
  };
}
