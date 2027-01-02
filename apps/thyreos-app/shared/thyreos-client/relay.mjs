import { THYREOS_NETWORK } from "./network.mjs";
/**
 * Shared Thyreos testnet relay for Cloudflare Workers.
 * Version 1.4.1. No application-specific logic.
 * Fixed upstreams only. Never accepts a client-chosen host or URL.
 * Never logs or persists seeds or private keys.
 */

import {
  CONNECT_SRC,
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  DEFAULT_MAX_CONCURRENT_SESSIONS_PER_IP,
  DEFAULT_RELAY_FAUCET_RATE_LIMIT,
  DEFAULT_RELAY_RATE_LIMIT,
  DEFAULT_RELAY_RATE_PERIOD_MS,
  DEFAULT_RELAY_SESSION_RATE_LIMIT,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  FAUCET_DRIP_URL,
  MAX_UPSTREAM_RESPONSE_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MAX_WS_QUEUED_MESSAGES,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  SESSION_PATH,
  TESTNET_HTTP_BASE,
  TESTNET_TCP_HOST,
  TESTNET_TCP_PORT,
} from "./version.mjs";
import { nonceForWire } from "./txRecovery.mjs";

const BODY_LIMIT = 64 * 1024;
const LINE_LIMIT = 64 * 1024;
const TCP_TIMEOUT_MS = 15000;
const FORBIDDEN_BODY_FIELDS = ["host", "url", "target", "node"];
const USER_AGENT = "thyreos-shared-relay/1.4.1";
const U128_MAX = 340282366920938463463374607431768211455n;

export {
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  DEFAULT_MAX_CONCURRENT_SESSIONS_PER_IP,
  MAX_UPSTREAM_RESPONSE_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MAX_WS_QUEUED_MESSAGES,
};

export { SESSION_PATH };

export const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src " + CONNECT_SRC + "; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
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

const FAKE_DEV_IP_HASH_SALT = "fake-dev-only-ip-hash-salt";
export const IP_HASH_SALT_MISSING_ERROR = "IP_HASH_SALT is not configured.";

function requestHostname(request) {
  try {
    return new URL(request.url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isLocalOrTestHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".test")
  );
}

function isLocalOrTestRequest(request) {
  const hostname = requestHostname(request);
  if (!hostname) return true;
  return isLocalOrTestHost(hostname);
}

export function clientIp(request) {
  try {
    const hostname = new URL(request.url).hostname.toLowerCase();
    if (isLocalOrTestHost(hostname)) {
      return "local";
    }
  } catch {
    return "local";
  }
  const edge = Boolean(request?.cf && typeof request.cf === "object");
  if (!edge) return "local";
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  return "local";
}

function configuredIpHashSalt(env = {}) {
  return String(env?.IP_HASH_SALT || "").trim();
}

function resolveIpHashSalt(env = {}, request) {
  const configured = configuredIpHashSalt(env);
  if (configured) return configured;
  if (request && isLocalOrTestRequest(request)) return FAKE_DEV_IP_HASH_SALT;
  return "";
}

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isHashedClientKey(value) {
  const key = String(value || "");
  if (!key.startsWith("h:")) return false;
  const hex = key.slice(2);
  return hex.length === 64 && /^[0-9a-f]+$/.test(hex);
}

function ipHashFailure(message, cause) {
  const err = new Error(message);
  err.status = 503;
  if (cause) err.cause = cause;
  return err;
}

export async function hashClientKey(clientKey, env = {}, request) {
  const key = String(clientKey || "local").trim() || "local";
  if (key === "local") return "local";
  if (isHashedClientKey(key)) return key;
  const salt = resolveIpHashSalt(env, request);
  if (!salt) {
    throw ipHashFailure(IP_HASH_SALT_MISSING_ERROR);
  }
  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(salt),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(key));
    return `h:${bytesToHex(new Uint8Array(signature))}`;
  } catch (cause) {
    if (cause && cause.status === 503) throw cause;
    throw ipHashFailure("Client IP hashing failed.", cause);
  }
}

async function scrubStoredLease(entry, env) {
  if (!entry || typeof entry !== "object") return entry;
  const current = typeof entry.clientKey === "string" ? entry.clientKey.trim() : "";
  if (!current || current === "local" || isHashedClientKey(current)) return entry;
  const hashed = await hashClientKey(current, env);
  return { ...entry, clientKey: hashed };
}

function missingIpHashSaltOffLocal(request, env, bucket) {
  if (isLocalOrTestRequest(request)) return false;
  if (configuredIpHashSalt(env)) return false;
  return bucket === "session" || bucket === "faucet";
}

const FAUCET_ADDRESS_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function pruneExpiredFaucetCooldowns(cooldowns, now = Date.now()) {
  for (const [address, drippedAt] of cooldowns) {
    if (now - Number(drippedAt) >= FAUCET_ADDRESS_COOLDOWN_MS) cooldowns.delete(address);
  }
}

function faucetCooldownRetryAfter(cooldowns, address, now = Date.now()) {
  pruneExpiredFaucetCooldowns(cooldowns, now);
  const drippedAt = cooldowns.get(address);
  if (!drippedAt) return 0;
  const remainingMs = FAUCET_ADDRESS_COOLDOWN_MS - (now - Number(drippedAt));
  return remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;
}

function allowRateLimitFallback(request) {
  try {
    const hostname = new URL(request.url).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".test")
    );
  } catch {
    return false;
  }
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveRateLimitConfig(env = {}, fallbackRateLimit, bucket) {
  const periodMs = positiveNumber(
    fallbackRateLimit?.periodMs ?? env.RELAY_RATE_PERIOD_MS,
    DEFAULT_RELAY_RATE_PERIOD_MS,
  );
  if (fallbackRateLimit?.limit != null) {
    return {
      limit: positiveNumber(fallbackRateLimit.limit, DEFAULT_RELAY_RATE_LIMIT),
      periodMs,
    };
  }
  if (bucket === "faucet") {
    return {
      limit: positiveNumber(env.RELAY_FAUCET_RATE_LIMIT, DEFAULT_RELAY_FAUCET_RATE_LIMIT),
      periodMs,
    };
  }
  if (bucket === "session") {
    return {
      limit: positiveNumber(env.RELAY_SESSION_RATE_LIMIT, DEFAULT_RELAY_SESSION_RATE_LIMIT),
      periodMs,
    };
  }
  return {
    limit: positiveNumber(env.RELAY_RATE_LIMIT, DEFAULT_RELAY_RATE_LIMIT),
    periodMs,
  };
}

export function resolveMaxConcurrentSessions(env = {}) {
  return positiveNumber(env.MAX_CONCURRENT_SESSIONS, DEFAULT_MAX_CONCURRENT_SESSIONS);
}

export function resolveMaxConcurrentSessionsPerIp(env = {}) {
  return positiveNumber(env.MAX_CONCURRENT_SESSIONS_PER_IP, DEFAULT_MAX_CONCURRENT_SESSIONS_PER_IP);
}

function leaseExpiresAt(entry) {
  if (typeof entry === "number" && Number.isFinite(entry)) return entry;
  if (entry && typeof entry === "object" && Number.isFinite(Number(entry.expiresAt))) {
    return Number(entry.expiresAt);
  }
  return 0;
}

function leaseClientKey(entry) {
  if (entry && typeof entry === "object" && typeof entry.clientKey === "string" && entry.clientKey) {
    return entry.clientKey;
  }
  return "";
}

function countLeasesForClient(leases, clientKey) {
  const key = String(clientKey || "").trim();
  if (!key) return 0;
  let count = 0;
  for (const entry of leases.values()) {
    if (leaseClientKey(entry) === key) count += 1;
  }
  return count;
}

function pruneExpiredLeases(leases, now = Date.now()) {
  for (const [key, entry] of leases) {
    if (leaseExpiresAt(entry) <= now) leases.delete(key);
  }
}

export function createSessionConcurrencyGate() {
  const active = new Map();
  return {
    tryAcquire(env, id, ttlMs) {
      const now = Date.now();
      pruneExpiredLeases(active, now);
      const max = resolveMaxConcurrentSessions(env);
      if (active.size >= max) return false;
      const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
      active.set(String(id || `${now}-${active.size}`), now + ttl);
      return true;
    },
    release(id) {
      active.delete(String(id));
    },
    size() {
      pruneExpiredLeases(active);
      return active.size;
    },
  };
}

const fallbackSessionLeases = new Map();

function sessionGateJson(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function resolveSessionTtlMs(env = {}, ttlMs) {
  if (Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0) return Number(ttlMs);
  const idle = positiveNumber(env.SESSION_IDLE_TIMEOUT_MS, DEFAULT_SESSION_IDLE_TIMEOUT_MS);
  return idle + 5000;
}

/**
 * Global Durable Object that tracks active Thyreos session leases across isolates.
 * Bind as SESSION_GATE and address with idFromName("global").
 */
export class ThyreosSessionGate {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.leases = new Map();
    this.faucetCooldowns = new Map();
    this.loaded = false;
    this.op = Promise.resolve();
  }

  storageBound() {
    return Boolean(this.ctx?.storage);
  }

  saltConfigured() {
    return Boolean(configuredIpHashSalt(this.env));
  }

  unavailableResponse() {
    return sessionGateJson(503, {
      ok: false,
      error: this.saltConfigured()
        ? "Session gate storage is unavailable."
        : IP_HASH_SALT_MISSING_ERROR,
    });
  }

  async load() {
    if (this.loaded) return;
    if (this.loading) {
      await this.loading;
      return;
    }
    this.loading = (async () => {
      if (!this.storageBound()) {
        this.loaded = true;
        return;
      }
      if (!this.saltConfigured()) {
        // Leave stored legacy leases untouched until a salt is available.
        return;
      }
      try {
        const faucet = await this.ctx.storage.get("faucetCooldowns");
        const nextFaucet = Array.isArray(faucet) ? new Map(faucet) : new Map();
        const stored = await this.ctx.storage.get("leases");
        const nextLeases = Array.isArray(stored) ? new Map(stored) : new Map();
        let scrubbed = false;
        for (const [sessionId, entry] of nextLeases) {
          const next = await scrubStoredLease(entry, this.env);
          if (next !== entry) {
            nextLeases.set(sessionId, next);
            scrubbed = true;
          }
        }
        if (scrubbed) {
          await this.ctx.storage.put("leases", [...nextLeases.entries()]);
        }
        this.leases = nextLeases;
        this.faucetCooldowns = nextFaucet;
        this.loaded = true;
      } catch {
        this.leases = new Map();
        this.faucetCooldowns = new Map();
        this.loaded = false;
      }
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
  }

  async persist() {
    if (!this.loaded) return;
    try {
      if (this.ctx?.storage) {
        await this.ctx.storage.put("leases", [...this.leases.entries()]);
        await this.ctx.storage.put("faucetCooldowns", [...this.faucetCooldowns.entries()]);
      }
    } catch {
      // Persistence is best-effort; the in-memory maps still enforce the caps.
    }
  }

  async fetch(request) {
    let release;
    const previous = this.op;
    this.op = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (!this.loaded && this.ctx && typeof this.ctx.blockConcurrencyWhile === "function") {
        await this.ctx.blockConcurrencyWhile(() => this.load());
      } else {
        await this.load();
      }
      if (this.storageBound() && !this.loaded) {
        return this.unavailableResponse();
      }
      return await this.handleFetch(request);
    } finally {
      release();
    }
  }

  async handleFetch(request) {
    pruneExpiredLeases(this.leases);
    pruneExpiredFaucetCooldowns(this.faucetCooldowns);
    const url = new URL(request.url);
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) body = {};

    if (request.method === "POST" && url.pathname === "/acquire") {
      const sessionId = String(body.sessionId || "").trim();
      if (!sessionId) {
        return sessionGateJson(400, { ok: false, error: "sessionId is required." });
      }
      const maxSessions = positiveNumber(body.maxSessions, DEFAULT_MAX_CONCURRENT_SESSIONS);
      const maxPerIp = positiveNumber(body.maxPerIp, resolveMaxConcurrentSessionsPerIp(this.env));
      let clientKey;
      try {
        clientKey = await hashClientKey(String(body.clientKey || "local").trim() || "local", this.env);
      } catch (err) {
        return sessionGateJson(err.status || 503, {
          ok: false,
          error: err.message || IP_HASH_SALT_MISSING_ERROR,
        });
      }
      const ttlMs = resolveSessionTtlMs(this.env, body.ttlMs);
      if (this.leases.has(sessionId)) {
        return sessionGateJson(200, { ok: true, activeCount: this.leases.size });
      }
      if (this.leases.size >= maxSessions) {
        return sessionGateJson(503, { ok: false, error: "Too many active sessions." });
      }
      if (countLeasesForClient(this.leases, clientKey) >= maxPerIp) {
        return sessionGateJson(429, {
          ok: false,
          error: "Too many active sessions for this IP.",
          code: "too_many_sessions_for_ip",
        });
      }
      this.leases.set(sessionId, { expiresAt: Date.now() + ttlMs, clientKey });
      await this.persist();
      return sessionGateJson(200, { ok: true, activeCount: this.leases.size });
    }

    if (request.method === "POST" && url.pathname === "/release") {
      const sessionId = String(body.sessionId || "").trim();
      if (sessionId) this.leases.delete(sessionId);
      await this.persist();
      return sessionGateJson(200, { ok: true });
    }

    if (request.method === "POST" && url.pathname === "/faucet/reserve") {
      const address = String(body.address || "")
        .trim()
        .toLowerCase()
        .replace(/^0x/, "");
      if (!/^[0-9a-f]{64}$/.test(address)) {
        return sessionGateJson(400, { ok: false, error: "Address must be 64 hex characters." });
      }
      const retryAfter = faucetCooldownRetryAfter(this.faucetCooldowns, address);
      if (retryAfter > 0) {
        return sessionGateJson(429, {
          ok: false,
          error: "This address already received a drip. One drip is allowed every 24 hours.",
          retryAfter,
        });
      }
      this.faucetCooldowns.set(address, Date.now());
      await this.persist();
      return sessionGateJson(200, { ok: true });
    }

    if (request.method === "POST" && url.pathname === "/faucet/release") {
      const address = String(body.address || "")
        .trim()
        .toLowerCase()
        .replace(/^0x/, "");
      if (address) this.faucetCooldowns.delete(address);
      await this.persist();
      return sessionGateJson(200, { ok: true });
    }

    return sessionGateJson(404, { ok: false, error: "Not found." });
  }
}

function sessionGateStub(env) {
  if (!env?.SESSION_GATE || typeof env.SESSION_GATE.idFromName !== "function") return null;
  const id = env.SESSION_GATE.idFromName("global");
  return env.SESSION_GATE.get(id);
}

export async function acquireGlobalSessionSlot(env, sessionId, maxSessions, clientKey, maxPerIp) {
  const id = String(sessionId || "").trim();
  const max = positiveNumber(maxSessions, resolveMaxConcurrentSessions(env || {}));
  const perIp = positiveNumber(maxPerIp, resolveMaxConcurrentSessionsPerIp(env || {}));
  let ip;
  try {
    ip = await hashClientKey(String(clientKey || "local").trim() || "local", env || {});
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: err.message || IP_HASH_SALT_MISSING_ERROR,
      code: "",
    };
  }
  const ttlMs = resolveSessionTtlMs(env || {});
  const stub = sessionGateStub(env);
  if (stub) {
    const response = await stub.fetch("https://thyreos-session-gate/acquire", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id, maxSessions: max, maxPerIp: perIp, clientKey: ip, ttlMs }),
    });
    let body = {};
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    if (response.status === 429 || response.status === 503 || body.ok !== true) {
      return {
        ok: false,
        status: response.status === 429 ? 429 : 503,
        error: body.error || "Too many active sessions.",
        code: body.code || "",
      };
    }
    return { ok: true, activeCount: body.activeCount };
  }

  pruneExpiredLeases(fallbackSessionLeases);
  if (!id) {
    return { ok: false, status: 400, error: "sessionId is required." };
  }
  if (fallbackSessionLeases.has(id)) {
    return { ok: true, activeCount: fallbackSessionLeases.size };
  }
  if (fallbackSessionLeases.size >= max) {
    return { ok: false, status: 503, error: "Too many active sessions." };
  }
  if (countLeasesForClient(fallbackSessionLeases, ip) >= perIp) {
    return {
      ok: false,
      status: 429,
      error: "Too many active sessions for this IP.",
      code: "too_many_sessions_for_ip",
    };
  }
  fallbackSessionLeases.set(id, { expiresAt: Date.now() + ttlMs, clientKey: ip });
  return { ok: true, activeCount: fallbackSessionLeases.size };
}

export function snapshotFallbackSessionLeases() {
  return [...fallbackSessionLeases.entries()].map(([sessionId, entry]) => [
    sessionId,
    entry && typeof entry === "object" ? { ...entry } : entry,
  ]);
}

export async function releaseGlobalSessionSlot(env, sessionId) {
  const id = String(sessionId || "").trim();
  const stub = sessionGateStub(env);
  if (stub) {
    await stub.fetch("https://thyreos-session-gate/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id }),
    });
    return { ok: true };
  }
  if (id) fallbackSessionLeases.delete(id);
  return { ok: true };
}

function createFallbackLimiter({ periodMs, now = () => Date.now() }) {
  const hits = new Map();

  function prune(current) {
    const windowStart = current - periodMs;
    for (const [key, stamps] of hits) {
      const live = stamps.filter((stamp) => stamp > windowStart);
      if (live.length === 0) hits.delete(key);
      else hits.set(key, live);
    }
  }

  return {
    check(key, limit) {
      const current = now();
      prune(current);
      const windowStart = current - periodMs;
      const stamps = (hits.get(key) || []).filter((stamp) => stamp > windowStart);
      if (stamps.length >= limit) {
        hits.set(key, stamps);
        const retryAfter = Math.max(1, Math.ceil((stamps[0] + periodMs - current) / 1000));
        return { success: false, retryAfter };
      }
      stamps.push(current);
      hits.set(key, stamps);
      return { success: true, retryAfter: Math.ceil(periodMs / 1000) };
    },
    size() {
      prune(now());
      return hits.size;
    },
    keys() {
      prune(now());
      return [...hits.keys()];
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

function markNodeUnreachable(err) {
  const out = err instanceof Error ? err : new Error(String(err || "Could not connect to the " + THYREOS_NETWORK.name + " node."));
  out.code = "node_unreachable";
  out.transportCode = "node_unreachable";
  return out;
}

function isTransportDrop(err) {
  return Boolean(err && err.transportCode === "node_connection_dropped");
}

async function openLineSession(socket, timeoutMs) {
  if (socket && socket.opened) {
    try {
      await withTimeout(
        socket.opened,
        timeoutMs,
        "TCP connection to the " + THYREOS_NETWORK.name + " node timed out.",
      );
    } catch (err) {
      // Refused, timed out, unreachable and DNS failures during connect.
      throw markNodeUnreachable(err);
    }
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
 *   now?: () => number,
 * }} [options]
 */
export function createThyreosRelayHandler({
  connectTcp,
  fetchImpl = globalThis.fetch,
  fallbackRateLimit,
  now = () => Date.now(),
} = {}) {
  let fallback = null;
  let fallbackKey = "";
  // Localhost and .test fallback only. Production uses SESSION_GATE.
  const faucetAddressDrips = new Map();

  function localReserveFaucetAddress(address) {
    const current = now();
    const retryAfter = faucetCooldownRetryAfter(faucetAddressDrips, address, current);
    if (retryAfter > 0) return { ok: false, retryAfter };
    faucetAddressDrips.set(address, current);
    return { ok: true };
  }

  function localReleaseFaucetAddress(address) {
    faucetAddressDrips.delete(address);
  }

  async function reserveFaucetAddress(env, request, address) {
    const stub = sessionGateStub(env);
    if (stub) {
      const response = await stub.fetch("https://thyreos-session-gate/faucet/reserve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      });
      let payload = {};
      try {
        payload = await response.json();
      } catch {
        payload = {};
      }
      if (response.status === 200 && payload.ok === true) return { ok: true };
      if (response.status === 429) {
        return {
          ok: false,
          status: 429,
          retryAfter: Number(payload.retryAfter) > 0 ? Number(payload.retryAfter) : 86400,
          error: payload.error || "This address already received a drip. One drip is allowed every 24 hours.",
        };
      }
      return {
        ok: false,
        status: 503,
        error: payload.error || "Faucet cooldown store is unavailable.",
      };
    }
    if (!allowRateLimitFallback(request)) {
      return { ok: false, status: 503, error: "Faucet cooldown store is not configured." };
    }
    const local = localReserveFaucetAddress(address);
    if (!local.ok) {
      return {
        ok: false,
        status: 429,
        retryAfter: local.retryAfter,
        error: "This address already received a drip. One drip is allowed every 24 hours.",
      };
    }
    return { ok: true };
  }

  async function releaseFaucetAddress(env, request, address) {
    const stub = sessionGateStub(env);
    if (stub) {
      await stub.fetch("https://thyreos-session-gate/faucet/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      });
      return;
    }
    if (allowRateLimitFallback(request)) localReleaseFaucetAddress(address);
  }

  function fallbackLimiter(env) {
    const periodMs = resolveRateLimitConfig(env, fallbackRateLimit).periodMs;
    const key = String(periodMs);
    if (!fallback || fallbackKey !== key) {
      fallback = createFallbackLimiter({ periodMs, now });
      fallbackKey = key;
    }
    return fallback;
  }

  async function checkRateLimit(request, env, bucket) {
    if (missingIpHashSaltOffLocal(request, env || {}, bucket)) {
      return jsonResponse(503, { ok: false, error: IP_HASH_SALT_MISSING_ERROR });
    }
    const ip = clientIp(request);
    let rateIp = ip;
    if (ip !== "local") {
      try {
        rateIp = await hashClientKey(ip, env || {}, request);
      } catch (err) {
        return jsonResponse(err.status || 503, {
          ok: false,
          error: err.message || "Client IP hashing failed.",
        });
      }
    }
    const key = `${rateIp}:${bucket}`;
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
        const reserved = await reserveFaucetAddress(env, request, address);
        if (!reserved.ok) {
          if (reserved.status === 429) {
            return jsonResponse(
              429,
              {
                ok: false,
                error: reserved.error,
              },
              { "Retry-After": String(reserved.retryAfter || 86400) },
            );
          }
          return jsonResponse(reserved.status || 503, {
            ok: false,
            error: reserved.error || "Faucet cooldown store is not configured.",
          });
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
          await releaseFaucetAddress(env, request, address);
          return jsonResponse(err.status || 502, {
            ok: false,
            error: err.message || "Faucet request failed.",
          });
        }
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          await releaseFaucetAddress(env, request, address);
          return jsonResponse(502, { ok: false, error: "Faucet returned a non-JSON response." });
        }
        const completedDrip =
          upstream.status >= 200 && upstream.status < 300 && parsed?.ok !== false;
        if (!completedDrip) {
          await releaseFaucetAddress(env, request, address);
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
  handleApiRequest.fallbackKeys = () => (fallback ? fallback.keys() : []);
  return handleApiRequest;
}
