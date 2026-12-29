/**
 * Shared Thyreos testnet relay for Cloudflare Workers.
 * Version 1.1.0. No application-specific logic.
 * Fixed upstreams only. Never accepts a client-chosen host or URL.
 * Never logs or persists seeds or private keys.
 */

import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  TESTNET_HTTP_BASE,
  TESTNET_TCP_HOST,
  TESTNET_TCP_PORT,
} from "./version.mjs";

const BODY_LIMIT = 64 * 1024;
const LINE_LIMIT = 64 * 1024;
const TCP_TIMEOUT_MS = 15000;
const FORBIDDEN_BODY_FIELDS = ["host", "url", "target", "node"];
const DEFAULT_FALLBACK_LIMIT = 30;
const DEFAULT_FALLBACK_PERIOD_MS = 60_000;
const USER_AGENT = "thyreos-shared-relay/1.1.0";

export const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://testnet.thyreos.dev; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

export function withSecurityHeaders(response, { isApi } = {}) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  if (isApi) {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(status, body, extraHeaders = {}) {
  return withSecurityHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...extraHeaders,
      },
    }),
    { isApi: true },
  );
}

function isHex(value, length) {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
}

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function clientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) {
    const first = forwarded.split(",")[0].trim();
    if (first) return first;
  }
  return "local";
}

function createFallbackLimiter({ limit, periodMs }) {
  const hits = new Map();
  return {
    check(key) {
      const now = Date.now();
      const windowStart = now - periodMs;
      const stamps = (hits.get(key) || []).filter((stamp) => stamp > windowStart);
      if (stamps.length >= limit) {
        hits.set(key, stamps);
        const retryAfter = Math.max(1, Math.ceil((stamps[0] + periodMs - now) / 1000));
        return { success: false, retryAfter };
      }
      stamps.push(now);
      hits.set(key, stamps);
      return { success: true, retryAfter: Math.ceil(periodMs / 1000) };
    },
  };
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function readRequestBody(request) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        const err = new Error("Request body is too large.");
        err.status = 413;
        throw err;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after a size error.
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readJsonBody(request) {
  const text = await readRequestBody(request);
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    const err = new Error("Request body must be JSON.");
    err.status = 400;
    throw err;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = new Error("Request body must be a JSON object.");
    err.status = 400;
    throw err;
  }
  for (const field of FORBIDDEN_BODY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      const err = new Error("Client-chosen hosts and URLs are not accepted.");
      err.status = 400;
      throw err;
    }
  }
  return body;
}

function rejectForbiddenQuery(url) {
  for (const field of FORBIDDEN_BODY_FIELDS) {
    if (url.searchParams.has(field)) {
      const err = new Error("Client-chosen hosts and URLs are not accepted.");
      err.status = 400;
      throw err;
    }
  }
}

async function openLineSession(socket, timeoutMs) {
  if (socket && socket.opened) {
    await withTimeout(
      socket.opened,
      timeoutMs,
      "TCP connection to the Thyreos testnet node timed out.",
    );
  }
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  async function readLine() {
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        return line;
      }
      if (buffer.length > LINE_LIMIT) {
        throw new Error("Thyreos node sent an oversized TCP line.");
      }
      const { value, done } = await withTimeout(
        reader.read(),
        timeoutMs,
        "Timed out waiting for a Thyreos node TCP response.",
      );
      if (done) {
        if (buffer) {
          const line = buffer.replace(/\r$/, "");
          buffer = "";
          return line;
        }
        throw new Error("Thyreos node closed the TCP connection.");
      }
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function command(line) {
    await withTimeout(
      writer.write(encoder.encode(`${line}\n`)),
      timeoutMs,
      "Timed out writing to the Thyreos testnet node.",
    );
    return readLine();
  }

  async function close() {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors during cleanup.
    }
    try {
      writer.releaseLock();
    } catch {
      // Ignore release errors during cleanup.
    }
    try {
      if (socket && typeof socket.close === "function") {
        await socket.close();
      }
    } catch {
      // Ignore close errors during cleanup.
    }
  }

  return { command, close };
}

async function withNode(connectTcp, fn, timeoutMs = TCP_TIMEOUT_MS) {
  if (typeof connectTcp !== "function") {
    const err = new Error("A TCP connector is required for Thyreos node routes.");
    err.status = 500;
    throw err;
  }
  const socket = await withTimeout(
    Promise.resolve(
      connectTcp(
        { hostname: TESTNET_TCP_HOST, port: TESTNET_TCP_PORT },
        { secureTransport: "off" },
      ),
    ),
    timeoutMs,
    "TCP connection to the Thyreos testnet node timed out.",
  );
  const session = await openLineSession(socket, timeoutMs);
  try {
    const chainLine = await session.command("CHAIN");
    const chainParts = String(chainLine).trim().split(/\s+/);
    if (chainParts[0] !== "CHAIN" || chainParts[1] !== PINNED_CHAIN_ID) {
      const err = new Error("Thyreos node chain id does not match the pinned testnet.");
      err.code = "chain_mismatch";
      err.status = 502;
      throw err;
    }
    return await fn(session, chainParts[1]);
  } finally {
    await session.close();
  }
}

async function proxyHttp(fetchImpl, url) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": USER_AGENT },
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    const err = new Error("Upstream Thyreos API returned non-JSON.");
    err.status = 502;
    throw err;
  }
  return { status: response.status, body };
}

function routeBucket(pathname) {
  if (pathname === "/api/health") return "health";
  if (pathname === "/api/faucet/drip") return "faucet";
  if (pathname === "/api/thyreos/height") return "height";
  if (pathname.startsWith("/api/thyreos/balance/")) return "balance";
  if (pathname.startsWith("/api/thyreos/nonce/")) return "nonce";
  if (pathname.startsWith("/api/thyreos/tx/")) return "tx";
  if (pathname.startsWith("/api/thyreos/finality/")) return "finality";
  if (pathname === "/api/thyreos/challenge") return "challenge";
  if (pathname === "/api/thyreos/anchor") return "anchor";
  return "other";
}

/**
 * @param {{
 *   connectTcp?: Function,
 *   fetchImpl?: Function,
 *   fallbackRateLimit?: { limit?: number, periodMs?: number },
 * }} [options]
 */
export function createThyreosRelayHandler({
  connectTcp,
  fetchImpl = globalThis.fetch,
  fallbackRateLimit,
} = {}) {
  const fallback = createFallbackLimiter({
    limit: Number(fallbackRateLimit?.limit) > 0 ? Number(fallbackRateLimit.limit) : DEFAULT_FALLBACK_LIMIT,
    periodMs:
      Number(fallbackRateLimit?.periodMs) > 0
        ? Number(fallbackRateLimit.periodMs)
        : DEFAULT_FALLBACK_PERIOD_MS,
  });

  async function enforceRateLimit(request, env, bucket) {
    const ip = clientIp(request);
    const key = `${ip}:${bucket}`;
    if (env && env.RELAY_RATE_LIMITER && typeof env.RELAY_RATE_LIMITER.limit === "function") {
      const result = await env.RELAY_RATE_LIMITER.limit({ key });
      if (!result || result.success !== true) {
        return jsonResponse(
          429,
          { ok: false, error: "Rate limit exceeded." },
          { "Retry-After": "60" },
        );
      }
      return null;
    }
    const result = fallback.check(key);
    if (!result.success) {
      return jsonResponse(
        429,
        { ok: false, error: "Rate limit exceeded." },
        { "Retry-After": String(result.retryAfter) },
      );
    }
    return null;
  }

  return async function handleApiRequest(request, env = {}) {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const method = request.method.toUpperCase();
      rejectForbiddenQuery(url);

      const limited = await enforceRateLimit(request, env, routeBucket(pathname));
      if (limited) return limited;

      if (method === "GET" && pathname === "/api/health") {
        return jsonResponse(200, {
          ok: true,
          testnet: true,
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
        });
      }

      if (method === "POST" && pathname === "/api/faucet/drip") {
        const body = await readJsonBody(request);
        const address = normalizeHex(body.address);
        if (!isHex(address, 64)) {
          return jsonResponse(400, { ok: false, error: "Address must be 64 hex characters." });
        }
        const upstream = await fetchImpl(FAUCET_DRIP_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": USER_AGENT,
          },
          body: JSON.stringify({ address }),
        });
        const text = await upstream.text();
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          return jsonResponse(502, { ok: false, error: "Faucet returned a non-JSON response." });
        }
        return jsonResponse(upstream.status, parsed);
      }

      if (method === "GET" && pathname === "/api/thyreos/height") {
        const { status, body } = await proxyHttp(fetchImpl, `${TESTNET_HTTP_BASE}/v1/height`);
        return jsonResponse(status, body);
      }

      const balanceMatch = pathname.match(/^\/api\/thyreos\/balance\/([^/]+)$/);
      if (method === "GET" && balanceMatch) {
        const address = normalizeHex(balanceMatch[1]);
        if (!isHex(address, 64)) {
          return jsonResponse(400, { error: "Address must be 64 hex characters." });
        }
        const { status, body } = await proxyHttp(
          fetchImpl,
          `${TESTNET_HTTP_BASE}/v1/balance/${address}`,
        );
        return jsonResponse(status, body);
      }

      const nonceMatch = pathname.match(/^\/api\/thyreos\/nonce\/([^/]+)$/);
      if (method === "GET" && nonceMatch) {
        const address = normalizeHex(nonceMatch[1]);
        if (!isHex(address, 64)) {
          return jsonResponse(400, { error: "Address must be 64 hex characters." });
        }
        const { status, body } = await proxyHttp(
          fetchImpl,
          `${TESTNET_HTTP_BASE}/v1/nonce/${address}`,
        );
        return jsonResponse(status, body);
      }

      const txMatch = pathname.match(/^\/api\/thyreos\/tx\/([^/]+)$/);
      if (method === "GET" && txMatch) {
        const tx = normalizeHex(txMatch[1]);
        if (!isHex(tx, 64)) {
          return jsonResponse(400, { error: "Transaction hash must be 64 hex characters." });
        }
        const { status, body } = await proxyHttp(fetchImpl, `${TESTNET_HTTP_BASE}/v1/tx/${tx}`);
        return jsonResponse(status, body);
      }

      const finalityMatch = pathname.match(/^\/api\/thyreos\/finality\/([^/]+)$/);
      if (method === "GET" && finalityMatch) {
        const tx = normalizeHex(finalityMatch[1]);
        if (!isHex(tx, 64)) {
          return jsonResponse(400, { error: "Transaction hash must be 64 hex characters." });
        }
        const { status, body } = await proxyHttp(
          fetchImpl,
          `${TESTNET_HTTP_BASE}/v1/finality/${tx}`,
        );
        return jsonResponse(status, body);
      }

      if (method === "GET" && pathname === "/api/thyreos/challenge") {
        const result = await withNode(connectTcp, async (session, chainId) => {
          const line = await session.command("CHALLENGE");
          const parts = String(line).trim().split(/\s+/);
          if (parts[0] !== "CHALLENGE" || !isHex(parts[1] || "", 64)) {
            throw new Error(`Unexpected challenge response: ${line}`);
          }
          return { challenge: parts[1], chainId };
        });
        return jsonResponse(200, result);
      }

      if (method === "POST" && pathname === "/api/thyreos/anchor") {
        const body = await readJsonBody(request);
        const publicKey = normalizeHex(body.publicKey);
        const handshakeSignature = normalizeHex(body.handshakeSignature);
        const challengeNonce = normalizeHex(body.challengeNonce);
        const commitment = normalizeHex(body.commitment);
        const anchorSignature = normalizeHex(body.anchorSignature);
        const nonce = body.nonce;
        if (!isHex(publicKey, 5184)) {
          return jsonResponse(400, { ok: false, error: "publicKey must be 5184 hex characters." });
        }
        if (!isHex(handshakeSignature, 9254)) {
          return jsonResponse(400, {
            ok: false,
            error: "handshakeSignature must be 9254 hex characters.",
          });
        }
        if (!isHex(challengeNonce, 64)) {
          return jsonResponse(400, {
            ok: false,
            error: "challengeNonce must be 64 hex characters.",
          });
        }
        if (!isHex(commitment, 64)) {
          return jsonResponse(400, { ok: false, error: "commitment must be 64 hex characters." });
        }
        if (!isHex(anchorSignature, 9254)) {
          return jsonResponse(400, {
            ok: false,
            error: "anchorSignature must be 9254 hex characters.",
          });
        }
        if (!Number.isSafeInteger(nonce) || nonce < 0) {
          return jsonResponse(400, {
            ok: false,
            error: "nonce must be a non-negative safe integer.",
          });
        }

        try {
          const result = await withNode(connectTcp, async (session) => {
            const authLine = await session.command(
              `AUTH ${publicKey} ${handshakeSignature} ${challengeNonce}`,
            );
            const authParts = String(authLine).trim().split(/\s+/);
            if (authParts[0] !== "ADMIT" || !authParts[1] || !authParts[2]) {
              return { ok: false, error: authLine || "AUTH was rejected." };
            }
            const sessionId = authParts[1];
            const token = authParts[2];
            const submitLine = await session.command(
              `SUBMIT ${commitment} 0 ${nonce} ${anchorSignature} ${publicKey} ${sessionId} ${token}`,
            );
            const submitParts = String(submitLine).trim().split(/\s+/);
            if (submitParts[0] !== "OK" || !isHex(submitParts[1] || "", 64)) {
              return { ok: false, error: submitLine || "SUBMIT was rejected." };
            }
            return { ok: true, tx: submitParts[1] };
          });
          return jsonResponse(result.ok ? 200 : 400, result);
        } catch (err) {
          const status = err.status || 502;
          return jsonResponse(status, { ok: false, error: err.message || "Anchor submit failed." });
        }
      }

      if (pathname.startsWith("/api/")) {
        return jsonResponse(404, { ok: false, error: "Not found." });
      }
      return jsonResponse(405, { ok: false, error: "Method not allowed." });
    } catch (err) {
      const status = err.status || 500;
      return jsonResponse(status, { ok: false, error: err.message || "Relay error." });
    }
  };
}
