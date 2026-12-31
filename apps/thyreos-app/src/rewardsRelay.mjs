/**
 * Agent BV rewards relay. Signs server-to-server requests when rewards are enabled.
 * REWARDS_APP_SECRET stays a Worker secret and is never logged or returned.
 */

import { PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "../shared/thyreos-client/version.mjs";
import { withSecurityHeaders } from "../shared/thyreos-client/relay.mjs";

export const REWARDS_DISCLAIMER =
  "Testnet only. These tokens have no monetary value. No conversion to a future mainnet token is promised.";
export const REWARDS_APP_ID = "agent-bv";
export const MAX_REWARDS_RESPONSE_BYTES = 256 * 1024;
export const REWARDS_UPSTREAM_TIMEOUT_MS = 8000;

const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{16,128}$/;
const ACTION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CHALLENGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BODY_LIMIT = 64 * 1024;
const textEncoder = new TextEncoder();

function jsonResponse(status, body) {
  return withSecurityHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    }),
    { isApi: true },
  );
}

function rewardsEnabled(env) {
  return String(env?.REWARDS_ENABLED || "") === "true";
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(String(text ?? "")));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  return bytesToHex(new Uint8Array(signature));
}

function randomNonceHex() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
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
  if (!text) return { raw: "", body: {} };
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
  return { raw: text, body };
}

function isRedirectResponse(response) {
  if (!response) return true;
  if (response.type === "opaqueredirect") return true;
  if (response.redirected === true) return true;
  const status = Number(response.status);
  return status >= 300 && status < 400;
}

function resolveRewardsApiBase(env) {
  const raw = String(env?.REWARDS_API_BASE || "").replace(/\/+$/, "");
  if (!raw) {
    return { error: "Rewards API base is not configured." };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { error: "Rewards API base is not a valid URL." };
  }
  if (parsed.protocol === "https:") {
    return { base: raw };
  }
  const allowLocal = String(env?.REWARDS_ALLOW_LOCALHOST_HTTP || "") === "true";
  const localHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (allowLocal && parsed.protocol === "http:" && localHost) {
    return { base: raw };
  }
  return { error: "Rewards API base must use HTTPS." };
}

async function readCappedText(response) {
  const headers = response.headers;
  const lengthHeader =
    headers && typeof headers.get === "function" ? headers.get("content-length") : null;
  if (lengthHeader != null && lengthHeader !== "") {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > MAX_REWARDS_RESPONSE_BYTES) {
      const err = new Error("Rewards upstream response is too large.");
      err.status = 502;
      throw err;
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
        if (size > MAX_REWARDS_RESPONSE_BYTES) {
          const err = new Error("Rewards upstream response is too large.");
          err.status = 502;
          throw err;
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors.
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
  if (textEncoder.encode(text).byteLength > MAX_REWARDS_RESPONSE_BYTES) {
    const err = new Error("Rewards upstream response is too large.");
    err.status = 502;
    throw err;
  }
  return text;
}

export async function signRewardsRequest({
  secret,
  method,
  pathAndQuery,
  rawBody = "",
  builderSession = "",
  idempotencyKey = "",
  timestamp = Math.floor(Date.now() / 1000),
  nonce = randomNonceHex(),
} = {}) {
  const canonical = [
    "thyreos-rewards/api/v1",
    REWARDS_APP_ID,
    String(method || "").toUpperCase(),
    pathAndQuery,
    String(timestamp),
    nonce,
    idempotencyKey || "",
    await sha256Hex(builderSession || ""),
    await sha256Hex(rawBody || ""),
  ].join("\n");
  const signature = await hmacSha256Hex(secret, canonical);
  return { timestamp, nonce, signature, canonical };
}

async function proxyRewards({
  env,
  fetchImpl,
  method,
  pathAndQuery,
  rawBody = "",
  builderSession = "",
  idempotencyKey = "",
  timeoutMs = REWARDS_UPSTREAM_TIMEOUT_MS,
}) {
  const resolved = resolveRewardsApiBase(env);
  const base = resolved.base;
  const secret = env.REWARDS_APP_SECRET;
  if (!base) {
    return jsonResponse(503, {
      ok: false,
      enabled: true,
      error: resolved.error || "Rewards API base is not configured.",
    });
  }
  if (!secret) {
    return jsonResponse(503, {
      ok: false,
      enabled: true,
      error: "Rewards signing secret is not configured.",
    });
  }

  const signed = await signRewardsRequest({
    secret,
    method,
    pathAndQuery,
    rawBody,
    builderSession,
    idempotencyKey,
  });
  const headers = {
    accept: "application/json",
    "X-Rewards-App": REWARDS_APP_ID,
    "X-Rewards-Timestamp": String(signed.timestamp),
    "X-Rewards-Nonce": signed.nonce,
    "X-Rewards-Signature": signed.signature,
  };
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    headers["Idempotency-Key"] = idempotencyKey;
  }
  if (builderSession) {
    headers["X-Builder-Session"] = builderSession;
  }

  const controller = new AbortController();
  let timer;
  let expired = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error("Rewards upstream request timed out."));
      controller.abort();
    }, timeoutMs);
  });
  const failure = (kind, status, error) => {
    const timedOut = kind === "timeout";
    const result = jsonResponse(status, {
      ok: false,
      code: timedOut ? "rewards_timeout" : "rewards_unreachable",
      error,
    });
    result.headers.set("X-Thyreos-Rewards-Failure", kind);
    return result;
  };
  let response;
  let text;
  try {
    try {
      response = await Promise.race([
        fetchImpl(base + pathAndQuery, {
          method,
          headers,
          body: method === "GET" ? undefined : rawBody,
          redirect: "manual",
          signal: controller.signal,
        }),
        deadline,
      ]);
    } catch {
      if (expired) return failure("timeout", 504, "Rewards service timed out. Try again in a minute.");
      return failure("unreachable", 502, "Rewards upstream request was redirected or failed.");
    }
    if (isRedirectResponse(response)) {
      return jsonResponse(502, { ok: false, error: "Rewards upstream request was redirected." });
    }
    try {
      text = await Promise.race([readCappedText(response), deadline]);
    } catch (err) {
      controller.abort();
      if (expired) return failure("timeout", 504, "Rewards service timed out. Try again in a minute.");
      if (err.status) return jsonResponse(err.status, { ok: false, error: err.message || "Rewards upstream failed." });
      return failure("unreachable", 502, err.message || "Rewards upstream failed.");
    }
  } finally {
    clearTimeout(timer);
  }
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    return jsonResponse(502, { ok: false, error: "Rewards upstream returned non-JSON." });
  }
  const forwarded = jsonResponse(response.status, body);
  // Only the rewards service's registration limit uses this nested error code.
  if (
    response.status === 429 &&
    method === "POST" &&
    pathAndQuery === "/v1/actions" &&
    body?.error &&
    typeof body.error === "object" &&
    body.error.code === "rate_limited"
  ) {
    const retryAfter = response.headers?.get?.("Retry-After");
    if (retryAfter != null && retryAfter !== "") {
      forwarded.headers.set("Retry-After", retryAfter);
    }
  }
  return forwarded;
}

function incomingIdempotencyKey(request) {
  const key = String(request.headers.get("Idempotency-Key") || "").trim();
  if (!key) {
    const err = new Error("Idempotency-Key is required.");
    err.status = 400;
    err.code = "idempotency_key_required";
    throw err;
  }
  if (!IDEMPOTENCY_RE.test(key)) {
    const err = new Error("Idempotency-Key is invalid.");
    err.status = 400;
    throw err;
  }
  return key;
}

function builderSession(request) {
  return String(request.headers.get("X-Builder-Session") || "").trim();
}

function enforceStampAction(body) {
  return {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    actionType: "stamp",
    sender: body.sender,
    projectId: body.projectId,
    agentId: body.agentId ?? null,
    milestones: Array.isArray(body.milestones) ? body.milestones : [],
    acceptPartial: body.acceptPartial ?? null,
    details: body.details,
  };
}

function enforceSubmission(body) {
  return {
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    tx: body.tx,
  };
}

function enforceEvidence(body) {
  const out = {};
  if (body.agentEvidence) out.agentEvidence = body.agentEvidence;
  if (body.milestoneEvidence) out.milestoneEvidence = body.milestoneEvidence;
  return out;
}

export async function handleRewardsRequest(
  request,
  env = {},
  fetchImpl = globalThis.fetch,
  { timeoutMs = REWARDS_UPSTREAM_TIMEOUT_MS } = {},
) {
  try {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();
    const enabled = rewardsEnabled(env);

    if (method === "GET" && pathname === "/api/rewards/status") {
      return jsonResponse(200, {
        ok: true,
        enabled,
        disclaimer: REWARDS_DISCLAIMER,
      });
    }

    if (!enabled) {
      return jsonResponse(503, {
        ok: false,
        enabled: false,
        code: "rewards_disabled",
        error: "Rewards are disabled.",
      });
    }

    if (method === "GET" && pathname === "/api/rewards/rules") {
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "GET",
        pathAndQuery: "/v1/rules",
      });
    }

    if (method === "GET" && pathname === "/api/rewards/builder") {
      const session = builderSession(request);
      if (!session) {
        return jsonResponse(401, { ok: false, error: "Builder session is required." });
      }
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "GET",
        pathAndQuery: "/v1/builder",
        builderSession: session,
      });
    }

    if (method === "POST" && pathname === "/api/rewards/challenges") {
      const { raw } = await readJsonBody(request);
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "POST",
        pathAndQuery: "/v1/challenges",
        rawBody: raw,
        builderSession: builderSession(request),
        idempotencyKey: incomingIdempotencyKey(request),
      });
    }

    const completeMatch = pathname.match(/^\/api\/rewards\/challenges\/([^/]+)\/complete$/);
    if (method === "POST" && completeMatch) {
      const challengeId = completeMatch[1];
      if (!CHALLENGE_ID_RE.test(challengeId)) {
        return jsonResponse(400, { ok: false, error: "Challenge id is invalid." });
      }
      const { raw } = await readJsonBody(request);
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "POST",
        pathAndQuery: `/v1/challenges/${challengeId}/complete`,
        rawBody: raw,
        builderSession: builderSession(request),
        idempotencyKey: incomingIdempotencyKey(request),
      });
    }

    if (method === "POST" && pathname === "/api/rewards/actions") {
      const session = builderSession(request);
      if (!session) {
        return jsonResponse(401, { ok: false, error: "Builder session is required." });
      }
      const { body } = await readJsonBody(request);
      const enforced = enforceStampAction(body);
      const rawBody = JSON.stringify(enforced);
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "POST",
        pathAndQuery: "/v1/actions",
        rawBody,
        builderSession: session,
        idempotencyKey: incomingIdempotencyKey(request),
      });
    }

    const submissionMatch = pathname.match(/^\/api\/rewards\/actions\/([^/]+)\/submission$/);
    if (method === "POST" && submissionMatch) {
      const actionId = submissionMatch[1];
      if (!ACTION_ID_RE.test(actionId)) {
        return jsonResponse(400, { ok: false, error: "Action id is invalid." });
      }
      const session = builderSession(request);
      if (!session) {
        return jsonResponse(401, { ok: false, error: "Builder session is required." });
      }
      const { body } = await readJsonBody(request);
      const rawBody = JSON.stringify(enforceSubmission(body));
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "POST",
        pathAndQuery: `/v1/actions/${actionId}/submission`,
        rawBody,
        builderSession: session,
        idempotencyKey: incomingIdempotencyKey(request),
      });
    }

    const evidenceMatch = pathname.match(/^\/api\/rewards\/actions\/([^/]+)\/evidence$/);
    if (method === "POST" && evidenceMatch) {
      const actionId = evidenceMatch[1];
      if (!ACTION_ID_RE.test(actionId)) {
        return jsonResponse(400, { ok: false, error: "Action id is invalid." });
      }
      const session = builderSession(request);
      if (!session) {
        return jsonResponse(401, { ok: false, error: "Builder session is required." });
      }
      const { body } = await readJsonBody(request);
      const rawBody = JSON.stringify(enforceEvidence(body));
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "POST",
        pathAndQuery: `/v1/actions/${actionId}/evidence`,
        rawBody,
        builderSession: session,
        idempotencyKey: incomingIdempotencyKey(request),
      });
    }

    const actionMatch = pathname.match(/^\/api\/rewards\/actions\/([^/]+)$/);
    if (method === "GET" && actionMatch) {
      const actionId = actionMatch[1];
      if (!ACTION_ID_RE.test(actionId)) {
        return jsonResponse(400, { ok: false, error: "Action id is invalid." });
      }
      const session = builderSession(request);
      if (!session) {
        return jsonResponse(401, { ok: false, error: "Builder session is required." });
      }
      return proxyRewards({
        timeoutMs,
        env,
        fetchImpl,
        method: "GET",
        pathAndQuery: `/v1/actions/${actionId}`,
        builderSession: session,
      });
    }

    return jsonResponse(404, { ok: false, error: "Not found." });
  } catch (err) {
    if (err.code === "idempotency_key_required") {
      return jsonResponse(400, { ok: false, code: err.code, error: err.message });
    }
    return jsonResponse(err.status || 500, { ok: false, error: err.message || "Rewards relay error." });
  }
}
