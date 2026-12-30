/**
 * Shared Thyreos testnet relay for Cloudflare Workers.
 * Version 1.3.0. No application-specific logic.
 * Fixed upstreams only. Never accepts a client-chosen host or URL.
 * Never logs or persists seeds or private keys.
 */

import {
  DEFAULT_RELAY_RATE_LIMIT,
  DEFAULT_RELAY_RATE_PERIOD_MS,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  SESSION_PATH,
  TESTNET_HTTP_BASE,
  TESTNET_TCP_HOST,
  TESTNET_TCP_PORT,
} from "./version.mjs";

const BODY_LIMIT = 64 * 1024;
const LINE_LIMIT = 64 * 1024;
const TCP_TIMEOUT_MS = 15000;
const FORBIDDEN_BODY_FIELDS = ["host", "url", "target", "node"];
const USER_AGENT = "thyreos-shared-relay/1.3.0";
const U128_MAX = 340282366920938463463374607431768211455n;

export { SESSION_PATH };

export const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://testnet.thyreos.dev; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const NODE_REJECTION_MESSAGES = {
  replay:
    "The Thyreos node rejected this handshake as a replay. Retry so a fresh challenge can be issued on the same session.",
  auth: "The Thyreos node rejected the handshake signature.",
  collateral:
    "This address needs test tokens before the node will admit a submit. Request a faucet drip and retry.",
};

export function describeNodeRejection(raw) {
  const text = String(raw || "").trim();
  const parts = text.split(/\s+/);
  const code = parts[0] === "REJECT" && parts[1] ? parts[1].toLowerCase() : "";
  const friendly =
    NODE_REJECTION_MESSAGES[code] ||
    (text.startsWith("REJECT")
      ? "The Thyreos node rejected the submit."
      : text || "The Thyreos node rejected the submit.");
  return {
    ok: false,
    error: friendly,
    code: text || "rejected",
  };
}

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

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveRateLimitConfig(env = {}, fallbackRateLimit) {
  const limit = positiveNumber(
    fallbackRateLimit?.limit ?? env.RELAY_RATE_LIMIT,
    DEFAULT_RELAY_RATE_LIMIT,
  );
  const periodMs = positiveNumber(
    fallbackRateLimit?.periodMs ?? env.RELAY_RATE_PERIOD_MS,
    DEFAULT_RELAY_RATE_PERIOD_MS,
  );
  return { limit, periodMs };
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

  return { command, readLine, close };
}

async function readFramePayload(session, header) {
  const parts = String(header || "")
    .trim()
    .split(/\s+/);
  if (parts[0] !== "FRAME") {
    throw new Error(`Expected FRAME reply, got ${header}`);
  }
  const count = Number.parseInt(parts[1] || "", 10);
  const total = Number.parseInt(parts[2] || "", 10);
  if (!Number.isInteger(count) || !Number.isInteger(total) || parts.length !== 3 || count < 2) {
    throw new Error("FRAME reply is incomplete.");
  }
  const lines = [];
  let seen = header.length + 1;
  for (let i = 1; i < count; i += 1) {
    const payload = await session.readLine();
    seen += payload.length + 1;
    lines.push(payload);
  }
  if (seen !== total) {
    throw new Error("FRAME total does not match the bytes read.");
  }
  return lines;
}

function parsePositiveAmount(value) {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
    return null;
  }
  const amount = BigInt(value);
  if (amount <= 0n || amount > U128_MAX) {
    return null;
  }
  return amount.toString(10);
}

async function connectPinnedNode(connectTcp, timeoutMs = TCP_TIMEOUT_MS) {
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
  const chainLine = await session.command("CHAIN");
  const chainParts = String(chainLine).trim().split(/\s+/);
  if (chainParts[0] !== "CHAIN" || chainParts[1] !== PINNED_CHAIN_ID) {
    await session.close();
    const err = new Error("Thyreos node chain id does not match the pinned testnet.");
    err.code = "chain_mismatch";
    err.status = 502;
    throw err;
  }
  return { session, chainId: chainParts[1] };
}

async function withNode(connectTcp, fn, timeoutMs = TCP_TIMEOUT_MS) {
  const { session, chainId } = await connectPinnedNode(connectTcp, timeoutMs);
  try {
    return await fn(session, chainId);
  } finally {
    await session.close();
  }
}

function validateAnchorFields(body) {
  const publicKey = normalizeHex(body.publicKey);
  const handshakeSignature = normalizeHex(body.handshakeSignature);
  const challengeNonce = normalizeHex(body.challengeNonce);
  const commitment = normalizeHex(body.commitment);
  const anchorSignature = normalizeHex(body.anchorSignature);
  const nonce = body.nonce;
  if (!isHex(publicKey, 5184)) {
    return { error: "publicKey must be 5184 hex characters." };
  }
  if (!isHex(handshakeSignature, 9254)) {
    return { error: "handshakeSignature must be 9254 hex characters." };
  }
  if (!isHex(challengeNonce, 64)) {
    return { error: "challengeNonce must be 64 hex characters." };
  }
  if (!isHex(commitment, 64)) {
    return { error: "commitment must be 64 hex characters." };
  }
  if (!isHex(anchorSignature, 9254)) {
    return { error: "anchorSignature must be 9254 hex characters." };
  }
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    return { error: "nonce must be a non-negative safe integer." };
  }
  return {
    publicKey,
    handshakeSignature,
    challengeNonce,
    commitment,
    anchorSignature,
    nonce,
  };
}

function validateTransferFields(body) {
  const publicKey = normalizeHex(body.publicKey);
  const handshakeSignature = normalizeHex(body.handshakeSignature);
  const challengeNonce = normalizeHex(body.challengeNonce);
  const to = normalizeHex(body.to);
  const transferSignature = normalizeHex(body.transferSignature);
  const nonce = body.nonce;
  const amount = parsePositiveAmount(body.amount);
  if (!isHex(publicKey, 5184)) {
    return { error: "publicKey must be 5184 hex characters." };
  }
  if (!isHex(handshakeSignature, 9254)) {
    return { error: "handshakeSignature must be 9254 hex characters." };
  }
  if (!isHex(challengeNonce, 64)) {
    return { error: "challengeNonce must be 64 hex characters." };
  }
  if (!isHex(to, 64)) {
    return { error: "to must be 64 hex characters." };
  }
  if (!amount) {
    return { error: "amount must be a decimal integer greater than 0 that fits in u128." };
  }
  if (!isHex(transferSignature, 9254)) {
    return { error: "transferSignature must be 9254 hex characters." };
  }
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    return { error: "nonce must be a non-negative safe integer." };
  }
  return {
    publicKey,
    handshakeSignature,
    challengeNonce,
    to,
    amount,
    transferSignature,
    nonce,
  };
}

function submitKind(body) {
  const hasTransfer =
    Object.prototype.hasOwnProperty.call(body, "to") ||
    Object.prototype.hasOwnProperty.call(body, "amount") ||
    Object.prototype.hasOwnProperty.call(body, "transferSignature");
  const hasAnchor =
    Object.prototype.hasOwnProperty.call(body, "commitment") ||
    Object.prototype.hasOwnProperty.call(body, "anchorSignature");
  if (hasTransfer && hasAnchor) {
    return { error: "Submit must be either an anchor or a transfer." };
  }
  if (hasTransfer) return { kind: "transfer" };
  return { kind: "anchor" };
}

async function authAndSubmit(session, fields) {
  const authLine = await session.command(
    `AUTH ${fields.publicKey} ${fields.handshakeSignature} ${fields.challengeNonce}`,
  );
  const authParts = String(authLine).trim().split(/\s+/);
  if (authParts[0] !== "ADMIT" || !authParts[1] || !authParts[2]) {
    return describeNodeRejection(authLine || "AUTH was rejected.");
  }
  const sessionId = authParts[1];
  const token = authParts[2];
  const submitLine = await session.command(
    `SUBMIT ${fields.commitment} 0 ${fields.nonce} ${fields.anchorSignature} ${fields.publicKey} ${sessionId} ${token}`,
  );
  const submitParts = String(submitLine).trim().split(/\s+/);
  if (submitParts[0] !== "OK" || !isHex(submitParts[1] || "", 64)) {
    return describeNodeRejection(submitLine || "SUBMIT was rejected.");
  }
  return { ok: true, tx: submitParts[1] };
}

async function authAndSubmitTransfer(session, fields) {
  const authLine = await session.command(
    `AUTH ${fields.publicKey} ${fields.handshakeSignature} ${fields.challengeNonce}`,
  );
  const authParts = String(authLine).trim().split(/\s+/);
  if (authParts[0] !== "ADMIT" || !authParts[1] || !authParts[2]) {
    return describeNodeRejection(authLine || "AUTH was rejected.");
  }
  const sessionId = authParts[1];
  const token = authParts[2];
  const submitLine = await session.command(
    `SUBMIT ${fields.to} ${fields.amount} ${fields.nonce} ${fields.transferSignature} ${fields.publicKey} ${sessionId} ${token}`,
  );
  const submitParts = String(submitLine).trim().split(/\s+/);
  if (submitParts[0] !== "OK" || !isHex(submitParts[1] || "", 64)) {
    return describeNodeRejection(submitLine || "SUBMIT was rejected.");
  }
  return { ok: true, tx: submitParts[1] };
}

async function readSessionSubmit(waitForSubmit, idleTimeoutMs) {
  const body = await withTimeout(
    Promise.resolve(waitForSubmit()),
    idleTimeoutMs,
    "Thyreos session timed out waiting for the signed submit.",
  );
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = new Error("Session submit must be a JSON object.");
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

async function issueChallenge(session, chainId, sendJson) {
  const line = await session.command("CHALLENGE");
  const parts = String(line).trim().split(/\s+/);
  if (parts[0] !== "CHALLENGE" || !isHex(parts[1] || "", 64)) {
    throw new Error(`Unexpected challenge response: ${line}`);
  }
  const challenge = parts[1];
  await sendJson({ type: "challenge", challenge, chainId });
  return challenge;
}

/**
 * Hold one node TCP connection for CHALLENGE, AUTH, and SUBMIT.
 * The caller signs in its own memory after receiving the challenge.
 * Anchor submits only. Transfer submits use runThyreosNodeSession.
 */
export async function runThyreosAnchorSession({
  connectTcp,
  sendJson,
  waitForSubmit,
  idleTimeoutMs = DEFAULT_SESSION_IDLE_TIMEOUT_MS,
} = {}) {
  if (typeof sendJson !== "function" || typeof waitForSubmit !== "function") {
    throw new Error("Session send and receive handlers are required.");
  }
  const { session, chainId } = await connectPinnedNode(connectTcp);
  try {
    const challenge = await issueChallenge(session, chainId, sendJson);
    const body = await readSessionSubmit(waitForSubmit, idleTimeoutMs);
    const fields = validateAnchorFields(body);
    if (fields.error) {
      return { ok: false, error: fields.error, code: "bad_request" };
    }
    if (fields.challengeNonce !== challenge) {
      return describeNodeRejection("REJECT replay");
    }
    return await authAndSubmit(session, fields);
  } finally {
    await session.close();
  }
}

/**
 * Hold one node TCP connection for CHALLENGE, AUTH, and SUBMIT.
 * Accepts either an anchor submit or a transfer submit on that session.
 */
export async function runThyreosNodeSession({
  connectTcp,
  sendJson,
  waitForSubmit,
  idleTimeoutMs = DEFAULT_SESSION_IDLE_TIMEOUT_MS,
} = {}) {
  if (typeof sendJson !== "function" || typeof waitForSubmit !== "function") {
    throw new Error("Session send and receive handlers are required.");
  }
  const { session, chainId } = await connectPinnedNode(connectTcp);
  try {
    const challenge = await issueChallenge(session, chainId, sendJson);
    const body = await readSessionSubmit(waitForSubmit, idleTimeoutMs);
    const kind = submitKind(body);
    if (kind.error) {
      return { ok: false, error: kind.error, code: "bad_request" };
    }
    if (kind.kind === "transfer") {
      const fields = validateTransferFields(body);
      if (fields.error) {
        return { ok: false, error: fields.error, code: "bad_request" };
      }
      if (fields.challengeNonce !== challenge) {
        return describeNodeRejection("REJECT replay");
      }
      return await authAndSubmitTransfer(session, fields);
    }
    const fields = validateAnchorFields(body);
    if (fields.error) {
      return { ok: false, error: fields.error, code: "bad_request" };
    }
    if (fields.challengeNonce !== challenge) {
      return describeNodeRejection("REJECT replay");
    }
    return await authAndSubmit(session, fields);
  } finally {
    await session.close();
  }
}

function decodeSocketMessage(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  return String(data ?? "");
}

export function attachThyreosSessionWebSocket(ws, { connectTcp, idleTimeoutMs } = {}) {
  if (!ws || typeof ws.accept !== "function") {
    throw new Error("A WebSocket server endpoint is required.");
  }
  ws.accept();
  const inbox = [];
  let waiter = null;
  let closed = false;

  function deliver(value) {
    if (waiter) {
      const current = waiter;
      waiter = null;
      current.resolve(value);
      return;
    }
    inbox.push(value);
  }

  ws.addEventListener("message", (event) => {
    deliver({ ok: true, data: event.data });
  });
  ws.addEventListener("close", () => {
    closed = true;
    deliver({ ok: false, error: "Session closed." });
  });
  ws.addEventListener("error", () => {
    closed = true;
    deliver({ ok: false, error: "Session failed." });
  });

  async function waitForSubmit() {
    for (;;) {
      const item = inbox.length ? inbox.shift() : await new Promise((resolve) => {
        waiter = { resolve };
      });
      if (!item.ok) {
        throw new Error(item.error || "Session closed.");
      }
      let parsed;
      try {
        parsed = JSON.parse(decodeSocketMessage(item.data));
      } catch {
        throw new Error("Session submit must be JSON.");
      }
      if (parsed && parsed.type && parsed.type !== "submit") {
        continue;
      }
      return parsed;
    }
  }

  return runThyreosNodeSession({
    connectTcp,
    idleTimeoutMs,
    sendJson: async (payload) => {
      if (!closed) ws.send(JSON.stringify(payload));
    },
    waitForSubmit,
  })
    .then(async (result) => {
      if (!closed) {
        ws.send(JSON.stringify({ type: "result", ...result }));
        ws.close(1000, "done");
      }
      return result;
    })
    .catch(async (err) => {
      const payload = {
        type: "result",
        ok: false,
        error: err.message || "Session failed.",
        code: err.code || "session_error",
      };
      try {
        if (!closed) {
          ws.send(JSON.stringify(payload));
          ws.close(1011, "error");
        }
      } catch {
        // Socket may already be closed.
      }
      return payload;
    });
}

export function isThyreosSessionUpgrade(request) {
  const url = new URL(request.url);
  return (
    url.pathname === SESSION_PATH &&
    String(request.headers.get("Upgrade") || "").toLowerCase() === "websocket"
  );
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
  if (pathname === "/api/thyreos/transfer") return "transfer";
  if (pathname.startsWith("/api/thyreos/block/")) return "block";
  if (pathname === SESSION_PATH) return "session";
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
  let fallback = null;
  let fallbackKey = "";

  function fallbackLimiter(env) {
    const config = resolveRateLimitConfig(env, fallbackRateLimit);
    const key = `${config.limit}:${config.periodMs}`;
    if (!fallback || fallbackKey !== key) {
      fallback = createFallbackLimiter(config);
      fallbackKey = key;
    }
    return { limiter: fallback, config };
  }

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
    const { limiter } = fallbackLimiter(env || {});
    const result = limiter.check(key);
    if (!result.success) {
      return jsonResponse(
        429,
        { ok: false, error: "Rate limit exceeded." },
        { "Retry-After": String(result.retryAfter) },
      );
    }
    return null;
  }

  async function handleApiRequest(request, env = {}) {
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
        const fields = validateAnchorFields(body);
        if (fields.error) {
          return jsonResponse(400, { ok: false, error: fields.error });
        }

        try {
          const result = await withNode(connectTcp, async (session) => authAndSubmit(session, fields));
          return jsonResponse(result.ok ? 200 : 400, result);
        } catch (err) {
          const status = err.status || 502;
          return jsonResponse(status, { ok: false, error: err.message || "Anchor submit failed." });
        }
      }

      if (pathname === "/api/thyreos/transfer") {
        return jsonResponse(400, {
          ok: false,
          error: "Transfers must use /api/thyreos/session so CHALLENGE, AUTH, and SUBMIT stay on one connection.",
          code: "session_required",
        });
      }

      const blockMatch = pathname.match(/^\/api\/thyreos\/block\/([^/]+)$/);
      if (method === "GET" && blockMatch) {
        const heightText = String(blockMatch[1] || "");
        if (!/^[0-9]+$/.test(heightText)) {
          return jsonResponse(400, { ok: false, error: "Height must be a non-negative integer." });
        }
        const height = Number(heightText);
        if (!Number.isSafeInteger(height) || height < 0) {
          return jsonResponse(400, { ok: false, error: "Height must be a non-negative integer." });
        }
        try {
          const result = await withNode(connectTcp, async (session) => {
            const header = await session.command(`BLOCKAT ${height}`);
            if (String(header).startsWith("ERR ") || String(header).startsWith("REJECT ")) {
              const err = new Error(header);
              err.status = 400;
              throw err;
            }
            const lines = await readFramePayload(session, header);
            const block = lines[0] || "";
            if (!block.startsWith("BLOCK ")) {
              throw new Error("BLOCKAT payload was not a block.");
            }
            return { ok: true, height, block };
          });
          return jsonResponse(200, result);
        } catch (err) {
          const status = err.status || 502;
          return jsonResponse(status, { ok: false, error: err.message || "Block lookup failed." });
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
  }

  handleApiRequest.enforceRateLimit = enforceRateLimit;
  handleApiRequest.connectTcp = connectTcp;
  return handleApiRequest;
}
