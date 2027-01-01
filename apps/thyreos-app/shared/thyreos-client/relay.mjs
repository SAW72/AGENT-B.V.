[... earlier output omitted: 495 lines, 14578 characters dropped from the start ...]
  }
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let submitWritten = false;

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
      let value, done;
      try {
        ({ value, done } = await withTimeout(
          reader.read(),
          timeoutMs,
          "Timed out waiting for a Thyreos node TCP response.",
        ));
      } catch (err) {
        const out = err instanceof Error ? err : new Error(String(err));
        out.transportCode = "node_connection_dropped";
        throw out;
      }
      if (done) {
        if (buffer) {
          const line = buffer.replace(/\r$/, "");
          buffer = "";
          return line;
        }
        const err = new Error("Thyreos node closed the TCP connection.");
        err.transportCode = "node_connection_dropped";
        throw err;
      }
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function command(line) {
    if (String(line).startsWith("SUBMIT ")) submitWritten = true;
    try {
      await withTimeout(
        writer.write(encoder.encode(`${line}\n`)),
        timeoutMs,
        "Timed out writing to the " + THYREOS_NETWORK.name + " node.",
      );
      return readLine();
    } catch (err) {
      const out = err instanceof Error ? err : new Error(String(err));
      out.transportCode = "node_connection_dropped";
      throw out;
    }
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

  return {
    command,
    readLine,
    close,
    wasSubmitWritten: () => submitWritten,
  };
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

function sessionDropError(err, session) {
  if (!isTransportDrop(err)) return err;
  const sent = Boolean(session?.wasSubmitWritten?.());
  err.code = "node_connection_dropped";
  err.submitted = sent ? "unknown" : "not_sent";
  return err;
}

export const RELAY_DROP_NOT_SENT =
  "The connection to the " + THYREOS_NETWORK.name + " dropped before the transaction was sent. It is safe to try again.";
export const RELAY_DROP_UNKNOWN =
  "The connection to the " + THYREOS_NETWORK.name + " dropped after the transaction was sent. We couldn't confirm whether it was included.";

async function connectPinnedNode(connectTcp, timeoutMs = TCP_TIMEOUT_MS) {
  if (typeof connectTcp !== "function") {
    const err = new Error("A TCP connector is required for Thyreos node routes.");
    err.status = 500;
    throw err;
  }
  let socket;
  try {
    socket = await withTimeout(
      Promise.resolve(
        connectTcp(
          { hostname: TESTNET_TCP_HOST, port: TESTNET_TCP_PORT },
          { secureTransport: "off" },
        ),
      ),
      timeoutMs,
      "TCP connection to the " + THYREOS_NETWORK.name + " node timed out.",
    );
  } catch (err) {
    throw markNodeUnreachable(err);
  }
  let session;
  let chainLine;
  try {
    session = await openLineSession(socket, timeoutMs);
    chainLine = await session.command("CHAIN");
  } catch (err) {
    throw sessionDropError(err, session);
  }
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
  const parsedNonce = nonceForWire(nonce);
  if (parsedNonce == null) {
    return { error: "nonce must be a canonical unsigned 64-bit integer." };
  }
  return {
    publicKey,
    handshakeSignature,
    challengeNonce,
    commitment,
    anchorSignature,
    nonce: parsedNonce,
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
  const parsedNonce = nonceForWire(nonce);
  if (parsedNonce == null) {
    return { error: "nonce must be a canonical unsigned 64-bit integer." };
  }
  return {
    publicKey,
    handshakeSignature,
    challengeNonce,
    to,
    amount,
    transferSignature,
    nonce: parsedNonce,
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
  } catch (err) {
    throw sessionDropError(err, session);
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
  } catch (err) {
    throw sessionDropError(err, session);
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

function socketMessageByteLength(data) {
  if (typeof data === "string") return new TextEncoder().encode(data).byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  return new TextEncoder().encode(String(data ?? "")).byteLength;
}

function closeSocket(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    // Socket may already be closed.
  }
}

function sendSocketJson(ws, payload) {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket may already be closed.
  }
}

export function attachThyreosSessionWebSocket(ws, { connectTcp, idleTimeoutMs } = {}) {
  if (!ws || typeof ws.accept !== "function") {
    throw new Error("A WebSocket server endpoint is required.");
  }
  ws.accept();
  const inbox = [];
  let waiter = null;
  let closed = false;

  function failAndClose(code, reason, error, resultCode) {
    closed = true;
    sendSocketJson(ws, {
      type: "result",
      ok: false,
      error,
      code: resultCode,
    });
    closeSocket(ws, code, reason);
    deliver({ ok: false, error });
  }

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
    if (closed) return;
    if (socketMessageByteLength(event.data) > MAX_WS_MESSAGE_BYTES) {
      failAndClose(1009, "too large", "Session message is too large.", "message_too_large");
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(decodeSocketMessage(event.data));
    } catch {
      failAndClose(1008, "policy", "Session submit must be JSON.", "bad_json");
      return;
    }
    if (!parsed || parsed.type !== "submit") {
      failAndClose(1008, "policy", "Unexpected session message type.", "unexpected_message");
      return;
    }
    if (!waiter && inbox.length >= MAX_WS_QUEUED_MESSAGES) {
      failAndClose(1008, "queued", "Too many queued session messages.", "too_many_messages");
      return;
    }
    deliver({ ok: true, data: event.data, parsed });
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
    const item = inbox.length ? inbox.shift() : await new Promise((resolve) => {
      waiter = { resolve };
    });
    if (!item.ok) {
      throw new Error(item.error || "Session closed.");
    }
    return item.parsed;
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
      if (err.code === "node_connection_dropped") {
        payload.error = err.submitted === "not_sent" ? RELAY_DROP_NOT_SENT : RELAY_DROP_UNKNOWN;
        payload.submitted = err.submitted;
      }
      try {
        if (!closed) {
          ws.send(JSON.stringify(payload));
          ws.close(err.closeCode || 1011, err.closeCode === 1008 ? "policy" : "error");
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

export function isAllowedSessionOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function upstreamError(message) {
  const err = new Error(message);
  err.status = 502;
  return err;
}

function isRedirectResponse(response) {
  if (!response) return true;
  if (response.type === "opaqueredirect") return true;
  if (response.redirected === true) return true;
  const status = Number(response.status);
  return status >= 300 && status < 400;
}

async function readCappedUpstreamText(response) {
  const headers = response.headers;
  const lengthHeader =
    headers && typeof headers.get === "function" ? headers.get("content-length") : null;
  if (lengthHeader != null && lengthHeader !== "") {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > MAX_UPSTREAM_RESPONSE_BYTES) {
      throw upstreamError("Upstream response is too large.");
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_UPSTREAM_RESPONSE_BYTES) {
          throw upstreamError("Upstream response is too large.");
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
  const text = await response.text();
  const size = new TextEncoder().encode(text).byteLength;
  if (size > MAX_UPSTREAM_RESPONSE_BYTES) {
    throw upstreamError("Upstream response is too large.");
  }
  return text;
}

async function fetchUpstream(fetchImpl, url, init) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "manual" });
  } catch {
    const err = upstreamError("Upstream request was redirected or failed.");
    err.connectionFailure = true;
    throw err;
  }
  if (isRedirectResponse(response)) {
    throw upstreamError("Upstream request was redirected.");
  }
  const text = await readCappedUpstreamText(response);
  return { response, text };
}

async function proxyHttp(fetchImpl, url) {
  let response, text;
  try {
    ({ response, text } = await fetchUpstream(fetchImpl, url, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": USER_AGENT },
    }));
  } catch (err) {
    if (err?.connectionFailure) err.code = "node_unreachable";
    throw err;
  }
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw upstreamError("Upstream Thyreos API returned non-JSON.");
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
  // Per-address 24-hour cooldown. This map lives in one isolate only, because
  // no new KV or Durable Object binding may be added for this check.
  const faucetAddressDrips = new Map();

  function pruneFaucetAddressDrips(now = Date.now()) {
    for (const [address, drippedAt] of faucetAddressDrips) {
      if (now - drippedAt >= FAUCET_ADDRESS_COOLDOWN_MS) faucetAddressDrips.delete(address);
    }
    while (faucetAddressDrips.size > FAUCET_ADDRESS_MAP_MAX) {
      const oldest = faucetAddressDrips.keys().next().value;
      faucetAddressDrips.delete(oldest);
    }
  }

  function faucetAddressRetryAfter(address, now = Date.now()) {
    pruneFaucetAddressDrips(now);
    const drippedAt = faucetAddressDrips.get(address);
    if (!drippedAt) return 0;
    const remainingMs = FAUCET_ADDRESS_COOLDOWN_MS - (now - drippedAt);
    return remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;
  }

  function rememberFaucetAddress(address, now = Date.now()) {
    pruneFaucetAddressDrips(now);
    faucetAddressDrips.set(address, now);
  }

  function fallbackLimiter(env) {
    const periodMs = resolveRateLimitConfig(env, fallbackRateLimit).periodMs;
    const key = String(periodMs);
    if (!fallback || fallbackKey !== key) {
      fallback = createFallbackLimiter({ periodMs });
      fallbackKey = key;
    }
    return fallback;
  }

  async function checkRateLimit(request, env, bucket) {
    const ip = clientIp(request);
    const key = `${ip}:${bucket}`;
    const config = resolveRateLimitConfig(env || {}, fallbackRateLimit, bucket);
    const binding =
      bucket === "faucet"
        ? env?.FAUCET_RATE_LIMITER
        : bucket === "session"
          ? env?.SESSION_RATE_LIMITER
          : env?.RELAY_RATE_LIMITER;
    if (binding && typeof binding.limit === "function") {
      const result = await binding.limit({ key });
      if (!result || result.success !== true) {
        return jsonResponse(
          429,
          { ok: false, error: "Rate limit exceeded." },
          { "Retry-After": "60" },
        );
      }
      return null;
    }
    if (bucket === "faucet" && !allowRateLimitFallback(request)) {
      return jsonResponse(503, {
        ok: false,
        error: "Faucet rate limiter is not configured.",
      });
    }
    const limiter = fallbackLimiter(env || {});
    const result = limiter.check(key, config.limit);
    if (!result.success) {
      return jsonResponse(
        429,
        { ok: false, error: "Rate limit exceeded." },
        { "Retry-After": String(result.retryAfter) },
      );
    }
    return null;
  }

  async function enforceRateLimit(request, env, bucket) {
    return checkRateLimit(request, env, bucket);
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
        if (!isAllowedSessionOrigin(request)) {
          return jsonResponse(403, { ok: false, error: "Origin is missing or not allowed." });
        }
        const body = await readJsonBody(request);
        const address = normalizeHex(body.address);
        if (!isHex(address, 64)) {
          return jsonResponse(400, { ok: false, error: "Address must be 64 hex characters." });
        }
        const addressRetryAfter = faucetAddressRetryAfter(address);
        if (addressRetryAfter > 0) {
          return jsonResponse(
            429,
            {
              ok: false,
              error: "This address already received a drip. One drip is allowed every 24 hours.",
            },
            { "Retry-After": String(addressRetryAfter) },
          );
        }
        let upstream;
        let text;
        try {
          ({ response: upstream, text } = await fetchUpstream(fetchImpl, FAUCET_DRIP_URL, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              "user-agent": USER_AGENT,
            },
            body: JSON.stringify({ address }),
          }));
        } catch (err) {
          return jsonResponse(err.status || 502, {
            ok: false,
            error: err.message || "Faucet request failed.",
          });
        }
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          return jsonResponse(502, { ok: false, error: "Faucet returned a non-JSON response." });
        }
        if (upstream.status >= 200 && upstream.status < 300 && parsed?.ok !== false) {
          rememberFaucetAddress(address);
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
        return jsonResponse(400, {
          ok: false,
          error:
            "Anchors must use /api/thyreos/session so CHALLENGE, AUTH, and SUBMIT stay on one connection.",
          code: "session_required",
        });
      }

      if (method === "POST" && pathname === "/api/thyreos/anchor") {
        return jsonResponse(400, {
          ok: false,
          error:
            "Anchors must use /api/thyreos/session so CHALLENGE, AUTH, and SUBMIT stay on one connection.",
          code: "session_required",
        });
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
      return jsonResponse(status, {
        ok: false,
        error: err.message || "Relay error.",
        ...(err.code === "node_unreachable" ? { code: "node_unreachable" } : {}),
      });
    }
  }

  handleApiRequest.enforceRateLimit = enforceRateLimit;
  handleApiRequest.checkRateLimit = checkRateLimit;
  handleApiRequest.connectTcp = connectTcp;
  handleApiRequest.fallbackSize = () => (fallback ? fallback.size() : 0);
  return handleApiRequest;
}
