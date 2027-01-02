import { THYREOS_NETWORK } from "./network.mjs";
/**
 * Shared Thyreos HTTP and relay client.
 * Signs locally. Never sends a secret key to the network.
 */

import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  SESSION_PATH,
  TESTNET_HTTP_BASE,
} from "./version.mjs";
import { describeNodeRejection } from "./relay.mjs";
import { checkAnchorOnChain, dropSentText, DROP_TEXT, TESTNET_UNREACHABLE_TEXT } from "./anchorGuard.mjs";
import { nonceForWire, parseU64Nonce } from "./txRecovery.mjs";
import {
  ChainMismatchError,
  WalletError,
  buildAnchorMessage,
  buildTransferMessage,
  bytesToHex,
  computeAnchorTxId,
  computeTransferTxId,
  deriveThyreosAddress,
  extractCommitmentFromTxPayload,
  hexToBytes,
  signAnchor,
  signHandshake,
  signTransfer,
} from "./wallet.mjs";

export { ChainMismatchError };

export class BadResponseError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "BadResponseError";
    this.code = "bad_response";
    this.details = details;
  }
}

export class SubmitRejectedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "SubmitRejectedError";
    this.code = "submit_rejected";
    this.details = details;
  }
}

export class NetworkError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "NetworkError";
    this.code = "network_failure";
    if (cause) this.cause = cause;
  }
}

export const DEFAULT_CHAIN_REQUEST_TIMEOUT_MS = 15000;

function normalizeTimeoutMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export class TxMismatchError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "TxMismatchError";
    this.code = "tx_mismatch";
    this.details = details;
  }
}

function normAddressForCheck(address) {
  if (typeof address === "string") return address.toLowerCase().replace(/^0x/, "");
  return bytesToHex(address);
}

function trimBase(url) {
  return String(url || "").replace(/\/+$/, "");
}

function normalizeAddress(address) {
  const hex = String(address || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (hex.length !== 64 || /[^0-9a-f]/.test(hex)) {
    throw new BadResponseError("Address must be 64 hex characters.");
  }
  return hex;
}

function normalizeTxHash(txHash) {
  const hex = String(txHash || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (hex.length !== 64 || /[^0-9a-f]/.test(hex)) {
    throw new BadResponseError("Transaction hash must be 64 hex characters.");
  }
  return hex;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BadResponseError("The server returned a response that was not JSON.", {
      status: response.status,
      body: text.slice(0, 200),
    });
  }
}

const FAUCET_FRIENDLY = {
  rate: "This address already received a drip. One drip is allowed every 24 hours.",
  address: "Enter a " + THYREOS_NETWORK.name + " address as 64 hexadecimal characters.",
};

function faucetFriendlyMessage(body) {
  if (body && typeof body.message === "string" && body.message.trim()) {
    return body.message.trim();
  }
  const code = String(body?.error || "").trim();
  if (FAUCET_FRIENDLY[code]) return FAUCET_FRIENDLY[code];
  return code || "Faucet drip was rejected.";
}

const FAUCET_RETRY_AFTER_MIN_SEC = 1;
const FAUCET_RETRY_AFTER_MAX_SEC = 86400;

function clampFaucetRetryAfterSec(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const whole = Math.ceil(seconds);
  if (whole < FAUCET_RETRY_AFTER_MIN_SEC) return null;
  return Math.min(whole, FAUCET_RETRY_AFTER_MAX_SEC);
}

function parseFaucetRetryAfterSec(headerValue, now = Date.now()) {
  if (headerValue == null) return null;
  const text = String(headerValue).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return clampFaucetRetryAfterSec(Number(text));
  if (/^-\d+$/.test(text)) return null;
  const when = Date.parse(text);
  if (!Number.isFinite(when)) return null;
  return clampFaucetRetryAfterSec((when - now) / 1000);
}

function faucetRetryAfterMessage(retryAfterSec) {
  return "The faucet asked this client to wait " + retryAfterSec + " seconds before retrying.";
}

function faucetRetryAfterHeader(response) {
  if (!response?.headers || typeof response.headers.get !== "function") return null;
  return response.headers.get("Retry-After");
}

function submitFriendlyMessage(body, status, kind) {
  const raw = String(body?.code || body?.error || "").trim();
  if (raw.startsWith("REJECT") || body?.code) {
    const described = describeNodeRejection(body.code || body.error);
    return { message: described.error, code: described.code };
  }
  const label = kind === "transfer" ? "Transfer" : "Anchor";
  return {
    message: body?.error || `${label} submit failed with HTTP ${status}.`,
    code: body?.code || "",
  };
}

function resolveSessionUrl(relayBase) {
  const relay = trimBase(relayBase);
  if (relay) {
    if (relay.startsWith("https://")) return `wss://${relay.slice("https://".length)}${SESSION_PATH}`;
    if (relay.startsWith("http://")) return `ws://${relay.slice("http://".length)}${SESSION_PATH}`;
    if (relay.startsWith("wss://") || relay.startsWith("ws://")) return `${relay}${SESSION_PATH}`;
  }
  const loc = globalThis.location;
  if (loc && loc.host) {
    const proto = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${loc.host}${SESSION_PATH}`;
  }
  throw new NetworkError("A relay base URL is required to open a Thyreos session.");
}

function createSocketInbox(ws) {
  const messages = [];
  let waiter = null;
  let closed = false;
  let failed = false;

  function wake(result) {
    if (!waiter) return;
    const current = waiter;
    waiter = null;
    current(result);
  }

  ws.addEventListener("message", (event) => {
    if (waiter) {
      wake({ ok: true, event });
      return;
    }
    messages.push(event);
  });
  ws.addEventListener("error", () => {
    failed = true;
    wake({ ok: false, error: new NetworkError("The " + THYREOS_NETWORK.name + " session failed.") });
  });
  ws.addEventListener("close", () => {
    closed = true;
    wake({ ok: false, error: new NetworkError("The " + THYREOS_NETWORK.name + " session closed.") });
  });

  async function waitOpen(timeoutMs) {
    if (ws.readyState === 1) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new NetworkError("Timed out waiting for the Thyreos session."));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new NetworkError("The " + THYREOS_NETWORK.name + " session failed."));
      });
    });
  }

  async function readJson(timeoutMs) {
    if (messages.length) {
      return parseMessage(messages.shift());
    }
    if (failed) throw new NetworkError("The " + THYREOS_NETWORK.name + " session failed.");
    if (closed) throw new NetworkError("The " + THYREOS_NETWORK.name + " session closed.");
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null;
        reject(new NetworkError("Timed out waiting for the Thyreos session."));
      }, timeoutMs);
      waiter = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
    });
    if (!result.ok) throw result.error;
    return parseMessage(result.event);
  }

  function parseMessage(event) {
    const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
    try {
      return JSON.parse(raw);
    } catch {
      throw new BadResponseError("The Thyreos session returned a response that was not JSON.");
    }
  }

  return { waitOpen, readJson };
}

export function createThyreosClient({
  apiBase = TESTNET_HTTP_BASE,
  relayBase = "",
  faucetUrl = FAUCET_DRIP_URL,
  fetchImpl = globalThis.fetch,
  webSocketImpl = globalThis.WebSocket,
  sessionTimeoutMs = 30000,
  requestTimeoutMs = DEFAULT_CHAIN_REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new NetworkError("A fetch implementation is required.");
  }

  const api = trimBase(apiBase);
  const relay = trimBase(relayBase);
  const defaultTimeoutMs = normalizeTimeoutMs(requestTimeoutMs, DEFAULT_CHAIN_REQUEST_TIMEOUT_MS);

  function isNodeReadUrl(url) {
    const text = String(url);
    if (api && text.startsWith(api + "/v1/")) return true;
    return /^\/api\/thyreos\/(height|balance\/|nonce\/|tx\/|finality\/|block\/)/.test(text);
  }

  function timeoutError(url, cause) {
    const err = new NetworkError(`Network request timed out for ${url}.`, cause);
    err.timedOut = true;
    if (isNodeReadUrl(url)) err.nodeConnectionFailed = true;
    return err;
  }

  async function timedRequest(url, init, consume) {
    const timeoutMs = normalizeTimeoutMs(init?.timeoutMs, defaultTimeoutMs);
    const controller = new AbortController();
    const callerSignal = init?.signal;
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    let timer = null;
    let expired = false;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        controller.abort();
        reject(timeoutError(url));
      }, timeoutMs);
    });
    const fetchInit = { ...(init || {}), signal: controller.signal };
    delete fetchInit.timeoutMs;
    try {
      let response;
      try {
        response = await Promise.race([
          Promise.resolve().then(() => fetchImpl(url, fetchInit)),
          timeoutPromise,
        ]);
      } catch (cause) {
        if (expired || cause?.timedOut) throw cause?.timedOut ? cause : timeoutError(url, cause);
        const err = new NetworkError(`Network request failed for ${url}.`, cause);
        if (isNodeReadUrl(url)) err.nodeConnectionFailed = true;
        throw err;
      }
      try {
        return await Promise.race([
          Promise.resolve().then(() => consume(response)),
          timeoutPromise,
        ]);
      } catch (cause) {
        if (expired || cause?.timedOut) throw cause?.timedOut ? cause : timeoutError(url, cause);
        throw cause;
      }
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  async function getJson(url) {
    return timedRequest(url, { method: "GET", headers: { accept: "application/json" } }, async (response) => {
      const body = await readJson(response);
      if (!response.ok) {
        if (isNodeReadUrl(url) && body?.code === "node_unreachable") {
          const err = new NetworkError(TESTNET_UNREACHABLE_TEXT);
          err.nodeConnectionFailed = true;
          err.connectionFailed = true;
          throw err;
        }
        throw new BadResponseError(body.error || `Request failed with HTTP ${response.status}.`, {
          status: response.status,
          body,
        });
      }
      return body;
    });
  }

  async function getHeight() {
    const body = await getJson(`${api}/v1/height`);
    const chainId = String(body.chainId || "").toLowerCase();
    const networkId = Number(body.networkId);
    if (chainId !== PINNED_CHAIN_ID || networkId !== PINNED_NETWORK_ID) {
      throw new ChainMismatchError(
        "The HTTP API reported a chain id or network id that does not match the pinned " + THYREOS_NETWORK.name + ".",
      );
    }
    if (!Number.isInteger(body.height) && typeof body.height !== "number") {
      throw new BadResponseError("Height response is missing a numeric height.", { body });
    }
    return {
      chainId,
      networkId,
      height: Number(body.height),
    };
  }

  async function getBalance(address) {
    const addr = normalizeAddress(address);
    const body = await getJson(`${api}/v1/balance/${addr}`);
    if (body.amount === undefined || body.amount === null) {
      throw new BadResponseError("Balance response is missing amount.", { body });
    }
    return {
      address: addr,
      amount: String(body.amount),
      height: body.height,
      label: body.label,
      raw: body,
    };
  }

  async function getNonce(address) {
    const addr = normalizeAddress(address);
    const body = await getJson(`${api}/v1/nonce/${addr}`);
    const confirmed = nonceForWire(body.confirmed);
    if (confirmed == null) {
      throw new BadResponseError("Nonce response is missing a confirmed nonce.", { body });
    }
    const pendingWire = body.pending === undefined || body.pending === null ? 0 : nonceForWire(body.pending);
    if (body.pending !== undefined && body.pending !== null && pendingWire == null) {
      throw new BadResponseError("Nonce response is missing a confirmed nonce.", { body });
    }
    const pending = pendingWire == null ? 0 : pendingWire;
    const confirmedBig = parseU64Nonce(confirmed);
    const pendingBig = parseU64Nonce(pending) ?? 0n;
    const next = nonceForWire(pendingBig > confirmedBig ? pendingBig : confirmedBig);
    return {
      address: addr,
      confirmed,
      pending,
      nonce: next,
      raw: body,
    };
  }

  async function requestFaucetDrip(address) {
    const addr = normalizeAddress(address);
    return timedRequest(faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ address: addr }),
    }, async (response) => {
      const body = await readJson(response);
      if (!response.ok || body.ok === false) {
        const retryAfterSec =
          response.status === 429 ? parseFaucetRetryAfterSec(faucetRetryAfterHeader(response)) : null;
        const err = new SubmitRejectedError(
          retryAfterSec == null ? faucetFriendlyMessage(body) : faucetRetryAfterMessage(retryAfterSec),
          {
            status: response.status,
            body,
            code: body.error || "",
            ...(retryAfterSec == null ? {} : { retryAfterSec }),
          },
        );
        if (retryAfterSec != null) err.retryAfterSec = retryAfterSec;
        throw err;
      }
      return body;
    });
  }

  async function fetchChallenge() {
    const body = await getJson(`${relay}/api/thyreos/challenge`);
    const chainId = String(body.chainId || "").toLowerCase();
    const challenge = String(body.challenge || "")
      .trim()
      .toLowerCase()
      .replace(/^0x/, "");
    if (chainId !== PINNED_CHAIN_ID) {
      throw new ChainMismatchError("Challenge response chain id does not match the pinned testnet.");
    }
    if (challenge.length !== 64 || /[^0-9a-f]/.test(challenge)) {
      throw new BadResponseError("Challenge response is missing a 32-byte nonce.", { body });
    }
    return { chainId, challenge };
  }

  async function submitOnSession({ wallet, payload, kind, beforeSubmit }) {
    if (typeof webSocketImpl !== "function") {
      throw new NetworkError(
        kind === "transfer"
          ? "A WebSocket implementation is required to submit a transfer."
          : "A WebSocket implementation is required to submit an anchor.",
      );
    }

    const sessionUrl = resolveSessionUrl(relay);
    let ws;
    let inbox;
    try {
      ws = new webSocketImpl(sessionUrl);
      inbox = createSocketInbox(ws);
    } catch (cause) {
      throw new NetworkError("The " + THYREOS_NETWORK.name + " session could not be opened.", cause);
    }

    let body;
    let wroteSubmit = false;
    try {
      await inbox.waitOpen(sessionTimeoutMs);
      const challengeMsg = await inbox.readJson(sessionTimeoutMs);
      const chainId = String(challengeMsg.chainId || "").toLowerCase();
      const challengeNonce = String(challengeMsg.challenge || "")
        .trim()
        .toLowerCase()
        .replace(/^0x/, "");
      if (challengeMsg.type && challengeMsg.type !== "challenge") {
        const err = new BadResponseError("Session did not start with a challenge.", { body: challengeMsg });
        // Only the relay's specific code means the node connection itself failed.
        if (challengeMsg.type === "result" && challengeMsg.ok === false) {
          err.relayCode = String(challengeMsg.code || "");
          err.relayError = String(challengeMsg.error || "");
          if (challengeMsg.code === "node_unreachable") {
            err.connectionFailed = true;
            err.nodeConnectionFailed = true;
          } else if (challengeMsg.code === "node_connection_dropped") {
            err.code = "node_connection_dropped";
            err.relayDropped = true;
          } else if (err.relayError) {
            // Session limits, bad requests and closed sessions keep their own message.
            err.message = err.relayError;
          }
        }
        throw err;
      }
      if (chainId !== PINNED_CHAIN_ID) {
        throw new ChainMismatchError("Challenge response chain id does not match the pinned testnet.");
      }
      if (challengeNonce.length !== 64 || /[^0-9a-f]/.test(challengeNonce)) {
        throw new BadResponseError("Challenge response is missing a 32-byte nonce.", {
          body: challengeMsg,
        });
      }

      const signedHandshake = signHandshake({
        wallet,
        chainIdHex: chainId,
        challengeNonce,
      });
      if (typeof beforeSubmit === "function") await beforeSubmit();
      wroteSubmit = true;
      ws.send(
        JSON.stringify({
          type: "submit",
          publicKey: wallet.publicKeyHex || bytesToHex(wallet.publicKey),
          handshakeSignature: signedHandshake.signatureHex,
          challengeNonce,
          ...payload,
        }),
      );
      body = await inbox.readJson(sessionTimeoutMs);
    } catch (err) {
      if (err && typeof err === "object") {
        if (!wroteSubmit) err.sendState = "not_sent";
        else if (err.code === "node_connection_dropped" && err.relayDropped) err.sendState = "not_sent";
        else err.sendState = "unknown";
        if (err.code === "network_failure" && !wroteSubmit && err.name === "NetworkError") {
          err.nodeConnectionFailed = true;
        }
      }
      throw err;
    } finally {
      try {
        ws.close();
      } catch {
        // Ignore close errors after the session result.
      }
    }

    if (!body || body.ok === false) {
      if (body?.code === "node_connection_dropped" || body?.code === "node_unreachable") {
        const notSent = body.code === "node_unreachable" || body.submitted === "not_sent";
        const err = new NetworkError(notSent ? DROP_TEXT.notSent : DROP_TEXT.unknown);
        err.code = body.code === "node_unreachable" ? "network_failure" : "node_connection_dropped";
        err.sendState = notSent ? "not_sent" : "unknown";
        if (body.code === "node_unreachable") {
          err.message = TESTNET_UNREACHABLE_TEXT;
          err.nodeConnectionFailed = true;
          err.connectionFailed = true;
        }
        throw err;
      }
      const friendly = submitFriendlyMessage(body || {}, 400, kind);
      const err = new SubmitRejectedError(friendly.message, {
        status: 400,
        body,
        code: friendly.code,
      });
      // A relay error after the submit may have happened after the node received it.
      const uncertain = ["session_error", ""].includes(String(body?.code || ""));
      const relayCode = String(body?.code || "");
      if (["bad_request", "bad_json", "unexpected_message", "message_too_large", "too_many_messages"].includes(relayCode)) {
        err.sendState = "not_sent";
      } else if (/^(REJECT|ERR)/.test(relayCode)) {
        err.sendState = "not_sent";
      } else if (uncertain) {
        err.sendState = "unknown";
      } else {
        err.sendState = "unknown";
      }
      throw err;
    }
    return body;
  }

  async function submitAnchorInner({ wallet, commitmentHex, nonce, beforeSubmit } = {}) {
    if (!wallet) {
      throw new WalletError("bad_wallet", "A throwaway wallet is required to submit an anchor.");
    }
    const height = await getHeight();
    const commit = String(commitmentHex || "")
      .trim()
      .toLowerCase()
      .replace(/^0x/, "");
    if (commit.length !== 64 || /[^0-9a-f]/.test(commit)) {
      throw new WalletError("bad_commitment", "Commitment must be 64 hex characters.");
    }

    let useNonce = nonce;
    if (useNonce === undefined || useNonce === null) {
      const nonceInfo = await getNonce(wallet.addressHex || bytesToHex(wallet.address));
      useNonce = nonceInfo.nonce;
    }
    useNonce = nonceForWire(useNonce);
    if (useNonce == null) {
      throw new WalletError("bad_nonce", "Nonce must be a canonical unsigned 64-bit integer.");
    }

    const signedAnchor = signAnchor({
      wallet,
      chainIdHex: height.chainId,
      commitment: commit,
      nonce: useNonce,
    });
    const sender = wallet.address ?? deriveThyreosAddress(wallet.publicKey);
    const anchorMessage = buildAnchorMessage({
      chainIdHex: height.chainId,
      senderAddress: sender,
      commitment: commit,
      nonce: useNonce,
    });
    const localTxId = bytesToHex(computeAnchorTxId(anchorMessage));

    let body;
    try {
      body = await submitOnSession({
        wallet,
        kind: "anchor",
        payload: {
          commitment: commit,
          nonce: useNonce,
          anchorSignature: signedAnchor.signatureHex,
        },
        beforeSubmit: typeof beforeSubmit === "function"
          ? () => beforeSubmit({ tx: localTxId, nonce: useNonce, commitment: commit })
          : undefined,
      });
    } catch (err) {
      if (err && typeof err === "object") {
        err.tx = localTxId;
        err.nonce = useNonce;
        err.commitment = commit;
      }
      const dropped =
        err?.code === "node_connection_dropped" ||
        (err?.name === "NetworkError" && err?.sendState && !(err.nodeConnectionFailed && err.sendState === "not_sent"));
      if (!dropped) throw err;
      const walletAddress = normAddressForCheck(sender);
      const found = await checkAnchorOnChain(
        { getTransaction },
        { wallet: walletAddress, tx: localTxId, commitment: commit },
      );
      if (found.state === "included") {
        return {
          ok: true,
          tx: localTxId,
          localTxId,
          nonce: useNonce,
          commitment: commit,
          height: height.height,
          recoveredAfterDrop: true,
          dropMessage: dropSentText(localTxId),
        };
      }
      err.dropState = err.sendState === "not_sent" ? "not_sent" : "unknown";
      err.friendly = err.dropState === "not_sent" ? DROP_TEXT.notSent : DROP_TEXT.unknown;
      err.message = err.friendly;
      throw err;
    }
    const returnedTx = String(body.tx || "")
      .trim()
      .toLowerCase()
      .replace(/^0x/, "");
    if (returnedTx !== localTxId) {
      throw new TxMismatchError("The node returned a transaction id that does not match the local anchor id.", {
        localTxId,
        returnedTx,
        body,
      });
    }
    return {
      ok: true,
      tx: returnedTx,
      localTxId,
      nonce: useNonce,
      commitment: commit,
      height: height.height,
    };
  }

  function normalizeAmount(amount) {
    const text = String(amount ?? "").trim();
    if (!/^[0-9]+$/.test(text)) {
      throw new WalletError("bad_amount", "Amount must be a positive integer.");
    }
    const value = BigInt(text);
    if (value <= 0n) {
      throw new WalletError("zero_amount", "Transfer amount must be greater than zero.");
    }
    if (value > 0xffffffffffffffffffffffffffffffffn) {
      throw new WalletError("bad_amount", "Amount must fit in an unsigned 128-bit integer.");
    }
    return value.toString(10);
  }

  async function submitZeroAmountAnchor(options = {}) {
    let prepared = false;
    try {
      return await submitAnchorInner({
        ...options,
        beforeSubmit: async (info) => {
          if (typeof options.beforeSubmit === "function") await options.beforeSubmit(info);
          prepared = true;
        },
      });
    } catch (err) {
      if (err && typeof err === "object" && !err.sendState && !prepared) err.sendState = "not_sent";
      throw err;
    }
  }

  async function submitTransfer({ wallet, toHex, amount, nonce } = {}) {
    if (!wallet) {
      throw new WalletError("bad_wallet", "A throwaway wallet is required to submit a transfer.");
    }
    const height = await getHeight();
    const to = String(toHex || "")
      .trim()
      .toLowerCase()
      .replace(/^0x/, "");
    if (to.length !== 64 || /[^0-9a-f]/.test(to)) {
      throw new WalletError("bad_address", "Recipient must be 64 hex characters.");
    }
    const amountText = normalizeAmount(amount);

    let useNonce = nonce;
    if (useNonce === undefined || useNonce === null) {
      const nonceInfo = await getNonce(wallet.addressHex || bytesToHex(wallet.address));
      useNonce = nonceInfo.nonce;
    }
    useNonce = nonceForWire(useNonce);
    if (useNonce == null) {
      throw new WalletError("bad_nonce", "Nonce must be a canonical unsigned 64-bit integer.");
    }

    const signedTransfer = signTransfer({
      wallet,
      chainIdHex: height.chainId,
      toAddress: to,
      amount: amountText,
      nonce: useNonce,
    });
    const sender = wallet.address ?? deriveThyreosAddress(wallet.publicKey);
    const transferMessage = buildTransferMessage({
      chainIdHex: height.chainId,
      fromAddress: sender,
      toAddress: to,
      amount: amountText,
      nonce: useNonce,
    });
    const localTxId = bytesToHex(computeTransferTxId(transferMessage));

    const body = await submitOnSession({
      wallet,
      kind: "transfer",
      payload: {
        to,
        amount: amountText,
        nonce: useNonce,
        transferSignature: signedTransfer.signatureHex,
      },
    });
    const returnedTx = String(body.tx || "")
      .trim()
      .toLowerCase()
      .replace(/^0x/, "");
    if (returnedTx !== localTxId) {
      throw new TxMismatchError("The node returned a transaction id that does not match the local transfer id.", {
        localTxId,
        returnedTx,
        body,
      });
    }
    return {
      ok: true,
      tx: returnedTx,
      localTxId,
      nonce: useNonce,
      to,
      amount: amountText,
      height: height.height,
    };
  }

  async function getBlock(height) {
    const text = String(height ?? "").trim();
    if (!/^[0-9]+$/.test(text)) {
      throw new BadResponseError("Block height must be a non-negative integer.");
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BadResponseError("Block height must be a non-negative integer.");
    }
    return getJson(`${relay}/api/thyreos/block/${value}`);
  }

  async function getTransaction(txHash) {
    const hash = normalizeTxHash(txHash);
    const body = await getJson(`${api}/v1/tx/${hash}`);
    let commitment = null;
    if (typeof body.payload === "string" && body.payload.length === 240) {
      commitment = bytesToHex(extractCommitmentFromTxPayload(body.payload));
    }
    return { ...body, tx: body.tx || hash, commitment };
  }

  async function getFinality(txHash) {
    const hash = normalizeTxHash(txHash);
    return getJson(`${api}/v1/finality/${hash}`);
  }

  async function waitForInclusion(txHash, opts = {}) {
    const timeoutMs = Number(opts.timeoutMs ?? 60000);
    const intervalMs = Number(opts.intervalMs ?? 1000);
    const started = Date.now();
    let last = null;
    while (Date.now() - started <= timeoutMs) {
      last = await getTransaction(txHash);
      if (last.included === true) {
        const finality = await getFinality(txHash);
        return { transaction: last, finality };
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new BadResponseError("Timed out waiting for the transaction to be included.", {
      tx: txHash,
      last,
    });
  }

  return {
    getHeight,
    getBalance,
    getNonce,
    requestFaucetDrip,
    submitZeroAmountAnchor,
    submitTransfer,
    getBlock,
    getTransaction,
    getFinality,
    waitForInclusion,
    fetchChallenge,
  };
}

export { extractCommitmentFromTxPayload, hexToBytes };
