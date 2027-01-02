/**
 * GET-only Agent BV stamp-store Worker handler.
 * Serves the v2 stamp KV layout (binding AGENTBV_STAMP_STORE) read-only and
 * publishes the attestor VERIFY (public) key at /.well-known/agentbv-attestor.json.
 * There is no HTTP write path. Uploads happen only through the operator script.
 * Testnet only.
 */

import {
  KV_LAYOUT_KEY,
  KV_DENYLIST_KEY,
  KV_FP_PREFIX,
  KV_BOT_PREFIX,
  KV_ADDR_PREFIX,
  KV_LAYOUT_VERSION,
  KV_LAYOUT_ID,
  recordIsDenied,
  recordFingerprints,
} from "../../src/stampStore.mjs";
import { assertVerifyOnly } from "../../src/botIdentity.mjs";
import { ATTESTOR_KEY_PATH, buildAttestorKeyDocument } from "./attestorKey.mjs";

export const CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";
export const EXPORT_DEFAULT_LIMIT = 100;
export const EXPORT_MAX_LIMIT = 500;

const HEX64 = /^[0-9a-f]{64}$/;
const BOT_ID = /^[A-Za-z0-9._:@+-]{1,128}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,64}$/;

class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD",
    "Access-Control-Allow-Headers": "If-None-Match",
    "Access-Control-Expose-Headers": "ETag",
  };
}

function jsonResponse(status, body, { method = "GET", etag = null, cache = "no-store", extra = {} } = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cache,
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(),
    ...extra,
  };
  if (etag) headers.ETag = etag;
  const text = JSON.stringify(body);
  return new Response(method === "HEAD" ? null : text, { status, headers });
}

function errorResponse(status, code, method, extra = {}) {
  return jsonResponse(status, { error: code }, { method, extra });
}

function etagMatches(request, etag) {
  const header = request.headers.get("If-None-Match");
  if (!header || !etag) return false;
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((part) => part === etag || part === "*");
}

// Strong ETag from the exact UTF-8 response body. The layout generation does
// not cover every record change (renewal, revocation, denial), so it is not used.
async function cachedJson(request, method, body) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const etag = '"' + hash + '"';
  if (etagMatches(request, etag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": CACHE_CONTROL, ...corsHeaders() },
    });
  }
  return new Response(method === "HEAD" ? null : bytes, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders(),
      ETag: etag,
    },
  });
}

function parseJson(raw, what) {
  if (raw == null || raw === "") throw new StoreError("stamp_store_unconfigured", `${what} is missing.`);
  try {
    const parsed = JSON.parse(raw);
    assertVerifyOnly(parsed);
    return parsed;
  } catch {
    throw new StoreError("stamp_store_unreadable", `${what} is unreadable.`);
  }
}

/**
 * Load and validate the layout marker and denylist. Fails closed.
 */
async function loadLayout(kv) {
  if (!kv || typeof kv.get !== "function") {
    throw new StoreError("stamp_store_unconfigured", "AGENTBV_STAMP_STORE is not bound.");
  }
  let markerRaw;
  let denylistRaw;
  try {
    [markerRaw, denylistRaw] = await Promise.all([kv.get(KV_LAYOUT_KEY), kv.get(KV_DENYLIST_KEY)]);
  } catch {
    throw new StoreError("stamp_store_unreadable", "KV read failed.");
  }
  if (markerRaw == null) throw new StoreError("stamp_store_unconfigured", "Layout marker is missing.");
  const layout = parseJson(markerRaw, "Layout marker");
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) {
    throw new StoreError("stamp_store_unreadable", "Layout marker is invalid.");
  }
  if (layout.version !== KV_LAYOUT_VERSION || layout.layout !== KV_LAYOUT_ID) {
    throw new StoreError("stamp_store_unreadable", "Only the v2 layout is served.");
  }
  if (typeof layout.generation !== "string" || !HEX64.test(layout.generation)) {
    throw new StoreError("stamp_store_unreadable", "Layout generation is invalid.");
  }
  for (const field of ["fingerprints", "botIds", "addresses"]) {
    if (!Array.isArray(layout[field])) throw new StoreError("stamp_store_unreadable", "Layout lists are missing.");
  }
  if (
    !layout.fingerprints.every((v) => typeof v === "string" && HEX64.test(v)) ||
    !layout.addresses.every((v) => typeof v === "string" && HEX64.test(v)) ||
    !layout.botIds.every((v) => typeof v === "string" && v.length > 0)
  ) {
    throw new StoreError("stamp_store_unreadable", "Layout lists are invalid.");
  }
  if (Number(layout.recordCount) !== layout.fingerprints.length || Number(layout.addressCount) !== layout.addresses.length) {
    throw new StoreError("stamp_store_unreadable", "Layout counts are inconsistent.");
  }
  const denylistEnvelope = parseJson(denylistRaw, "Denylist");
  if (
    !denylistEnvelope ||
    typeof denylistEnvelope !== "object" ||
    denylistEnvelope.version !== KV_LAYOUT_VERSION ||
    denylistEnvelope.layout !== KV_LAYOUT_ID ||
    denylistEnvelope.generation !== layout.generation ||
    !Array.isArray(denylistEnvelope.denylist) ||
    !denylistEnvelope.denylist.every((v) => typeof v === "string" && HEX64.test(v)) ||
    Number(denylistEnvelope.denylistCount) !== denylistEnvelope.denylist.length ||
    !Array.isArray(layout.denylist) ||
    JSON.stringify([...layout.denylist].sort()) !== JSON.stringify([...denylistEnvelope.denylist].sort())
  ) {
    throw new StoreError("stamp_store_unreadable", "Denylist is inconsistent.");
  }
  return { layout, denylist: [...denylistEnvelope.denylist].sort(), denylistEnvelope };
}

async function readEnvelope(kv, key, layout, check) {
  let raw;
  try {
    raw = await kv.get(key);
  } catch {
    throw new StoreError("stamp_store_unreadable", "KV read failed.");
  }
  if (raw == null) return null;
  const envelope = parseJson(raw, "Stamp entry");
  if (
    !envelope ||
    typeof envelope !== "object" ||
    envelope.version !== layout.version ||
    envelope.layout !== layout.layout ||
    envelope.generation !== layout.generation ||
    !envelope.record ||
    typeof envelope.record !== "object"
  ) {
    throw new StoreError("stamp_store_unreadable", "Stamp entry does not match the layout.");
  }
  check(envelope);
  return envelope;
}

function flagSet(value) {
  return value === true || value === 1 || value === "1";
}

/**
 * Status computed as docs/agent_bv_bot_registration.md describes:
 * denied flags, revoked flags, denylist fingerprints (current, decoded, and
 * historical), and the validity window issuedAt <= now < expiresAt.
 */
export function computeStatus(record, denylist, now) {
  const stamp = record?.stamp && typeof record.stamp === "object" ? record.stamp : {};
  const revoked = flagSet(record?.revoked) || flagSet(stamp.revoked);
  const deniedFlag =
    Number(stamp.denied) === 1 || flagSet(record?.denied) || revoked;
  const deniedSet = new Set(denylist);
  const denylisted = [...recordFingerprints(record)].some((fp) => deniedSet.has(fp));
  const issuedAt = Number(stamp.issuedAt);
  const expiresAt = Number(stamp.expiresAt);
  const windowValid =
    Number.isFinite(issuedAt) && Number.isFinite(expiresAt) && issuedAt <= now && now < expiresAt;
  const notYetValid = Number.isFinite(issuedAt) && now < issuedAt;
  const expired = !windowValid;
  const denied = deniedFlag || denylisted;
  let status = "active";
  if (denied) status = revoked && !denylisted && Number(stamp.denied) !== 1 && !flagSet(record?.denied) ? "revoked" : "denied";
  else if (expired) status = notYetValid ? "not_yet_valid" : "expired";
  return {
    status,
    active: status === "active",
    denied,
    revoked,
    denylisted,
    expired,
    issuedAt: Number.isFinite(issuedAt) ? issuedAt : null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

function parseExportQuery(url) {
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (key !== "limit" && key !== "cursor") return null;
  }
  if (params.getAll("limit").length > 1 || params.getAll("cursor").length > 1) return null;
  let limit = EXPORT_DEFAULT_LIMIT;
  if (params.has("limit")) {
    const raw = params.get("limit");
    if (!/^[1-9][0-9]{0,3}$/.test(raw)) return null;
    limit = Number(raw);
    if (limit > EXPORT_MAX_LIMIT) return null;
  }
  let offset = 0;
  let cursorGeneration = null;
  if (params.has("cursor")) {
    const raw = params.get("cursor");
    if (!CURSOR.test(raw)) return null;
    let decoded;
    try {
      decoded = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    } catch {
      return null;
    }
    const match = /^([0-9]{1,9}):([0-9a-f]{16})$/.exec(decoded);
    if (!match) return null;
    offset = Number(match[1]);
    cursorGeneration = match[2];
  }
  return { limit, offset, cursorGeneration };
}

function encodeCursor(offset, generation) {
  return btoa(`${offset}:${generation.slice(0, 16)}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function handleExport(request, kv, method, url) {
  const query = parseExportQuery(url);
  if (!query) return errorResponse(400, "bad_request", method);
  const { layout, denylist } = await loadLayout(kv);
  if (query.cursorGeneration && query.cursorGeneration !== layout.generation.slice(0, 16)) {
    return errorResponse(409, "generation_changed", method);
  }
  if (query.offset > layout.fingerprints.length) return errorResponse(400, "bad_request", method);
  const fingerprints = [...layout.fingerprints].sort();
  const page = fingerprints.slice(query.offset, query.offset + query.limit);
  const records = [];
  for (const fp of page) {
    const envelope = await readEnvelope(kv, `${KV_FP_PREFIX}${fp}`, layout, (env) => {
      if (env.fingerprintHash !== fp || env.record.fingerprintHash !== fp) {
        throw new StoreError("stamp_store_unreadable", "Fingerprint entry mismatch.");
      }
    });
    if (!envelope) throw new StoreError("stamp_store_unreadable", "Listed fingerprint has no record.");
    records.push(envelope.record);
  }
  const nextOffset = query.offset + page.length;
  const nextCursor = nextOffset < fingerprints.length ? encodeCursor(nextOffset, layout.generation) : null;
  const body = {
    version: 2,
    generation: layout.generation,
    records,
    denylist,
    recordCount: layout.fingerprints.length,
    nextCursor,
  };
  return cachedJson(request, method, body);
}

async function handleDenylist(request, kv, method, url) {
  if ([...url.searchParams.keys()].length > 0) return errorResponse(400, "bad_request", method);
  const { layout, denylist } = await loadLayout(kv);
  const body = { version: 2, generation: layout.generation, denylist, denylistCount: denylist.length };
  return cachedJson(request, method, body);
}

async function handleLookup(request, kv, method, url, kind, id) {
  if ([...url.searchParams.keys()].length > 0) return errorResponse(400, "bad_request", method);
  const { layout, denylist } = await loadLayout(kv);
  let key;
  let listed;
  let check;
  if (kind === "addr") {
    key = `${KV_ADDR_PREFIX}${id}`;
    listed = layout.addresses.includes(id);
    check = (env) => {
      if (env.address !== id) throw new StoreError("stamp_store_unreadable", "Address entry mismatch.");
    };
  } else if (kind === "bot") {
    key = `${KV_BOT_PREFIX}${id}`;
    listed = layout.botIds.includes(id);
    check = (env) => {
      if (env.botId !== id || env.record.botId !== id) {
        throw new StoreError("stamp_store_unreadable", "Bot entry mismatch.");
      }
    };
  } else {
    key = `${KV_FP_PREFIX}${id}`;
    listed = layout.fingerprints.includes(id);
    check = (env) => {
      if (env.fingerprintHash !== id || env.record.fingerprintHash !== id) {
        throw new StoreError("stamp_store_unreadable", "Fingerprint entry mismatch.");
      }
    };
  }
  const envelope = await readEnvelope(kv, key, layout, check);
  if (listed && !envelope) throw new StoreError("stamp_store_unreadable", "Listed key has no entry.");
  if (!listed && envelope) throw new StoreError("stamp_store_unreadable", "Unlisted key has an entry.");
  if (!envelope) return errorResponse(404, "not_found", method);
  const now = Math.floor(Date.now() / 1000);
  const status = computeStatus(envelope.record, denylist, now);
  if (kind === "addr") {
    status.addressRole = envelope.addressRole ?? null;
  }
  const body = { version: 2, generation: layout.generation, envelope, status };
  return cachedJson(request, method, body);
}

async function handleAttestorKey(request, env, method, url) {
  if ([...url.searchParams.keys()].length > 0) return errorResponse(400, "bad_request", method);
  const built = buildAttestorKeyDocument(env?.ATTESTOR_VK_B64);
  if (!built.ok) return errorResponse(503, "not_provisioned", method);
  return cachedJson(request, method, built.document);
}

export async function handleRequest(request, env = {}) {
  const method = request.method;
  const url = new URL(request.url);
  let path = url.pathname;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);

  if (method !== "GET" && method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", method, { Allow: "GET, HEAD" });
  }

  try {
    if (path === ATTESTOR_KEY_PATH) return await handleAttestorKey(request, env, method, url);
    const kv = env?.AGENTBV_STAMP_STORE;
    if (path === "/v2/export") return await handleExport(request, kv, method, url);
    if (path === "/v2/denylist") return await handleDenylist(request, kv, method, url);
    const lookup = /^\/v2\/(addr|bot|fp)\/([^/]*)$/.exec(path);
    if (lookup) {
      const kind = lookup[1];
      let id = lookup[2];
      if (kind === "bot") {
        try {
          id = decodeURIComponent(id);
        } catch {
          return errorResponse(400, "bad_request", method);
        }
        if (!BOT_ID.test(id)) return errorResponse(400, "bad_request", method);
      } else {
        // Addresses and fingerprints are lowercase 64-hex, as stored.
        if (!HEX64.test(id)) return errorResponse(400, "bad_request", method);
      }
      return await handleLookup(request, kv, method, url, kind, id);
    }
    if (path === "/" || path === "/healthz") {
      if ([...url.searchParams.keys()].length > 0) return errorResponse(400, "bad_request", method);
      return jsonResponse(200, { ok: true, service: "agentbv-stamp-store", readOnly: true }, { method });
    }
    return errorResponse(404, "not_found", method);
  } catch (err) {
    if (err instanceof StoreError) {
      return errorResponse(503, err.code, method);
    }
    return errorResponse(503, "stamp_store_unreadable", method);
  }
}

