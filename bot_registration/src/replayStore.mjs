/**
 * Single-use Agent BV proof replay store.
 * Keys are (botAddressHex, proofNonce). TTL is at least 2 * proofSkewSeconds.
 * A reused key fails closed with proof_replayed.
 */

export const DEFAULT_PROOF_SKEW_SECONDS = 300;
export const REPLAY_TTL_MULTIPLIER = 2;

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

export function replayTtlSeconds(proofSkewSeconds = DEFAULT_PROOF_SKEW_SECONDS) {
  const skew = Number(proofSkewSeconds);
  const base = Number.isFinite(skew) && skew > 0 ? skew : DEFAULT_PROOF_SKEW_SECONDS;
  return Math.max(REPLAY_TTL_MULTIPLIER * base, REPLAY_TTL_MULTIPLIER * DEFAULT_PROOF_SKEW_SECONDS);
}

export function replayStoreKey(botAddressHex, proofNonce) {
  const address = normalizeHex(botAddressHex);
  const nonce = normalizeHex(proofNonce);
  if (address.length !== 64 || /[^0-9a-f]/.test(address)) {
    throw Object.assign(new Error("Bot address must be 64 hex characters."), { code: "bad_bot_address" });
  }
  if (nonce.length < 16 || nonce.length > 128 || nonce.length % 2 !== 0 || /[^0-9a-f]/.test(nonce)) {
    throw Object.assign(new Error("Proof nonce must be 8 to 64 bytes."), { code: "bad_bot_proof" });
  }
  return `${address}:${nonce}`;
}

function replayed() {
  return { ok: false, code: "proof_replayed", reason: "This bot proof nonce was already used." };
}

export function createMemoryReplayStore({ nowMs = () => Date.now() } = {}) {
  const used = new Map();

  function sweep(now) {
    for (const [key, expiresAt] of used.entries()) {
      if (expiresAt <= now) used.delete(key);
    }
  }

  return {
    async consume({ botAddressHex, proofNonce, ttlSeconds, proofSkewSeconds } = {}) {
      const key = replayStoreKey(botAddressHex, proofNonce);
      const now = nowMs();
      sweep(now);
      const existing = used.get(key);
      if (existing && existing > now) return replayed();
      const ttl = Math.max(Number(ttlSeconds) || 0, replayTtlSeconds(proofSkewSeconds));
      used.set(key, now + ttl * 1000);
      return { ok: true };
    },
  };
}

export function createKvReplayStore(kvNamespace, { proofSkewSeconds = DEFAULT_PROOF_SKEW_SECONDS } = {}) {
  if (!kvNamespace || typeof kvNamespace.get !== "function" || typeof kvNamespace.put !== "function") {
    throw Object.assign(new Error("A Cloudflare KV namespace with get and put is required."), {
      code: "bad_kv",
    });
  }
  return {
    async consume({ botAddressHex, proofNonce, ttlSeconds } = {}) {
      const key = `replay:${replayStoreKey(botAddressHex, proofNonce)}`;
      const existing = await kvNamespace.get(key);
      if (existing) return replayed();
      const ttl = Math.max(Number(ttlSeconds) || 0, replayTtlSeconds(proofSkewSeconds));
      await kvNamespace.put(key, "1", { expirationTtl: ttl });
      return { ok: true };
    },
  };
}

export function createDurableObjectReplayHelper(stub) {
  if (!stub || typeof stub.fetch !== "function") {
    throw Object.assign(new Error("A Durable Object stub with fetch is required."), {
      code: "bad_replay_store",
    });
  }
  return {
    async consume({ botAddressHex, proofNonce, ttlSeconds, proofSkewSeconds } = {}) {
      const response = await stub.fetch(
        new Request("https://agentbv-replay/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ botAddressHex, proofNonce, ttlSeconds, proofSkewSeconds }),
        }),
      );
      const text = await response.text();
      const body = text ? JSON.parse(text) : {};
      if (body && body.ok === false) {
        return { ok: false, code: body.code || "proof_replayed", reason: body.reason || body.error };
      }
      if (!response.ok) return replayed();
      return { ok: true };
    },
  };
}

export async function consumeReplayProof(store, args) {
  if (!store || typeof store.consume !== "function") {
    return { ok: false, code: "proof_replayed", reason: "Replay store is missing." };
  }
  const result = await store.consume(args);
  if (!result || result.ok !== true) {
    return {
      ok: false,
      code: result?.code || "proof_replayed",
      reason: result?.reason || "This bot proof nonce was already used.",
    };
  }
  return { ok: true };
}
