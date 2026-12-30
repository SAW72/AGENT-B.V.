/**
 * Read-only Thyreos testnet HTTP client with fixed allowlist and bounded timeouts.
 * Fails closed on chain mismatch, timeout, or malformed response.
 */

import {
  PINNED_CHAIN_ID,
  PINNED_HTTP_BASE,
  PINNED_NETWORK_ID,
} from "./constants.mjs";
import { extractCommitmentFromTxPayload, normalizeHex } from "./crypto.mjs";

export class ChainClientError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ChainClientError";
    this.code = code;
    this.details = details;
  }
}

export function createThyreosChainClient({
  baseUrl = PINNED_HTTP_BASE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  allowCustomBaseForTests = false,
} = {}) {
  const normalizedBase = String(baseUrl || "").replace(/\/+$/, "");
  if (!allowCustomBaseForTests && normalizedBase !== PINNED_HTTP_BASE) {
    throw new ChainClientError(
      "wrong_network",
      `Only the pinned Thyreos testnet base URL (${PINNED_HTTP_BASE}) is allowed.`,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw new ChainClientError("chain_unavailable", "A fetch implementation is required.");
  }

  async function getJson(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(normalizedBase + path, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new ChainClientError("chain_unavailable", "Thyreos testnet read returned a redirect.", {
          status: response.status,
        });
      }
      const text = await readBodyLimited(response, 64 * 1024);
      let body;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw new ChainClientError("chain_unavailable", "Thyreos testnet returned non-JSON.", {
          status: response.status,
        });
      }
      if (!response.ok) {
        throw new ChainClientError("chain_unavailable", "Thyreos testnet HTTP " + response.status + ".", {
          status: response.status,
        });
      }
      return body;
    } catch (err) {
      if (err instanceof ChainClientError) throw err;
      throw new ChainClientError("chain_unavailable", "Thyreos testnet read failed or timed out.", {
        cause: err?.name || "fetch_error",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async function readBodyLimited(response, maxBytes) {
    if (!response.body || typeof response.body.getReader !== "function") {
      const text = await response.text();
      if (new TextEncoder().encode(text).length > maxBytes) {
        throw new ChainClientError("chain_unavailable", "Thyreos testnet response body is too large.");
      }
      return text;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new ChainClientError("chain_unavailable", "Thyreos testnet response body is too large.");
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }

  async function getHeight() {
    const body = await getJson("/v1/height");
    const chainId = normalizeHex(body.chainId, 32);
    const networkId = Number(body.networkId);
    if (chainId !== PINNED_CHAIN_ID || networkId !== PINNED_NETWORK_ID) {
      throw new ChainClientError("chain_unavailable", "Upstream reported unexpected chainId or networkId.");
    }
    const height = Number(body.height);
    if (!Number.isInteger(height) || height < 0) {
      throw new ChainClientError("chain_unavailable", "Upstream height response missing numeric height.");
    }
    return { chainId, networkId, height };
  }

  async function getBalance(address) {
    const addr = normalizeHex(address, 32);
    if (!addr) throw new ChainClientError("invalid_request", "Invalid Thyreos address.");
    await getHeight();
    const body = await getJson(`/v1/balance/${addr}`);
    if (body.amount === undefined || body.amount === null || !/^[0-9]+$/.test(String(body.amount))) {
      throw new ChainClientError("chain_unavailable", "Upstream balance response missing integer amount.");
    }
    return { address: addr, amount: BigInt(body.amount), height: Number(body.height ?? 0) };
  }

  async function getNonce(address) {
    const addr = normalizeHex(address, 32);
    if (!addr) throw new ChainClientError("invalid_request", "Invalid Thyreos address.");
    await getHeight();
    const body = await getJson(`/v1/nonce/${addr}`);
    const parseNonce = (value, field) => {
      const number = typeof value === "number"
        ? value
        : typeof value === "string" && /^[0-9]+$/.test(value)
          ? Number(value)
          : NaN;
      if (!Number.isSafeInteger(number) || number < 0) {
        throw new ChainClientError(
          "chain_unavailable",
          "Upstream nonce response has missing or invalid " + field + " nonce.",
        );
      }
      return number;
    };
    const confirmed = parseNonce(body.confirmed, "confirmed");
    const pending = parseNonce(body.pending, "pending");
    return {
      address: addr,
      confirmed,
      pending,
      next: pending > confirmed ? pending : confirmed,
    };
  }

  async function getTransaction(txHash) {
    const tx = normalizeHex(txHash, 32);
    if (!tx) throw new ChainClientError("invalid_request", "Invalid transaction hash.");
    await getHeight();
    const body = await getJson(`/v1/tx/${tx}`);
    let commitment = null;
    if (typeof body.payload === "string" && body.payload.length === 240) {
      commitment = extractCommitmentFromTxPayload(body.payload);
    }
    return {
      tx,
      reportedTx: typeof body.tx === "string" ? body.tx : null,
      included: body.included === true,
      includedExplicit: typeof body.included === "boolean",
      sender: body.sender ? normalizeHex(body.sender, 32) : null,
      to: body.to ? normalizeHex(body.to, 32) : null,
      amount: body.amount !== undefined && body.amount !== null ? String(body.amount) : null,
      nonce: body.nonce !== undefined ? Number(body.nonce) : null,
      blockHeight: body.blockHeight !== undefined && body.blockHeight !== null ? Number(body.blockHeight) : null,
      height: body.height !== undefined && body.height !== null ? Number(body.height) : null,
      confirmations: body.confirmations !== undefined ? Number(body.confirmations) : 0,
      finality: String(body.finality || body.label || ""),
      commitment,
      payload: typeof body.payload === "string" ? body.payload : null,
      failed: body.status === "failed" || body.reverted === true,
    };
  }

  async function getFinality(txHash) {
    const tx = normalizeHex(txHash, 32);
    if (!tx) throw new ChainClientError("invalid_request", "Invalid transaction hash.");
    await getHeight();
    const body = await getJson(`/v1/finality/${tx}`);
    return {
      tx,
      reportedTx: typeof body.tx === "string" ? body.tx : null,
      included: body.included === true,
      includedExplicit: typeof body.included === "boolean",
      confirmations: Number(body.confirmations ?? 0),
      height: body.height !== undefined && body.height !== null ? Number(body.height) : null,
      blockHeight: body.blockHeight !== undefined && body.blockHeight !== null ? Number(body.blockHeight) : null,
      label: String(body.label || body.finality || ""),
      failed: body.status === "failed" || body.reverted === true,
    };
  }

  return Object.freeze({
    getHeight,
    getBalance,
    getNonce,
    getTransaction,
    getFinality,
  });
}
