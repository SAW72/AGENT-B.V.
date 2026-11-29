// Agent0 subgraph read, then Base Sepolia eth_call re-verification.
// Subgraph rows that do not match the pinned ERC-8004 registry and live Vault
// are dropped. A transport failure fails the whole request. No browser RPC.

import { decodeFunctionResult, encodeFunctionData } from "viem";
import {
  CHAIN_ID,
  REGISTRY,
  TIER_NAMES,
  VAULT,
  Phase1BindingError,
} from "./bindingConfig.mjs";
import {
  assertVersion,
  checkWalletMatchGate,
  deriveVersionedBotId,
  parseChecksumAddress,
  parseUint256,
  sameAddress,
} from "./bindingCore.mjs";

export const CHAIN_ABI = [
  {
    type: "function",
    name: "getAgentWallet",
    stateMutability: "view",
    inputs: [{ name: "agentId", type: "uint256" }],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "ownerOf",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "operator",
    stateMutability: "view",
    inputs: [{ name: "botId", type: "bytes32" }],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "bots",
    stateMutability: "view",
    inputs: [{ name: "botId", type: "bytes32" }],
    outputs: [
      { name: "weightHash", type: "bytes32" },
      { name: "behaviorSig", type: "bytes32" },
      { name: "promptHash", type: "bytes32" },
      { name: "tier", type: "uint8" },
      { name: "active", type: "bool" },
      { name: "registeredAt", type: "uint256" },
    ],
  },
];

const REVERSE_QUERY = `query ReverseLookup($wallet: Bytes!) {
  agents(first: 9, where: { agentWallet: $wallet }) {
    id
    chainId
    agentId
    owner
    agentWallet
  }
}`;

const BY_ID_QUERY = `query AgentById($id: ID!) {
  agent(id: $id) {
    id
    chainId
    agentId
    owner
    agentWallet
  }
}`;

const MAX_AGENTS = 8;
const MAX_BODY_CHARS = 256_000;

/**
 * @param {string} name
 * @param {readonly unknown[]} args
 */
export function encodeChainCall(name, args) {
  return encodeFunctionData({
    abi: CHAIN_ABI,
    functionName: /** @type {"getAgentWallet"} */ (name),
    args,
  });
}

/**
 * @param {unknown} env
 * @param {string} name
 */
function envString(env, name) {
  if (!env || typeof env !== "object") return "";
  const value = /** @type {Record<string, unknown>} */ (env)[name];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * @param {string} raw
 * @param {string} code
 * @param {string} message
 */
function parseHttpUrl(raw, code, message) {
  if (!raw || raw.includes("{API_KEY}") || raw.includes("<API_KEY>")) {
    throw new Phase1BindingError(code, message);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Phase1BindingError(code, message);
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Phase1BindingError(code, message);
  }
  if (parsed.username || parsed.password) {
    throw new Phase1BindingError(code, message);
  }
  return parsed.toString();
}

/**
 * @param {unknown} env
 */
export function resolveSubgraphUrl(env) {
  const key = envString(env, "AGENT0_SUBGRAPH_API_KEY");
  if (key.length > 512 || /[\r\n]/.test(key)) {
    throw new Phase1BindingError("SUBGRAPH_UNCONFIGURED", "AGENT0_SUBGRAPH_URL is unset.");
  }
  const raw = envString(env, "AGENT0_SUBGRAPH_URL");
  if (!raw) throw new Phase1BindingError("SUBGRAPH_UNCONFIGURED", "AGENT0_SUBGRAPH_URL is unset.");
  const replaced = key ? raw.replaceAll("{API_KEY}", key).replaceAll("<API_KEY>", key) : raw;
  return parseHttpUrl(replaced, "SUBGRAPH_UNCONFIGURED", "AGENT0_SUBGRAPH_URL is unset.");
}

/**
 * @param {unknown} env
 */
export function resolveRpcUrl(env) {
  const raw = envString(env, "BASE_SEPOLIA_RPC_URL");
  if (!raw) throw new Phase1BindingError("RPC_UNCONFIGURED", "BASE_SEPOLIA_RPC_URL is unset.");
  return parseHttpUrl(raw, "RPC_UNCONFIGURED", "BASE_SEPOLIA_RPC_URL is unset.");
}

/**
 * @param {unknown} env
 */
function subgraphHeaders(env) {
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json", accept: "application/json" };
  const key = envString(env, "AGENT0_SUBGRAPH_API_KEY");
  if (key) headers.authorization = `Bearer ${key}`;
  return headers;
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {unknown} body
 * @param {Record<string, string>} headers
 */
async function postJson(fetchImpl, url, body, headers) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
    });
  } catch {
    return null;
  }
  if (!response || response.status !== 200) return null;
  let text;
  try {
    text = await response.text();
  } catch {
    return null;
  }
  if (text.length > MAX_BODY_CHARS) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {unknown} env
 * @param {string} query
 * @param {Record<string, unknown>} variables
 */
async function querySubgraph(fetchImpl, env, query, variables) {
  const url = resolveSubgraphUrl(env);
  const payload = await postJson(fetchImpl, url, { query, variables }, subgraphHeaders(env));
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Agent0 subgraph request failed.");
  }
  const record = /** @type {Record<string, unknown>} */ (payload);
  if (record.errors || !record.data || typeof record.data !== "object") {
    throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Agent0 subgraph request failed.");
  }
  return /** @type {Record<string, unknown>} */ (record.data);
}

/**
 * @param {unknown} row
 */
function readSubgraphAgent(row) {
  if (!row || typeof row !== "object") return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  const chain = parseUint256(record.chainId);
  const agentId = parseUint256(record.agentId);
  if (chain !== CHAIN_ID || agentId == null) return null;
  const owner = typeof record.owner === "string" ? parseChecksumAddress(record.owner) : null;
  const agentWallet = typeof record.agentWallet === "string" ? parseChecksumAddress(record.agentWallet) : null;
  if (record.owner != null && record.owner !== "" && !owner) return null;
  if (record.agentWallet != null && record.agentWallet !== "" && !agentWallet) return null;
  return { agentId, owner, agentWallet };
}

/**
 * @param {{ id: number, method: string, params: unknown[] }} call
 * @param {unknown} payload
 */
function readRpcRow(call, payload) {
  if (!payload || typeof payload !== "object") return { ok: false };
  const row = /** @type {Record<string, unknown>} */ (payload);
  if (row.error || typeof row.result !== "string") return { ok: false };
  if (row.id != null && row.id !== call.id) return { ok: false };
  return { ok: true, result: row.result };
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {{ id: number, method: string, params: unknown[] }[]} calls
 */
async function rpcBatch(fetchImpl, url, calls) {
  const headers = { "content-type": "application/json", accept: "application/json" };
  const single = async (/** @type {{ id: number, method: string, params: unknown[] }} */ call) => {
    const payload = await postJson(fetchImpl, url, call, headers);
    if (!payload) throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Base Sepolia RPC request failed.");
    return readRpcRow(call, payload);
  };
  if (calls.length === 1) return [await single(calls[0])];
  const batched = await postJson(fetchImpl, url, calls, headers);
  if (Array.isArray(batched) && batched.length === calls.length) {
    return calls.map((call) => {
      const row = batched.find((item) => item && typeof item === "object" && item.id === call.id);
      return readRpcRow(call, row || null);
    });
  }
  const rows = [];
  for (const call of calls) rows.push(await single(call));
  return rows;
}

/**
 * @param {string} to
 * @param {string} data
 * @param {number} id
 */
function ethCall(to, data, id) {
  return { id, method: "eth_call", params: [{ to, data }, "latest"] };
}

/**
 * @param {number} tier
 */
function tierName(tier) {
  return Number.isInteger(tier) && tier >= 0 && tier < TIER_NAMES.length ? TIER_NAMES[tier] : null;
}

/**
 * @param {{ ok: boolean, result?: string }} row
 * @param {string} name
 */
function decodeOk(row, name) {
  if (!row.ok || typeof row.result !== "string" || row.result === "0x") return null;
  try {
    return decodeFunctionResult({
      abi: CHAIN_ABI,
      functionName: /** @type {"getAgentWallet"} */ (name),
      data: /** @type {`0x${string}`} */ (row.result),
    });
  } catch {
    return null;
  }
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {unknown} env
 * @param {{ agentWallet: string | null, agentId: bigint | null, version: bigint }} input
 */
export async function lookupAgents(fetchImpl, env, input) {
  resolveSubgraphUrl(env);
  resolveRpcUrl(env);
  const version = assertVersion(input.version);
  let truncated = false;
  /** @type {{ agentId: bigint, owner: string | null, agentWallet: string | null }[]} */
  let candidates = [];
  if (input.agentId != null) {
    const data = await querySubgraph(fetchImpl, env, BY_ID_QUERY, {
      id: `${CHAIN_ID.toString()}:${input.agentId.toString()}`,
    });
    const one = readSubgraphAgent(data.agent);
    candidates = one ? [one] : [];
  } else if (input.agentWallet) {
    const data = await querySubgraph(fetchImpl, env, REVERSE_QUERY, {
      wallet: input.agentWallet.toLowerCase(),
    });
    const rows = Array.isArray(data.agents) ? data.agents : null;
    if (!rows) throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Agent0 subgraph request failed.");
    const parsed = [];
    for (const row of rows) {
      const agent = readSubgraphAgent(row);
      if (agent) parsed.push(agent);
    }
    parsed.sort((left, right) => (left.agentId < right.agentId ? -1 : left.agentId > right.agentId ? 1 : 0));
    truncated = parsed.length > MAX_AGENTS;
    candidates = parsed.slice(0, MAX_AGENTS);
  }
  if (candidates.length === 0) return { agents: [], truncated, version };

  const rpcUrl = resolveRpcUrl(env);
  /** @type {{ id: number, method: string, params: unknown[] }[]} */
  const calls = [{ id: 1, method: "eth_chainId", params: [] }];
  for (const candidate of candidates) {
    const botId = deriveVersionedBotId(candidate.agentId, version);
    const base = calls.length + 1;
    calls.push(ethCall(REGISTRY, encodeChainCall("getAgentWallet", [candidate.agentId]), base));
    calls.push(ethCall(REGISTRY, encodeChainCall("ownerOf", [candidate.agentId]), base + 1));
    calls.push(ethCall(VAULT, encodeChainCall("operator", [botId]), base + 2));
    calls.push(ethCall(VAULT, encodeChainCall("bots", [botId]), base + 3));
  }
  const results = await rpcBatch(fetchImpl, rpcUrl, calls);
  const chainRow = results[0];
  if (!chainRow.ok || typeof chainRow.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainRow.result)) {
    throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Base Sepolia RPC request failed.");
  }
  if (BigInt(chainRow.result) !== CHAIN_ID) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.");
  }

  const agents = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const base = 1 + index * 4;
    const walletDecoded = decodeOk(results[base], "getAgentWallet");
    const ownerDecoded = decodeOk(results[base + 1], "ownerOf");
    const operatorDecoded = decodeOk(results[base + 2], "operator");
    const botsDecoded = decodeOk(results[base + 3], "bots");
    if (typeof walletDecoded !== "string" || typeof ownerDecoded !== "string") continue;
    if (typeof operatorDecoded !== "string" || !Array.isArray(botsDecoded) || botsDecoded.length !== 6) continue;
    const agentWallet = parseChecksumAddress(walletDecoded);
    const owner = parseChecksumAddress(ownerDecoded);
    const operator = parseChecksumAddress(operatorDecoded);
    if (!agentWallet || !owner || !operator) continue;
    if (input.agentWallet && !sameAddress(agentWallet, input.agentWallet)) continue;
    if (candidate.agentWallet && !sameAddress(agentWallet, candidate.agentWallet)) continue;
    if (candidate.owner && !sameAddress(owner, candidate.owner)) continue;
    const botId = deriveVersionedBotId(candidate.agentId, version);
    const tier = Number(botsDecoded[3]);
    const registeredAt = typeof botsDecoded[5] === "bigint" ? botsDecoded[5] : null;
    if (!Number.isInteger(tier) || registeredAt == null) continue;
    const walletMatch = checkWalletMatchGate({ erc8004AgentWallet: agentWallet, vaultOperator: operator });
    agents.push({
      agentId: candidate.agentId.toString(),
      version: version.toString(),
      botId,
      agentWallet,
      owner,
      operator,
      walletMatch,
      verifiedOnChain: true,
      bots: {
        weightHash: String(botsDecoded[0]),
        behaviorSig: String(botsDecoded[1]),
        promptHash: String(botsDecoded[2]),
        tier,
        tierName: tierName(tier),
        active: Boolean(botsDecoded[4]),
        registeredAt: registeredAt.toString(),
      },
    });
  }
  return { agents, truncated, version };
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {unknown} env
 * @param {{ agentId: bigint, botId: string }} message
 */
export async function readChainWallets(fetchImpl, env, message) {
  const rpcUrl = resolveRpcUrl(env);
  const calls = [
    { id: 1, method: "eth_chainId", params: [] },
    ethCall(REGISTRY, encodeChainCall("getAgentWallet", [message.agentId]), 2),
    ethCall(VAULT, encodeChainCall("operator", [message.botId]), 3),
  ];
  const results = await rpcBatch(fetchImpl, rpcUrl, calls);
  const chainRow = results[0];
  if (!chainRow.ok || typeof chainRow.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainRow.result)) {
    throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Base Sepolia RPC request failed.");
  }
  if (BigInt(chainRow.result) !== CHAIN_ID) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.");
  }
  const walletDecoded = decodeOk(results[1], "getAgentWallet");
  const operatorDecoded = decodeOk(results[2], "operator");
  if (typeof walletDecoded !== "string" || typeof operatorDecoded !== "string") {
    throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Base Sepolia RPC request failed.");
  }
  const agentWallet = parseChecksumAddress(walletDecoded);
  const operator = parseChecksumAddress(operatorDecoded);
  if (!agentWallet || !operator) {
    throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Base Sepolia RPC request failed.");
  }
  return { agentWallet, operator };
}
