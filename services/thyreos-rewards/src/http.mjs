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

export function createRewardsHttpHandler({ service, appSecrets, operatorSecret }) {
  async function handleAdmin(request, method, path, pathAndQuery, rawBody, json) {
    await service.enqueue(async () => {
      const state = await service._loadState();
      verifyAdminAuth({
        headers: request.headers,
        method,
        pathAndQuery,
        rawBody,
        operatorSecret,
        usedNonces: state.usedNonces,
        nowMs: service.now(),
      });
      await service._saveState(state);
    });
    const operatorId = request.headers.get("x-rewards-operator").trim();

    if (method === "GET" && path === "/v1/admin/status") {
      return jsonResponse(200, await service.adminGetStatus());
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
            const sess = state.sessions[builderSession];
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
            return { replay: existing, key };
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
              body: result.body,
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
