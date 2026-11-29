// Phase 1 HTTP surface for the relayer edge Worker.
// Base Sepolia test-only. No Phase 2 route. No arbitrator override.
// OPTIONS on every route below returns 204 with CORS headers and is not proxied.

import {
  CHAIN_ID_NUMBER,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  ESCROW,
  PENDING_DISPUTE_CAP,
  PENDING_DISPUTE_HARD_RULE,
  PHASE1_BINDING_ERROR_CODES,
  REGISTRY,
  VAULT,
  WORKER_ERROR_CODES,
  Phase1BindingError,
} from "./bindingConfig.mjs";
import { lookupAgents, readChainWallets, resolveRpcUrl, resolveSubgraphUrl } from "./bindingChain.mjs";
import {
  assertBotId,
  assertChainId,
  assertDisputeKind,
  assertEpochLengthSeconds,
  assertVersion,
  checkWalletMatchGate,
  computeEpochIndex,
  deriveVersionedBotId,
  parseChecksumAddress,
  parseUint256,
  sameAddress,
  verifyBindingSignature,
} from "./bindingCore.mjs";
import { openPendingDisputeWindow, readPendingDisputeWindow } from "./bindingStore.mjs";

const PAGES_ORIGIN = "https://agent-bv.pages.dev";
const MAX_BODY_BYTES = 16 * 1024;
const OVERRIDE_KEYS = new Set([
  "arbitrator",
  "arbitratoroverride",
  "override",
  "force",
  "secondwindow",
  "discretion",
]);

const STATUS = {
  WRONG_CHAIN: 400,
  UNPINNED_REGISTRY: 400,
  VERSION_OUT_OF_RANGE: 400,
  AGENT_ID_OUT_OF_RANGE: 400,
  RETIRED_ESCROW: 400,
  UNKNOWN_ESCROW: 400,
  WRONG_VAULT: 400,
  BOT_ID_MISMATCH: 400,
  ZERO_AGENT_WALLET: 400,
  INVALID_VALIDITY_WINDOW: 400,
  EXPIRED: 400,
  SIGNER_MISMATCH: 400,
  BAD_SIGNATURE: 400,
  MISSING_OR_ZERO_WALLET: 400,
  AGENT_VAULT_MISMATCH: 400,
  CONNECTED_WALLET_MISMATCH: 400,
  EPOCH_LENGTH_OUT_OF_RANGE: 400,
  INVALID_TIMESTAMP: 400,
  INVALID_DISPUTE_KIND: 400,
  INVALID_ADDRESS: 400,
  INVALID_BOT_ID: 400,
  SUBGRAPH_UNCONFIGURED: 503,
  RPC_UNCONFIGURED: 503,
  UPSTREAM_UNAVAILABLE: 502,
  D1_UNCONFIGURED: 503,
  PENDING_DISPUTE_CAP: 409,
  NO_ARBITRATOR_OVERRIDE: 403,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
};

export const BINDING_HTTP_CONTRACT = {
  phase: 1,
  testOnly: true,
  chainId: CHAIN_ID_NUMBER,
  cors: {
    preflightStatus: 204,
    allowOrigin: PAGES_ORIGIN,
    allowHeaders: "content-type",
    vary: "Origin",
    maxAge: "600",
  },
  routes: [
    {
      path: "/v1/binding/lookup",
      methods: ["GET", "OPTIONS"],
      query: ["agentWallet", "agentId", "version", "chainId"],
    },
    {
      path: "/v1/binding/verify",
      methods: ["POST", "OPTIONS"],
    },
    {
      path: "/v1/binding/pending-dispute",
      methods: ["GET", "POST", "OPTIONS"],
    },
  ],
  errorCodes: [...PHASE1_BINDING_ERROR_CODES, ...WORKER_ERROR_CODES],
};

/**
 * @param {string} pathname
 */
export function bindingRoute(pathname) {
  return BINDING_HTTP_CONTRACT.routes.find((route) => route.path === pathname) || null;
}

/**
 * @param {Request} request
 * @param {string[]} methods
 */
function corsHeaders(request, methods) {
  const headers = new Headers();
  headers.set("access-control-allow-headers", "content-type");
  headers.set("access-control-allow-methods", methods.join(","));
  headers.set("access-control-max-age", "600");
  headers.set("vary", "Origin");
  headers.set("cache-control", "no-store");
  const origin = request.headers.get("origin");
  if (origin && origin.replace(/\/$/, "") === PAGES_ORIGIN) {
    headers.set("access-control-allow-origin", origin);
  }
  return headers;
}

/**
 * @param {Request} request
 * @param {string[]} methods
 * @param {number} status
 * @param {Record<string, unknown> | null} body
 */
function respond(request, methods, status, body) {
  const headers = corsHeaders(request, methods);
  if (body == null) return new Response(null, { status, headers });
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * @param {Request} request
 * @param {string[]} methods
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 */
function fail(request, methods, code, message, extra = {}) {
  const status = /** @type {number} */ (STATUS[/** @type {keyof typeof STATUS} */ (code)] || 400);
  return respond(request, methods, status, { ok: false, code, message, ...extra });
}

/**
 * @param {unknown} error
 * @param {Request} request
 * @param {string[]} methods
 */
function failFrom(error, request, methods) {
  if (error instanceof Phase1BindingError) return fail(request, methods, error.code, error.message);
  return fail(request, methods, "UPSTREAM_UNAVAILABLE", "Base Sepolia RPC request failed.");
}

/**
 * @param {Request} request
 */
async function readJson(request) {
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) {
    throw new Phase1BindingError("BAD_REQUEST", "Binding request body is too large.");
  }
  if (bytes.byteLength === 0) {
    throw new Phase1BindingError("BAD_REQUEST", "Binding request body must be a JSON object.");
  }
  const type = request.headers.get("content-type") || "";
  if (!type.toLowerCase().includes("application/json")) {
    throw new Phase1BindingError("BAD_REQUEST", "Binding request body must be a JSON object.");
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Phase1BindingError("BAD_REQUEST", "Binding request body must be a JSON object.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Phase1BindingError("BAD_REQUEST", "Binding request body must be a JSON object.");
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * @param {Record<string, unknown>} body
 */
function assertNoOverride(body) {
  const records = [body];
  if (body.message && typeof body.message === "object" && !Array.isArray(body.message)) {
    records.push(/** @type {Record<string, unknown>} */ (body.message));
  }
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (OVERRIDE_KEYS.has(key.toLowerCase())) {
        throw new Phase1BindingError("NO_ARBITRATOR_OVERRIDE", PENDING_DISPUTE_HARD_RULE);
      }
    }
  }
}

/**
 * @param {URL} url
 */
function assertNoOverrideQuery(url) {
  for (const key of url.searchParams.keys()) {
    if (OVERRIDE_KEYS.has(key.toLowerCase())) {
      throw new Phase1BindingError("NO_ARBITRATOR_OVERRIDE", PENDING_DISPUTE_HARD_RULE);
    }
  }
}

/**
 * @param {Record<string, unknown>} body
 */
function messageFrom(body) {
  if (body.message && typeof body.message === "object" && !Array.isArray(body.message)) {
    return /** @type {Record<string, unknown>} */ (body.message);
  }
  return body;
}

/**
 * @param {Record<string, unknown>} body
 */
function connectedWalletFrom(body) {
  if (!Object.hasOwn(body, "connectedWallet")) return undefined;
  if (body.connectedWallet == null) return null;
  if (typeof body.connectedWallet !== "string") {
    throw new Phase1BindingError("INVALID_ADDRESS", "connectedWallet must be an address.");
  }
  return body.connectedWallet;
}

/**
 * @param {URL} url
 * @param {string} name
 */
function queryValue(url, name) {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw new Phase1BindingError("BAD_REQUEST", "Binding query has a repeated parameter.");
  return values[0];
}

/**
 * @typedef {import("./bindingCore.mjs").BindingVerifyOk} BindingVerifyOk
 * @typedef {import("./bindingCore.mjs").BindingVerifyFail} BindingVerifyFail
 * @typedef {{ agentWallet: string, operator: string }} ChainWalletPair
 */

/**
 * @param {Request} request
 * @param {unknown} env
 * @param {typeof fetch} fetchImpl
 * @param {bigint} nowSeconds
 * @returns {Promise<{ body: Record<string, unknown>, verified: BindingVerifyOk | BindingVerifyFail, chain: ChainWalletPair | null }>}
 */
async function verifyPostedBinding(request, env, fetchImpl, nowSeconds) {
  const body = await readJson(request);
  assertNoOverride(body);
  if (body.chainId !== undefined) assertChainId(/** @type {string | number | bigint} */ (body.chainId));
  const signature = typeof body.signature === "string" ? body.signature : "";
  const verified = await verifyBindingSignature({
    message: messageFrom(body),
    signature,
    nowSeconds,
    chainId: body.chainId === undefined ? undefined : /** @type {string | number | bigint} */ (body.chainId),
  });
  if (!verified.ok) return { body, verified, chain: null };
  const chain = await readChainWallets(fetchImpl, env, verified.normalized);
  const connectedWallet = connectedWalletFrom(body);
  const walletMatch = checkWalletMatchGate({
    erc8004AgentWallet: chain.agentWallet,
    vaultOperator: chain.operator,
    connectedWallet,
  });
  if (!walletMatch.ok) {
    return { body, verified: { ok: false, code: walletMatch.code, message: walletMatch.message }, chain };
  }
  if (!sameAddress(verified.normalized.agentWallet, chain.agentWallet)) {
    return {
      body,
      verified: {
        ok: false,
        code: "AGENT_VAULT_MISMATCH",
        message: "The signed agentWallet must match getAgentWallet(agentId) on the ERC-8004 registry.",
      },
      chain,
    };
  }
  return { body, verified, chain };
}

/**
 * @param {Request} request
 * @param {unknown} env
 * @param {string[]} methods
 * @param {typeof fetch} fetchImpl
 */
async function getLookup(request, env, methods, fetchImpl) {
  resolveSubgraphUrl(env);
  resolveRpcUrl(env);
  const url = new URL(request.url);
  assertNoOverrideQuery(url);
  const chainQuery = queryValue(url, "chainId");
  if (chainQuery != null) assertChainId(chainQuery);
  const versionRaw = queryValue(url, "version");
  const version = assertVersion(versionRaw == null || versionRaw === "" ? 1 : versionRaw);
  const walletRaw = queryValue(url, "agentWallet");
  const agentRaw = queryValue(url, "agentId");
  const agentWallet = walletRaw == null || walletRaw === "" ? null : parseChecksumAddress(walletRaw);
  if (walletRaw != null && walletRaw !== "" && !agentWallet) {
    throw new Phase1BindingError("INVALID_ADDRESS", "agentWallet must be an address.");
  }
  const agentId = agentRaw == null || agentRaw === "" ? null : parseUint256(agentRaw);
  if (agentRaw != null && agentRaw !== "" && agentId == null) {
    throw new Phase1BindingError("AGENT_ID_OUT_OF_RANGE", "agentId must be a uint256.");
  }
  if (!agentWallet && agentId == null) {
    throw new Phase1BindingError("INVALID_ADDRESS", "agentWallet or agentId is required.");
  }
  const found = await lookupAgents(fetchImpl, env, { agentWallet, agentId, version });
  return respond(request, methods, 200, {
    ok: true,
    testOnly: true,
    phase: 1,
    chainId: CHAIN_ID_NUMBER,
    version: found.version.toString(),
    registry: REGISTRY,
    vault: VAULT,
    escrow: ESCROW,
    truncated: found.truncated,
    agents: found.agents,
  });
}

/**
 * @param {Request} request
 * @param {unknown} env
 * @param {string[]} methods
 * @param {typeof fetch} fetchImpl
 * @param {bigint} nowSeconds
 */
async function postVerify(request, env, methods, fetchImpl, nowSeconds) {
  const { verified, chain } = await verifyPostedBinding(request, env, fetchImpl, nowSeconds);
  if (verified.ok === false || chain == null) {
    return fail(
      request,
      methods,
      verified.ok === false ? verified.code : "BAD_REQUEST",
      verified.ok === false ? verified.message : "Binding request failed.",
    );
  }
  return respond(request, methods, 200, {
    ok: true,
    testOnly: true,
    phase: 1,
    chainId: CHAIN_ID_NUMBER,
    signer: verified.signer,
    agentId: verified.normalized.agentId.toString(),
    version: verified.normalized.version.toString(),
    botId: verified.normalized.botId,
    agentWallet: chain.agentWallet,
    operator: chain.operator,
    vault: VAULT,
    escrow: ESCROW,
    issuedAt: verified.normalized.issuedAt.toString(),
    expiresAt: verified.normalized.expiresAt.toString(),
    walletMatch: { ok: true },
  });
}

/**
 * @param {URL} url
 * @param {bigint} nowSeconds
 */
function epochFromQuery(url, nowSeconds) {
  const raw = queryValue(url, "epochLengthSeconds");
  const length = raw == null || raw === "" ? DEFAULT_EPOCH_LENGTH_SECONDS : assertEpochLengthSeconds(raw);
  return computeEpochIndex(nowSeconds, length);
}

/**
 * @param {Request} request
 * @param {unknown} env
 * @param {string[]} methods
 * @param {bigint} nowSeconds
 */
async function getPending(request, env, methods, nowSeconds) {
  const url = new URL(request.url);
  assertNoOverrideQuery(url);
  const botRaw = queryValue(url, "botId");
  if (botRaw == null) throw new Phase1BindingError("INVALID_BOT_ID", "botId must be a 32-byte hex value.");
  const botId = assertBotId(botRaw);
  const epoch = epochFromQuery(url, nowSeconds);
  const db = env && typeof env === "object" ? /** @type {Record<string, unknown>} */ (env).SANCTIONS_DB : null;
  const result = await readPendingDisputeWindow(db, {
    botId,
    epochIndex: epoch.epochIndex,
    epochLengthSeconds: epoch.epochLengthSeconds,
    nowSeconds,
  });
  return respond(request, methods, 200, {
    ...result,
    testOnly: true,
    phase: 1,
    chainId: CHAIN_ID_NUMBER,
  });
}

/**
 * @param {Request} request
 * @param {unknown} env
 * @param {string[]} methods
 * @param {typeof fetch} fetchImpl
 * @param {bigint} nowSeconds
 */
async function postPending(request, env, methods, fetchImpl, nowSeconds) {
  const { body, verified, chain } = await verifyPostedBinding(request, env, fetchImpl, nowSeconds);
  if (verified.ok === false || chain == null) {
    return fail(
      request,
      methods,
      verified.ok === false ? verified.code : "BAD_REQUEST",
      verified.ok === false ? verified.message : "Binding request failed.",
    );
  }
  const kind = assertDisputeKind(body.kind);
  const length = body.epochLengthSeconds == null || body.epochLengthSeconds === ""
    ? DEFAULT_EPOCH_LENGTH_SECONDS
    : assertEpochLengthSeconds(/** @type {string | number | bigint} */ (body.epochLengthSeconds));
  const epoch = computeEpochIndex(nowSeconds, length);
  if (deriveVersionedBotId(verified.normalized.agentId, verified.normalized.version) !== verified.normalized.botId) {
    throw new Phase1BindingError("BOT_ID_MISMATCH", "botId must equal deriveVersionedBotId(agentId, version) for the pinned Base Sepolia registry.");
  }
  const db = env && typeof env === "object" ? /** @type {Record<string, unknown>} */ (env).SANCTIONS_DB : null;
  const opened = await openPendingDisputeWindow(db, {
    botId: verified.normalized.botId,
    kind,
    epochIndex: epoch.epochIndex,
    epochLengthSeconds: epoch.epochLengthSeconds,
    nowSeconds,
  });
  if (!opened.ok) {
    return fail(request, methods, "PENDING_DISPUTE_CAP", PENDING_DISPUTE_HARD_RULE, {
      hardRule: PENDING_DISPUTE_HARD_RULE,
      cap: PENDING_DISPUTE_CAP,
      botId: opened.botId,
      epochIndex: opened.epochIndex,
      existingKind: opened.existingKind,
      window: opened.window,
    });
  }
  return respond(request, methods, 200, {
    ...opened,
    testOnly: true,
    phase: 1,
    chainId: CHAIN_ID_NUMBER,
    agentWallet: chain.agentWallet,
    operator: chain.operator,
  });
}

/**
 * @param {Request} request
 * @param {unknown} env
 * @param {string} pathname
 * @param {{ fetchImpl?: typeof fetch, nowSeconds?: bigint }} [deps]
 */
export async function handleBinding(request, env, pathname, deps = {}) {
  const route = bindingRoute(pathname);
  const methods = route ? route.methods : ["GET", "POST", "OPTIONS"];
  try {
    if (!route) return fail(request, methods, "NOT_FOUND", "Not found.");
    if (request.method === "OPTIONS") return respond(request, methods, 204, null);
    if (!route.methods.includes(request.method)) {
      return fail(request, methods, "METHOD_NOT_ALLOWED", "Method not allowed.");
    }
    const fetchImpl = deps.fetchImpl || globalThis.fetch;
    const nowSeconds = deps.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
    if (pathname === "/v1/binding/lookup") return await getLookup(request, env, methods, fetchImpl);
    if (pathname === "/v1/binding/verify") return await postVerify(request, env, methods, fetchImpl, nowSeconds);
    if (request.method === "GET") return await getPending(request, env, methods, nowSeconds);
    return await postPending(request, env, methods, fetchImpl, nowSeconds);
  } catch (error) {
    return failFrom(error, request, methods);
  }
}
