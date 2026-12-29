/**
 * Server-to-server HMAC-SHA256 authentication with timestamp window and nonce replay protection.
 * Separate credentials for each app (agent-bv, pos, migration) and a separate operator credential.
 */

import {
  ALLOWED_APPS,
  AUTH_TIMESTAMP_SKEW_SEC,
  IDEMPOTENCY_KEY_RE,
  NONCE_RETENTION_MS,
  REQUEST_NONCE_RE,
} from "./constants.mjs";
import { hmacSha256Hex, sha256Hex, timingSafeEqualHex } from "./crypto.mjs";

export class AuthError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function buildAppCanonicalString({
  app,
  method,
  pathAndQuery,
  timestamp,
  nonce,
  idempotencyKey = "",
  builderSession = "",
  rawBody = "",
}) {
  return [
    "thyreos-rewards/api/v1",
    app,
    String(method).toUpperCase(),
    pathAndQuery,
    String(timestamp),
    nonce,
    idempotencyKey || "",
    sha256Hex(builderSession || ""),
    sha256Hex(rawBody || ""),
  ].join("\n");
}

export function signAppRequest(secret, params) {
  const canonical = buildAppCanonicalString(params);
  return hmacSha256Hex(secret, canonical);
}

export function buildAdminCanonicalString({
  operatorId,
  method,
  pathAndQuery,
  timestamp,
  nonce,
  rawBody = "",
}) {
  return [
    "thyreos-rewards/admin/v1",
    operatorId,
    String(method).toUpperCase(),
    pathAndQuery,
    String(timestamp),
    nonce,
    sha256Hex(rawBody || ""),
  ].join("\n");
}

export function signAdminRequest(secret, params) {
  const canonical = buildAdminCanonicalString(params);
  return hmacSha256Hex(secret, canonical);
}

export function pruneExpiredNonces(nonceMap, nowMs) {
  for (const [k, seenAt] of Object.entries(nonceMap)) {
    if (nowMs - seenAt > NONCE_RETENTION_MS) {
      delete nonceMap[k];
    }
  }
}

export function verifyAppAuth({
  headers,
  method,
  pathAndQuery,
  rawBody,
  appSecrets,
  usedNonces,
  nowMs,
}) {
  const app = headers.get("x-rewards-app") || "";
  if (!ALLOWED_APPS.includes(app)) {
    throw new AuthError(401, "unauthorized", "Missing or invalid X-Rewards-App.");
  }
  const secret = appSecrets?.[app];
  if (!secret || typeof secret !== "string") {
    throw new AuthError(401, "unauthorized", "App authentication is not configured.");
  }

  const tsRaw = headers.get("x-rewards-timestamp") || "";
  if (!/^[0-9]+$/.test(tsRaw)) {
    throw new AuthError(401, "unauthorized", "Missing or invalid X-Rewards-Timestamp.");
  }
  const tsSec = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tsSec) > AUTH_TIMESTAMP_SKEW_SEC) {
    throw new AuthError(401, "timestamp_out_of_range", "Request timestamp differs by more than 300 seconds.");
  }

  const nonce = headers.get("x-rewards-nonce") || "";
  if (!REQUEST_NONCE_RE.test(nonce)) {
    throw new AuthError(401, "unauthorized", "X-Rewards-Nonce must be 32 lowercase hex characters.");
  }

  const idempotencyKey = headers.get("idempotency-key") || "";
  if (method.toUpperCase() === "POST") {
    if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new AuthError(400, "invalid_request", "POST requests require a valid Idempotency-Key.");
    }
  } else if (idempotencyKey && !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    throw new AuthError(400, "invalid_request", "Invalid Idempotency-Key format.");
  }

  const builderSession = headers.get("x-builder-session") || "";
  const providedSig = (headers.get("x-rewards-signature") || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedSig)) {
    throw new AuthError(401, "unauthorized", "Missing or malformed X-Rewards-Signature.");
  }

  const expectedSig = signAppRequest(secret, {
    app,
    method,
    pathAndQuery,
    timestamp: tsRaw,
    nonce,
    idempotencyKey,
    builderSession,
    rawBody,
  });
  if (!timingSafeEqualHex(providedSig, expectedSig)) {
    throw new AuthError(401, "unauthorized", "Invalid X-Rewards-Signature.");
  }

  pruneExpiredNonces(usedNonces, nowMs);
  const nonceKey = `app:${app}:${nonce}`;
  if (usedNonces[nonceKey] !== undefined) {
    throw new AuthError(401, "request_replayed", "Request nonce was already used; retry with a fresh nonce.");
  }
  usedNonces[nonceKey] = nowMs;

  return { app, idempotencyKey, builderSession };
}

export function verifyAdminAuth({
  headers,
  method,
  pathAndQuery,
  rawBody,
  operatorSecrets,
  usedNonces,
  nowMs,
}) {
  if (!operatorSecrets || typeof operatorSecrets !== "object") {
    throw new AuthError(401, "unauthorized", "Operator authentication is not configured.");
  }
  const operatorId = (headers.get("x-rewards-operator") || "").trim();
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(operatorId)) {
    throw new AuthError(401, "unauthorized", "Missing or invalid X-Rewards-Operator.");
  }
  const tsRaw = headers.get("x-rewards-timestamp") || "";
  if (!/^[0-9]+$/.test(tsRaw)) {
    throw new AuthError(401, "unauthorized", "Missing or invalid X-Rewards-Timestamp.");
  }
  const tsSec = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tsSec) > AUTH_TIMESTAMP_SKEW_SEC) {
    throw new AuthError(401, "timestamp_out_of_range", "Request timestamp differs by more than 300 seconds.");
  }
  const nonce = headers.get("x-rewards-nonce") || "";
  if (!REQUEST_NONCE_RE.test(nonce)) {
    throw new AuthError(401, "unauthorized", "X-Rewards-Nonce must be 32 lowercase hex characters.");
  }
  const providedSig = (headers.get("x-rewards-signature") || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedSig)) {
    throw new AuthError(401, "unauthorized", "Missing or malformed X-Rewards-Signature.");
  }
  const operatorSecret = operatorSecrets[operatorId];
  if (!operatorSecret || typeof operatorSecret !== "string") {
    throw new AuthError(401, "unauthorized", "Operator authentication is not configured.");
  }
  const expectedSig = signAdminRequest(operatorSecret, {
    operatorId,
    method,
    pathAndQuery,
    timestamp: tsRaw,
    nonce,
    rawBody,
  });
  if (!timingSafeEqualHex(providedSig, expectedSig)) {
    throw new AuthError(401, "unauthorized", "Invalid operator signature.");
  }
  pruneExpiredNonces(usedNonces, nowMs);
  const nonceKey = `admin:${operatorId}:${nonce}`;
  if (usedNonces[nonceKey] !== undefined) {
    throw new AuthError(401, "request_replayed", "Operator request nonce was already used.");
  }
  usedNonces[nonceKey] = nowMs;

  return { operatorId };
}

export function parseOperatorCredentials(raw, appSecrets = {}) {
  if (!raw || typeof raw !== "string" || raw.length > 5 * 1024) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const appSecretValues = new Set(
    Object.values(appSecrets || {}).filter((value) => typeof value === "string" && value.length > 0),
  );
  const out = {};
  const seenSecrets = new Set();
  for (const [id, secret] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) return {};
    if (typeof secret !== "string" || secret.length < 32 || secret.length > 5 * 1024) return {};
    if (seenSecrets.has(secret) || appSecretValues.has(secret)) return {};
    seenSecrets.add(secret);
    out[id] = secret;
  }
  if (Object.keys(out).length === 0) return {};
  return out;
}
