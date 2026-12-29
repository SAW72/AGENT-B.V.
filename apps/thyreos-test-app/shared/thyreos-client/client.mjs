/**
 * Shared Thyreos HTTP and relay client.
 * Signs locally. Never sends a secret key to the network.
 */

import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  TESTNET_HTTP_BASE,
} from "./version.mjs";
import {
  ChainMismatchError,
  WalletError,
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  deriveThyreosAddress,
  extractCommitmentFromTxPayload,
  hexToBytes,
  signAnchor,
  signHandshake,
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

export class TxMismatchError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "TxMismatchError";
    this.code = "tx_mismatch";
    this.details = details;
  }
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

export function createThyreosClient({
  apiBase = TESTNET_HTTP_BASE,
  relayBase = "",
  faucetUrl = FAUCET_DRIP_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new NetworkError("A fetch implementation is required.");
  }

  const api = trimBase(apiBase);
  const relay = trimBase(relayBase);

  async function request(url, init) {
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (cause) {
      throw new NetworkError(`Network request failed for ${url}.`, cause);
    }
    return response;
  }

  async function getJson(url) {
    const response = await request(url, { method: "GET", headers: { accept: "application/json" } });
    const body = await readJson(response);
    if (!response.ok) {
      throw new BadResponseError(body.error || `Request failed with HTTP ${response.status}.`, {
        status: response.status,
        body,
      });
    }
    return body;
  }

  async function getHeight() {
    const body = await getJson(`${api}/v1/height`);
    const chainId = String(body.chainId || "").toLowerCase();
    const networkId = Number(body.networkId);
    if (chainId !== PINNED_CHAIN_ID || networkId !== PINNED_NETWORK_ID) {
      throw new ChainMismatchError(
        "The HTTP API reported a chain id or network id that does not match the pinned Thyreos testnet.",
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
    const confirmed = Number(body.confirmed);
    const pending = Number(body.pending);
    if (!Number.isInteger(confirmed) || confirmed < 0) {
      throw new BadResponseError("Nonce response is missing a confirmed nonce.", { body });
    }
    const next = Number.isInteger(pending) && pending > confirmed ? pending : confirmed;
    return {
      address: addr,
      confirmed,
      pending: Number.isInteger(pending) ? pending : 0,
      nonce: next,
      raw: body,
    };
  }

  async function requestFaucetDrip(address) {
    const addr = normalizeAddress(address);
    const response = await request(faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ address: addr }),
    });
    const body = await readJson(response);
    if (!response.ok || body.ok === false) {
      throw new SubmitRejectedError(body.error || body.message || "Faucet drip was rejected.", {
        status: response.status,
        body,
      });
    }
    return body;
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

  async function submitZeroAmountAnchor({ wallet, commitmentHex, nonce } = {}) {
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

    const challenge = await fetchChallenge();
    const signedHandshake = signHandshake({
      wallet,
      chainIdHex: challenge.chainId,
      challengeNonce: challenge.challenge,
    });

    const payload = {
      publicKey: wallet.publicKeyHex || bytesToHex(wallet.publicKey),
      handshakeSignature: signedHandshake.signatureHex,
      challengeNonce: challenge.challenge,
      commitment: commit,
      nonce: Number(useNonce),
      anchorSignature: signedAnchor.signatureHex,
    };

    const response = await request(`${relay}/api/thyreos/anchor`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await readJson(response);
    if (!response.ok || body.ok === false) {
      throw new SubmitRejectedError(body.error || `Anchor submit failed with HTTP ${response.status}.`, {
        status: response.status,
        body,
      });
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
      nonce: Number(useNonce),
      commitment: commit,
      height: height.height,
    };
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
    getTransaction,
    getFinality,
    waitForInclusion,
    fetchChallenge,
  };
}

export { extractCommitmentFromTxPayload, hexToBytes };
