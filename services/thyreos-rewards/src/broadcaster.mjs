/**
 * Testnet-only Thyreos HTTPS payout broadcaster.
 * POST https://testnet.thyreos.dev/v1/submit
 * Body: { to, amount, nonce, signature, verifyingKey }
 * amount is a decimal string; nonce is a number.
 * Only HTTP 2xx with admitted === true and a matching tx id counts as admitted.
 * Redirects are not followed. Live payout stays off unless liveEnabled is true.
 */

import {
  PINNED_CHAIN_ID,
  PINNED_HTTP_BASE,
  PINNED_NETWORK_ID,
} from "./constants.mjs";
import { normalizeHex } from "./crypto.mjs";

export const PINNED_SUBMIT_URL = PINNED_HTTP_BASE + "/v1/submit";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_BACKOFF_MS = 60_000;

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, retryable: extra.retryable !== false, ...extra });
}

function retryAfterMs(response, body) {
  const header = response.headers?.get?.("retry-after");
  const fromHeader = header && /^[0-9]+$/.test(header.trim()) ? Number(header.trim()) * 1000 : null;
  const fromBody = Number(body?.retryAfter);
  const seconds = Number.isFinite(fromBody) && fromBody > 0 ? fromBody * 1000 : null;
  const chosen = fromHeader || seconds || DEFAULT_BACKOFF_MS;
  return Math.min(Math.max(chosen, 1_000), 15 * 60_000);
}

export function createHttpsSubmitBroadcaster({
  fetchImpl = globalThis.fetch,
  liveEnabled = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  submitUrl = PINNED_SUBMIT_URL,
} = {}) {
  if (submitUrl !== PINNED_SUBMIT_URL) {
    throw fail("wrong_network", "Payout submit URL must be the pinned Thyreos testnet gateway.", { retryable: false });
  }
  return Object.freeze({
    liveEnabled: Boolean(liveEnabled),
    submitUrl: PINNED_SUBMIT_URL,
    async submitTransfer(signed) {
      if (!liveEnabled) {
        throw fail("live_payout_disabled", "Live payout broadcast is disabled (LIVE_PAYOUT_ENABLED is false).", {
          retryable: false,
        });
      }
      if (typeof fetchImpl !== "function") {
        throw fail("chain_unavailable", "A fetch implementation is required for payout submit.");
      }
      if (
        Number(signed?.networkId) !== PINNED_NETWORK_ID ||
        normalizeHex(signed?.chainId, 32) !== PINNED_CHAIN_ID
      ) {
        throw fail("wrong_network", "Refusing to broadcast transfer outside pinned Thyreos testnet.", {
          retryable: false,
        });
      }

      const to = normalizeHex(signed.to, 32);
      const signature = normalizeHex(signed.signatureHex, 4627);
      const verifyingKey = normalizeHex(signed.verifyingKeyHex, 2592);
      const amount = String(signed.amount ?? "");
      const nonce = Number(signed.nonce);
      const expectedTx = normalizeHex(signed.tx, 32);
      if (!to || !signature || !verifyingKey || !/^[1-9][0-9]*$/.test(amount) || !Number.isSafeInteger(nonce) || nonce < 0 || !expectedTx) {
        throw fail("invalid_state", "Stored payout fields are not a valid gateway transfer.", { retryable: false });
      }

      const height = await readJson(fetchImpl, PINNED_HTTP_BASE + "/v1/height", { method: "GET" }, timeoutMs);
      if (
        height.status < 200 ||
        height.status >= 300 ||
        Number(height.body?.networkId) !== PINNED_NETWORK_ID ||
        normalizeHex(height.body?.chainId, 32) !== PINNED_CHAIN_ID
      ) {
        throw fail("wrong_network", "Pinned Thyreos testnet height check failed before payout submit.", {
          retryable: true,
        });
      }

      const payload = {
        to,
        amount,
        nonce,
        signature,
        verifyingKey,
      };
      const submitted = await readJson(
        fetchImpl,
        PINNED_SUBMIT_URL,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(payload),
          redirect: "manual",
        },
        timeoutMs,
      );

      if (submitted.status >= 300 && submitted.status < 400) {
        throw fail("redirect_refused", "Payout gateway returned a redirect; submission is refused.", { retryable: true });
      }
      if (submitted.status === 429) {
        throw fail("rate_limited", "Payout gateway rate limited the submission; retry later.", {
          retryable: true,
          retryLater: true,
          retryAfterMs: retryAfterMs(submitted.response, submitted.body),
        });
      }
      const reason = submitted.body?.reason;
      if (submitted.body?.admitted === false && reason === "cap") {
        throw fail("submit_capped", "Payout gateway refused the submission with reason cap; retry later.", {
          retryable: true,
          retryLater: true,
          retryAfterMs: retryAfterMs(submitted.response, submitted.body),
        });
      }
      if (submitted.status < 200 || submitted.status >= 300) {
        throw fail("submit_uncertain", "Payout gateway returned a non-success status; payout stays held.", {
          retryable: true,
        });
      }
      const returnedTx = normalizeHex(submitted.body?.tx, 32);
      if (submitted.body?.admitted !== true || !returnedTx) {
        throw fail("submit_uncertain", "Payout gateway did not admit the transfer; payout stays held.", {
          retryable: true,
        });
      }
      if (returnedTx !== expectedTx) {
        throw fail("tx_mismatch", "Gateway returned a transaction id that does not match the locally computed transfer tx id.", {
          retryable: false,
        });
      }
      return { ok: true, tx: returnedTx };
    },
  });
}

async function readJson(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: "manual", signal: controller.signal });
    const text = await readBodyLimited(response, 64 * 1024);
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = {};
    }
    return { status: response.status, body, response };
  } catch (err) {
    if (err?.code === "submit_uncertain" || err?.code === "submit_timeout") throw err;
    throw fail(err?.name === "AbortError" ? "submit_timeout" : "submit_uncertain", "Payout gateway request failed or timed out.", {
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readBodyLimited(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) {
      throw fail("submit_uncertain", "Payout gateway response body is too large.", { retryable: true });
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
      throw fail("submit_uncertain", "Payout gateway response body is too large.", { retryable: true });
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
