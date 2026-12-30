/**
 * HTTP/JSON router for the Thyreos testnet rewards payout service.
 * Implements /workspace/plans/thyreos-rewards-api.md plus /v1/admin/* operator routes.
 * No browser CORS. Cache-Control: no-store on every response.
 */

import { AuthError, verifyAdminAuth, verifyAppAuth } from "./auth.mjs";
import { MAX_BODY_BYTES } from "./constants.mjs";
import { canonicalJson, sha256Hex } from "./crypto.mjs";
import { ApiError } from "./ledger.mjs";

const SECURITY_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
});

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, ...extraHeaders },
  });
}

function errorResponse(err) {
  if (err instanceof ApiError) {
    const payload = {
      error: {
        code: err.code,
        message: err.message,
        retryable: Boolean(err.retryable),
      },
    };
    if (err.details !== undefined) payload.error.details = err.details;
    const headers = err.code === "request_in_progress" ? { "retry-after": "2" } : {};
    if (Number.isInteger(err.retryAfterSeconds) && err.retryAfterSeconds > 0) {
      headers["retry-after"] = String(err.retryAfterSeconds);
    }
    return jsonResponse(err.status, payload, headers);
  }
  if (err instanceof AuthError) {
    const payload = {
      error: {
        code: err.code,
        message: err.message,
        retryable: err.code === "request_replayed",
      },
    };
    if (err.details !== undefined) payload.error.details = err.details;
    return jsonResponse(err.status, payload);
  }
  return jsonResponse(500, {
    error: {
      code: "internal_error",
      message: "Unexpected internal error.",
      retryable: true,
    },
  });
}

async function readBoundedBody(request) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return { rawBody: "", json: null };
  }
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("application/json")) {
    throw new ApiError(415, "unsupported_media_type", "POST requests must use Content-Type: application/json.");
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, "payload_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes.`);
  }
  const rawBody = new TextDecoder("utf-8").decode(buf);
  let json;
  try {
    json = rawBody.length > 0 ? JSON.parse(rawBody) : {};
  } catch {
    throw new ApiError(400, "invalid_request", "Malformed JSON request body.");
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object.");
  }
  return { rawBody, json };
}


async function sessionWrapKey(secret) {
  const material = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`thyreos-rewards/session-wrap/v1\n${secret}`),
  );
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function bytesToB64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function sealSessionToken(body, secret) {
  if (!body || typeof body !== "object" || typeof body.sessionToken !== "string") return body;
  const key = await sessionWrapKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(body.sessionToken));
  const copy = { ...body };
  delete copy.sessionToken;
  copy.sealedSessionToken = `${bytesToB64(iv)}.${bytesToB64(new Uint8Array(cipher))}`;
  return copy;
}

async function unsealSessionToken(body, secret) {
  if (!body || typeof body !== "object" || typeof body.sealedSessionToken !== "string") return body;
  const [ivB64, cipherB64] = body.sealedSessionToken.split(".");
  const key = await sessionWrapKey(secret);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64ToBytes(ivB64) },
    key,
    b64ToBytes(cipherB64),
  );
  const copy = { ...body };
  delete copy.sealedSessionToken;
  copy.sessionToken = new TextDecoder().decode(plain);
  return copy;
}


function parseFlaggedExpiryPaging(pathAndQuery) {
  const qIndex = pathAndQuery.indexOf("?");
  if (qIndex === -1) return { offset: 0, limit: 100, includeNextCursor: false };
  const params = new URLSearchParams(pathAndQuery.slice(qIndex + 1));
  const allowed = new Set(["limit", "cursor"]);
  for (const key of params.keys()) {
    if (!allowed.has(key)) {
      throw new ApiError(400, "invalid_request", "Unknown query parameter " + key + ".");
    }
  }
  if (params.getAll("limit").length > 1 || params.getAll("cursor").length > 1) {
    throw new ApiError(400, "invalid_request", "limit and cursor may be sent only once.");
  }
  let limit = 100;
  if (params.has("limit")) {
    const raw = params.get("limit");
    if (!/^[1-9][0-9]{0,2}$/.test(raw) || Number(raw) > 100) {
      throw new ApiError(400, "invalid_request", "limit must be an integer from 1 to 100.");
    }
    limit = Number(raw);
  }
  let offset = 0;
  if (params.has("cursor")) {
    const raw = params.get("cursor");
    if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) {
      throw new ApiError(400, "invalid_request", "cursor must be a non-negative integer offset.");
    }
    offset = Number(raw);
  }
  return { offset, limit, includeNextCursor: true };
}

export function createRewardsHttpHandler({ service, appSecrets, operatorSecrets }) {
  async function handleAdmin(request, method, path, pathAndQuery, rawBody, json) {
    await service.enqueue(async () => {
      const state = await service._loadState();
      verifyAdminAuth({
        headers: request.headers,
        method,
        pathAndQuery,
        rawBody,
        operatorSecrets,
        usedNonces: state.usedNonces,
        nowMs: service.now(),
      });
      await service._saveState(state);
    });
    const operatorId = request.headers.get("x-rewards-operator").trim();

    if (method === "GET" && path === "/v1/admin/status") {
      return jsonResponse(200, await service.adminGetStatus(parseFlaggedExpiryPaging(pathAndQuery)));
    }
    if (method === "POST" && path === "/v1/admin/pause") {
      return jsonResponse(200, await service.adminSetPause({ operatorId, body: json }));
    }
    if (method === "POST" && path === "/v1/admin/season") {
      return jsonResponse(200, await service.adminUpdateSeasonAndPool({ operatorId, body: json }));
    }
    if (method === "POST" && path === "/v1/admin/pool/withdrawal-check") {
      return jsonResponse(200, await service.adminCheckWithdrawal({ body: json }));
    }
    if (method === "POST" && path === "/v1/admin/apps") {
      return jsonResponse(200, await service.adminSetAppEnabled({ operatorId, body: json }));
    }
    if (method === "POST" && path === "/v1/admin/builders") {
      return jsonResponse(200, await service.adminProvisionBuilder({ operatorId, body: json }));
    }
    if (method === "POST" && path === "/v1/admin/attestations") {
      return jsonResponse(200, await service.adminSetAttestation({ operatorId, body: json }));
    }
    if (method === "GET" && path === "/v1/admin/reviews") {
      return jsonResponse(200, await service.adminListReviews());
    }
    const revMatch = path.match(/^\/v1\/admin\/reviews\/([A-Za-z0-9._:-]+)$/);
    if (method === "POST" && revMatch) {
      return jsonResponse(
        200,
        await service.adminReviewDecision({
          operatorId,
          rewardId: revMatch[1],
          body: json,
        }),
      );
    }
    if (method === "POST" && path === "/v1/admin/tick") {
      return jsonResponse(200, await service.tick());
    }
    const recoverMatch = path.match(/^\/v1\/admin\/batches\/([A-Za-z0-9._:-]+)\/recover$/);
    if (method === "POST" && recoverMatch) {
      return jsonResponse(
        200,
        await service.adminRecoverBatch({
          operatorId,
          batchId: recoverMatch[1],
          body: json,
        }),
      );
    }
    throw new ApiError(404, "not_found", "Admin route not found.");
  }

  return async function handleRequest(request) {
    try {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const path = url.pathname;
      const pathAndQuery = url.pathname + url.search;

      if (method !== "GET" && method !== "POST") {
        throw new ApiError(400, "invalid_request", "Only GET and POST are supported.");
      }

      const { rawBody, json } = await readBoundedBody(request);

      if (path.startsWith("/v1/admin/")) {
        return await handleAdmin(request, method, path, pathAndQuery, rawBody, json);
      }

      // Authenticate app caller & check nonce replay atomically
      const auth = await service.enqueue(async () => {
        const state = await service._loadState();
        const verified = verifyAppAuth({
          headers: request.headers,
          method,
          pathAndQuery,
          rawBody,
          appSecrets,
          usedNonces: state.usedNonces,
          nowMs: service.now(),
        });
        await service._saveState(state);
        return verified;
      });

      const { app, idempotencyKey, builderSession } = auth;

      // GET routes (no idempotency key storage)
      if (method === "GET" && path === "/v1/rules") {
        return jsonResponse(200, await service.getRules());
      }
      if (method === "GET" && path === "/v1/builder") {
        return jsonResponse(200, await service.getBuilder({ app, sessionToken: builderSession }));
      }
      const getActMatch = path.match(/^\/v1\/actions\/([A-Za-z0-9._:-]+)$/);
      if (method === "GET" && getActMatch) {
        return jsonResponse(
          200,
          await service.getAction({
            app,
            sessionToken: builderSession,
            actionId: getActMatch[1],
          }),
        );
      }

      // POST routes with idempotency
      if (method === "POST") {
        const contentHash = sha256Hex(canonicalJson(json));
        const idemScope = await service.enqueue(async () => {
          const state = await service._loadState();
          let builderScope = "_app";
          if (builderSession) {
            const sess = state.sessions[sha256Hex(builderSession)];
            if (sess && sess.app === app) builderScope = sess.builderId;
          }
          const key = `${app}:${builderScope}:${idempotencyKey}`;
          const existing = state.idempotency[key];
          if (existing) {
            if (
              existing.method !== method ||
              existing.path !== path ||
              existing.contentHash !== contentHash
            ) {
              throw new ApiError(
                409,
                "idempotency_conflict",
                "Idempotency-Key was already used with a different request.",
              );
            }
            const replayBody = await unsealSessionToken(existing.body, appSecrets[app]);
            return { replay: { ...existing, body: replayBody }, key };
          }
          if (service._inFlightIdem.has(key)) {
            throw new ApiError(
              409,
              "request_in_progress",
              "An identical idempotent request is currently in progress.",
              { retryable: true },
            );
          }
          service._inFlightIdem.add(key);
          return { replay: null, key };
        });

        if (idemScope.replay) {
          return jsonResponse(idemScope.replay.status, idemScope.replay.body, {
            "idempotency-replayed": "true",
          });
        }

        try {
          let result;
          const chCompleteMatch = path.match(/^\/v1\/challenges\/([A-Za-z0-9._:-]+)\/complete$/);
          const subMatch = path.match(/^\/v1\/actions\/([A-Za-z0-9._:-]+)\/submission$/);
          const evMatch = path.match(/^\/v1\/actions\/([A-Za-z0-9._:-]+)\/evidence$/);
          const appMatch = path.match(/^\/v1\/actions\/([A-Za-z0-9._:-]+)\/appeal$/);

          if (path === "/v1/challenges") {
            result = await service.createChallenge({ app, sessionToken: builderSession, body: json });
          } else if (chCompleteMatch) {
            result = await service.completeChallenge({
              app,
              sessionToken: builderSession,
              challengeId: chCompleteMatch[1],
              body: json,
            });
          } else if (path === "/v1/actions") {
            result = await service.registerAction({ app, sessionToken: builderSession, body: json });
          } else if (subMatch) {
            result = await service.submitTransaction({
              app,
              sessionToken: builderSession,
              actionId: subMatch[1],
              body: json,
            });
          } else if (evMatch) {
            result = await service.submitEvidence({
              app,
              sessionToken: builderSession,
              actionId: evMatch[1],
              body: json,
            });
          } else if (appMatch) {
            result = await service.appealReward({
              app,
              sessionToken: builderSession,
              actionId: appMatch[1],
              body: json,
            });
          } else {
            throw new ApiError(404, "not_found", "Route not found.");
          }

          // Persist successful idempotency record
          await service.enqueue(async () => {
            const state = await service._loadState();
            state.idempotency[idemScope.key] = {
              method,
              path,
              contentHash,
              status: result.status,
              body: await sealSessionToken(result.body, appSecrets[app]),
              createdAt: new Date(service.now()).toISOString(),
            };
            await service._saveState(state);
          });

          return jsonResponse(result.status, result.body);
        } finally {
          service._inFlightIdem.delete(idemScope.key);
        }
      }

      throw new ApiError(404, "not_found", "Route not found.");
    } catch (err) {
      return errorResponse(err);
    }
  };
}
