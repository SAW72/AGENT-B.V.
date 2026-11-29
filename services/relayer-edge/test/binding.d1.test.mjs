import { env } from "cloudflare:test";
import phase1Config from "../../../config/phase1-binding.base-sepolia.json";
import errorsSource from "../../../apps/wallet-ux/src/binding/errors.ts?raw";
import pendingDisputeSql from "../migrations/0002_phase1_pending_dispute.sql?raw";
import bindingApiSource from "../src/bindingApi.mjs?raw";
import bindingChainSource from "../src/bindingChain.mjs?raw";
import bindingConfigSource from "../src/bindingConfig.mjs?raw";
import bindingCoreSource from "../src/bindingCore.mjs?raw";
import bindingStoreSource from "../src/bindingStore.mjs?raw";
import indexSource from "../src/index.mjs?raw";
import { encodeFunctionData, encodeFunctionResult, getAddress, keccak256, toBytes } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { BINDING_HTTP_CONTRACT, handleBinding } from "../src/bindingApi.mjs";
import { CHAIN_ABI } from "../src/bindingChain.mjs";
import {
  CHAIN_ID_NUMBER,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  DISPUTE_KINDS,
  ESCROW,
  MAX_EPOCH_LENGTH_SECONDS,
  MIN_EPOCH_LENGTH_SECONDS,
  PENDING_DISPUTE_CAP,
  PENDING_DISPUTE_HARD_RULE,
  PHASE1_BINDING_ERROR_CODES,
  REGISTRY,
  RETIRED_ESCROWS,
  VAULT,
} from "../src/bindingConfig.mjs";
import { bindingDomain, deriveVersionedBotId } from "../src/bindingCore.mjs";
import { BINDING_TYPES } from "../src/bindingConfig.mjs";
import { MIGRATION_NAME } from "../src/bindingStore.mjs";

const PAGES = "https://agent-bv.pages.dev";
const SUBGRAPH = "https://subgraph.test/agent0";
const RPC = "https://rpc.test/base-sepolia";
const NOW = 1_700_000_000n;
const CAST_BOT_ID = "0x0bf6ee34a7f5bd619fd4a96621adf4f0595591432f72d036530fe6cfcb854330";
const HARD_RULE = "recovery and hostile transfer share one pending dispute cap per bot per epoch, no arbitrator discretion on a second window.";
const FOUNDRY_ANVIL_MNEMONIC = `${"test ".repeat(11)}junk`.trim();

const WEIGHT = keccak256(toBytes("phase1-weight"));
const BEHAVIOR = keccak256(toBytes("phase1-behavior"));
const PROMPT = keccak256(toBytes("phase1-prompt"));
const REGISTERED_AT = 1_710_000_000n;

function account(index) {
  return mnemonicToAccount(FOUNDRY_ANVIL_MNEMONIC, { addressIndex: index });
}

const WALLET = account(0);
const OWNER = account(1);

function selector(name, args) {
  return encodeFunctionData({ abi: CHAIN_ABI, functionName: name, args }).slice(0, 10);
}

const SELECTORS = {
  getAgentWallet: selector("getAgentWallet", [0n]),
  ownerOf: selector("ownerOf", [0n]),
  operator: selector("operator", [CAST_BOT_ID]),
  bots: selector("bots", [CAST_BOT_ID]),
};

function encodedAddress(name, address) {
  return encodeFunctionResult({ abi: CHAIN_ABI, functionName: name, result: address });
}

function encodedBots() {
  return encodeFunctionResult({
    abi: CHAIN_ABI,
    functionName: "bots",
    result: [WEIGHT, BEHAVIOR, PROMPT, 2, true, REGISTERED_AT],
  });
}

function withEnv(extra = {}) {
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(extra, prop)) return extra[prop];
      return Reflect.get(target, prop, receiver);
    },
  });
}

function baseEnv(extra = {}) {
  return withEnv({
    AGENT0_SUBGRAPH_URL: SUBGRAPH,
    BASE_SEPOLIA_RPC_URL: RPC,
    ...extra,
  });
}

function agentRow(agentId, wallet = WALLET.address, owner = OWNER.address) {
  return {
    id: `${CHAIN_ID_NUMBER}:${agentId}`,
    chainId: String(CHAIN_ID_NUMBER),
    agentId: String(agentId),
    owner,
    agentWallet: wallet.toLowerCase(),
  };
}

function mockUpstream(ctx = {}) {
  const calls = [];
  const results = new Map([
    [SELECTORS.getAgentWallet, encodedAddress("getAgentWallet", ctx.agentWallet || WALLET.address)],
    [SELECTORS.ownerOf, encodedAddress("ownerOf", ctx.owner || OWNER.address)],
    [SELECTORS.operator, encodedAddress("operator", ctx.operator || WALLET.address)],
    [SELECTORS.bots, ctx.bots || encodedBots()],
  ]);
  const fetchImpl = async (url, init) => {
    const target = String(url);
    const bodyText = typeof init.body === "string" ? init.body : "{}";
    calls.push({ url: target, init, body: JSON.parse(bodyText) });
    if (target.startsWith("https://subgraph.test")) {
      if (ctx.subgraphStatus) return new Response("no", { status: ctx.subgraphStatus });
      const query = String(calls.at(-1).body.query || "");
      if (query.includes("AgentById")) {
        return Response.json({ data: { agent: ctx.agentRow === undefined ? agentRow(10976) : ctx.agentRow } });
      }
      return Response.json({ data: { agents: ctx.agents || [agentRow(10976)] } });
    }
    const parsed = calls.at(-1).body;
    if (ctx.rejectBatch && Array.isArray(parsed)) {
      return Response.json({ error: { code: -32600, message: "batch not supported" } });
    }
    const batch = Array.isArray(parsed) ? parsed : [parsed];
    const answered = batch.map((call) => {
      if (call.method === "eth_chainId") {
        return { jsonrpc: "2.0", id: call.id, result: ctx.chainId || "0x14a34" };
      }
      const data = call.params?.[0]?.data || "";
      const picked = results.get(String(data).slice(0, 10));
      if (!picked || ctx.revert) return { jsonrpc: "2.0", id: call.id, error: { code: 3, message: "revert" } };
      return { jsonrpc: "2.0", id: call.id, result: picked };
    });
    return Response.json(Array.isArray(parsed) ? answered : answered[0]);
  };
  return { calls, fetchImpl };
}

function request(path, { method = "GET", origin = PAGES, body, search = "" } = {}) {
  return new Request(`https://edge.test${path}${search}`, {
    method,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function read(response) {
  return { status: response.status, headers: response.headers, json: await response.json() };
}

function wire(message) {
  return {
    agentId: message.agentId.toString(),
    version: message.version.toString(),
    botId: message.botId,
    vault: message.vault,
    escrow: message.escrow,
    agentWallet: message.agentWallet,
    issuedAt: message.issuedAt.toString(),
    expiresAt: message.expiresAt.toString(),
  };
}

async function signed(overrides = {}, index = 0) {
  const signer = account(index);
  const agentId = overrides.agentId ?? 10976n;
  const version = overrides.version ?? 1n;
  const message = {
    agentId,
    version,
    botId: overrides.botId ?? deriveVersionedBotId(agentId, version),
    vault: overrides.vault ?? VAULT,
    escrow: overrides.escrow ?? ESCROW,
    agentWallet: overrides.agentWallet ?? signer.address,
    issuedAt: overrides.issuedAt ?? NOW - 10n,
    expiresAt: overrides.expiresAt ?? NOW + 86_400n,
  };
  const signature = await signer.signTypedData({
    domain: bindingDomain(),
    types: BINDING_TYPES,
    primaryType: "AgentBVBinding",
    message,
  });
  return { signer, message, signature, body: { ...wire(message), signature } };
}

describe("phase 1 binding config pins", () => {
  it("matches the shared spec, error codes, and keeps private keys out of src", () => {
    const config = phase1Config;
    const errors = errorsSource;
    const union = errors.slice(errors.indexOf("export type Phase1BindingErrorCode"), errors.indexOf("export class"));
    const codes = [...union.matchAll(/"([A-Z0-9_]+)"/g)].map((match) => match[1]);
    expect(codes).toEqual([...PHASE1_BINDING_ERROR_CODES]);
    expect(CHAIN_ID_NUMBER).toBe(84532);
    expect(config.chainId).toBe(84532);
    expect(REGISTRY).toBe("0x8004A818BFB912233c491871b3d84c89A494BD9e");
    expect(VAULT).toBe("0x1463D664fA467FBCDA4B05443434494f05e565bc");
    expect(ESCROW).toBe("0x3d660502D75f1e97b08c110255921b437A3C4C42");
    expect(RETIRED_ESCROWS).toEqual([
      "0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c",
      "0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d",
    ]);
    expect(PENDING_DISPUTE_CAP).toBe(1);
    expect(DEFAULT_EPOCH_LENGTH_SECONDS).toBe(604_800n);
    expect(MIN_EPOCH_LENGTH_SECONDS).toBe(86_400n);
    expect(MAX_EPOCH_LENGTH_SECONDS).toBe(2_592_000n);
    expect(PENDING_DISPUTE_HARD_RULE).toBe(HARD_RULE);
    expect(DISPUTE_KINDS).toEqual(["recovery", "hostile-transfer"]);
    expect(deriveVersionedBotId(10976n, 1n)).toBe(CAST_BOT_ID);
    expect(deriveVersionedBotId(10976n, 1n)).not.toBe(`0x${(10976).toString(16).padStart(64, "0")}`);

    const sql = pendingDisputeSql;
    expect(sql).toContain("PRIMARY KEY (bot_id, epoch_index)");
    expect(sql).toContain(String(config.epoch.minEpochLengthSeconds));
    expect(sql).toContain(String(config.epoch.maxEpochLengthSeconds));
    expect(sql).toContain(String(config.chainId));
    expect(sql).toContain("recovery");
    expect(sql).toContain("hostile-transfer");
    expect(sql.toLowerCase()).not.toContain(ESCROW.toLowerCase());
    expect(sql).toContain(HARD_RULE);

    const sources = [
      bindingApiSource,
      bindingChainSource,
      bindingConfigSource,
      bindingCoreSource,
      bindingStoreSource,
      indexSource,
    ].join("\n");
    for (const address of [REGISTRY, VAULT, ESCROW, ...RETIRED_ESCROWS]) {
      expect(sources.toLowerCase().includes(address.toLowerCase())).toBe(false);
    }
    expect(/privateKey\s*[:=]\s*["']0x[0-9a-fA-F]{64}/.test(sources)).toBe(false);
    expect(/[0-9a-fA-F]{64}/.test(sources)).toBe(false);
    expect(/function\s+zeroPad|bytes32\(\s*agentId\s*\)/.test(sources)).toBe(false);
  });
});

describe("binding HTTP contract", () => {
  it("answers 204 preflight on every new route and refuses an override query", async () => {
    for (const route of BINDING_HTTP_CONTRACT.routes) {
      const response = await handleBinding(
        request(route.path, { method: "OPTIONS" }),
        baseEnv(),
        route.path,
      );
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect(response.headers.get("access-control-allow-origin")).toBe(PAGES);
      expect(response.headers.get("access-control-allow-methods")).toBe(route.methods.join(","));
      expect(response.headers.get("access-control-allow-headers")).toBe("content-type");
      expect(response.headers.get("access-control-max-age")).toBe("600");
      expect(response.headers.get("vary")).toBe("Origin");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const denied = await handleBinding(
      request("/v1/binding/lookup", { method: "OPTIONS", origin: "http://localhost:5173" }),
      baseEnv(),
      "/v1/binding/lookup",
    );
    expect(denied.status).toBe(204);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    const override = await read(await handleBinding(
      request("/v1/binding/pending-dispute", { search: "?botId=" + CAST_BOT_ID + "&arbitrator=1" }),
      baseEnv(),
      "/v1/binding/pending-dispute",
    ));
    expect(override.status).toBe(403);
    expect(override.json.code).toBe("NO_ARBITRATOR_OVERRIDE");
    expect(override.json.message).toBe(HARD_RULE);
  });
});

describe("Agent0 reverse lookup", () => {
  it("fails closed when subgraph or RPC env is unset and does not fetch", async () => {
    const bare = mockUpstream();
    const missingSubgraph = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentWallet=" + WALLET.address }),
      withEnv({ SANCTIONS_DB: env.SANCTIONS_DB }),
      "/v1/binding/lookup",
      { fetchImpl: bare.fetchImpl },
    ));
    expect(missingSubgraph.status).toBe(503);
    expect(missingSubgraph.json.code).toBe("SUBGRAPH_UNCONFIGURED");
    expect(bare.calls).toHaveLength(0);

    const missingRpc = mockUpstream();
    const rpc = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976" }),
      baseEnv({ BASE_SEPOLIA_RPC_URL: "" }),
      "/v1/binding/lookup",
      { fetchImpl: missingRpc.fetchImpl },
    ));
    expect(rpc.status).toBe(503);
    expect(rpc.json.code).toBe("RPC_UNCONFIGURED");
    expect(missingRpc.calls).toHaveLength(0);

    const cleartext = mockUpstream();
    const http = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976" }),
      baseEnv({ AGENT0_SUBGRAPH_URL: "http://subgraph.test/agent0" }),
      "/v1/binding/lookup",
      { fetchImpl: cleartext.fetchImpl },
    ));
    expect(http.status).toBe(503);
    expect(http.json.code).toBe("SUBGRAPH_UNCONFIGURED");
    expect(cleartext.calls).toHaveLength(0);
  });

  it("re-verifies the subgraph on chain and returns the vault fields", async () => {
    const upstream = mockUpstream();
    const response = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentWallet=" + WALLET.address.toLowerCase() + "&version=1" }),
      baseEnv({ AGENT0_SUBGRAPH_API_KEY: "subgraph-test-key", AGENT0_SUBGRAPH_URL: `${SUBGRAPH}/{API_KEY}` }),
      "/v1/binding/lookup",
      { fetchImpl: upstream.fetchImpl },
    ));
    expect(response.status).toBe(200);
    expect(response.json.ok).toBe(true);
    expect(response.json.testOnly).toBe(true);
    expect(response.json.chainId).toBe(84532);
    expect(response.json.registry).toBe(REGISTRY);
    expect(response.json.vault).toBe(VAULT);
    expect(response.json.escrow).toBe(ESCROW);
    expect(response.json.truncated).toBe(false);
    expect(response.json.agents).toHaveLength(1);
    expect(response.json.agents[0]).toMatchObject({
      agentId: "10976",
      version: "1",
      botId: CAST_BOT_ID,
      agentWallet: WALLET.address,
      owner: OWNER.address,
      operator: WALLET.address,
      verifiedOnChain: true,
      walletMatch: { ok: true },
      bots: {
        weightHash: WEIGHT,
        behaviorSig: BEHAVIOR,
        promptHash: PROMPT,
        tier: 2,
        tierName: "DataTools",
        active: true,
        registeredAt: REGISTERED_AT.toString(),
      },
    });
    const text = JSON.stringify(response.json);
    expect(text.includes("subgraph-test-key")).toBe(false);
    expect(text.includes(RPC)).toBe(false);
    const subgraphCall = upstream.calls.find((call) => call.url.startsWith("https://subgraph.test"));
    expect(subgraphCall.url).toBe(`${SUBGRAPH}/subgraph-test-key`);
    expect(subgraphCall.init.headers.authorization).toBe("Bearer subgraph-test-key");
    expect(subgraphCall.body.variables.wallet).toBe(WALLET.address.toLowerCase());
    const rpcCall = upstream.calls.find((call) => call.url === RPC);
    expect(rpcCall.init.headers.authorization).toBeUndefined();
    expect(Array.isArray(rpcCall.body)).toBe(true);
    expect(rpcCall.body[0].method).toBe("eth_chainId");
    const targets = rpcCall.body.slice(1).map((call) => call.params[0].to);
    expect(targets).toEqual([REGISTRY, REGISTRY, VAULT, VAULT]);
  });

  it("drops a stale subgraph row and fails closed on the wrong chain or a dead subgraph", async () => {
    const stale = mockUpstream({
      agents: [agentRow(10976, OWNER.address, OWNER.address)],
    });
    const dropped = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentWallet=" + OWNER.address }),
      baseEnv(),
      "/v1/binding/lookup",
      { fetchImpl: stale.fetchImpl },
    ));
    expect(dropped.status).toBe(200);
    expect(dropped.json.agents).toEqual([]);

    const wrongChain = mockUpstream({ chainId: "0x1" });
    const chain = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976" }),
      baseEnv(),
      "/v1/binding/lookup",
      { fetchImpl: wrongChain.fetchImpl },
    ));
    expect(chain.status).toBe(400);
    expect(chain.json.code).toBe("WRONG_CHAIN");
    expect(chain.json.agents).toBeUndefined();

    const down = mockUpstream({ subgraphStatus: 500 });
    const failed = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976" }),
      baseEnv(),
      "/v1/binding/lookup",
      { fetchImpl: down.fetchImpl },
    ));
    expect(failed.status).toBe(502);
    expect(failed.json.code).toBe("UPSTREAM_UNAVAILABLE");

    const single = mockUpstream({ rejectBatch: true });
    const retried = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976&version=1" }),
      baseEnv(),
      "/v1/binding/lookup",
      { fetchImpl: single.fetchImpl },
    ));
    expect(retried.status).toBe(200);
    expect(retried.json.agents[0].botId).toBe(CAST_BOT_ID);
    expect(single.calls.filter((call) => call.url === RPC).length).toBeGreaterThan(1);
  });

  it("rejects a bad wallet, a version below 1, and the wrong chain query", async () => {
    const badWallet = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentWallet=not-an-address" }),
      baseEnv(),
      "/v1/binding/lookup",
    ));
    expect(badWallet.json.code).toBe("INVALID_ADDRESS");
    const version = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976&version=0" }),
      baseEnv(),
      "/v1/binding/lookup",
    ));
    expect(version.json.code).toBe("VERSION_OUT_OF_RANGE");
    const chain = await read(await handleBinding(
      request("/v1/binding/lookup", { search: "?agentId=10976&chainId=1" }),
      baseEnv(),
      "/v1/binding/lookup",
    ));
    expect(chain.json.code).toBe("WRONG_CHAIN");
    const missing = await read(await handleBinding(
      request("/v1/binding/lookup"),
      baseEnv(),
      "/v1/binding/lookup",
    ));
    expect(missing.json.code).toBe("INVALID_ADDRESS");
  });
});

describe("binding signature and allowlist", () => {
  it("verifies a matching wallet and refuses retired escrows before any RPC", async () => {
    const proof = await signed();
    const upstream = mockUpstream();
    const ok = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: proof.body }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: upstream.fetchImpl, nowSeconds: NOW },
    ));
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({
      ok: true,
      signer: WALLET.address,
      agentId: "10976",
      version: "1",
      botId: CAST_BOT_ID,
      agentWallet: WALLET.address,
      operator: WALLET.address,
      vault: VAULT,
      escrow: ESCROW,
      walletMatch: { ok: true },
    });

    for (const retired of RETIRED_ESCROWS) {
      const calls = mockUpstream();
      const body = { ...proof.body, escrow: retired, message: undefined };
      const flat = { ...wire({ ...proof.message, escrow: retired }), signature: proof.signature };
      const response = await read(await handleBinding(
        request("/v1/binding/verify", { method: "POST", body: flat }),
        baseEnv(),
        "/v1/binding/verify",
        { fetchImpl: calls.fetchImpl, nowSeconds: NOW },
      ));
      expect(response.status).toBe(400);
      expect(response.json.code).toBe("RETIRED_ESCROW");
      expect(calls.calls).toHaveLength(0);
      expect(body.escrow).toBe(retired);
    }
  });

  it("returns the Step 1 error codes for allowlist, signature, and wallet match failures", async () => {
    const proof = await signed();
    const unknown = mockUpstream();
    const unknownBody = { ...wire({ ...proof.message, escrow: getAddress("0x0000000000000000000000000000000000000001") }), signature: proof.signature };
    const unknownResponse = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: unknownBody }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: unknown.fetchImpl, nowSeconds: NOW },
    ));
    expect(unknownResponse.json.code).toBe("UNKNOWN_ESCROW");
    expect(unknown.calls).toHaveLength(0);

    const wrongVault = { ...wire({ ...proof.message, vault: REGISTRY }), signature: proof.signature };
    const vaultResponse = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: wrongVault }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(vaultResponse.json.code).toBe("WRONG_VAULT");

    const mismatched = { ...proof.body, botId: `0x${"ab".repeat(32)}` };
    const bot = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: mismatched }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(bot.json.code).toBe("BOT_ID_MISMATCH");

    const otherSignature = await account(1).signTypedData({
      domain: bindingDomain(),
      types: BINDING_TYPES,
      primaryType: "AgentBVBinding",
      message: proof.message,
    });
    const signer = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: { ...proof.body, signature: otherSignature } }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(signer.json.code).toBe("SIGNER_MISMATCH");

    const expired = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: proof.body }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: proof.message.expiresAt },
    ));
    expect(expired.json.code).toBe("EXPIRED");
    expect(expired.json.code).not.toBe("BAD_SIGNATURE");

    const zero = mockUpstream({ operator: getAddress("0x0000000000000000000000000000000000000000") });
    const missingWallet = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: proof.body }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: zero.fetchImpl, nowSeconds: NOW },
    ));
    expect(missingWallet.json.code).toBe("MISSING_OR_ZERO_WALLET");

    const drifted = mockUpstream({ operator: OWNER.address });
    const mismatch = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: proof.body }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: drifted.fetchImpl, nowSeconds: NOW },
    ));
    expect(mismatch.json.code).toBe("AGENT_VAULT_MISMATCH");

    const connected = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: { ...proof.body, connectedWallet: OWNER.address } }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(connected.json.code).toBe("CONNECTED_WALLET_MISMATCH");

    const version = await read(await handleBinding(
      request("/v1/binding/verify", { method: "POST", body: { ...proof.body, version: "0" } }),
      baseEnv(),
      "/v1/binding/verify",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(version.json.code).toBe("VERSION_OUT_OF_RANGE");
  });
});

describe("pending dispute cap", () => {
  it("records migration 0002 and rejects a second row, an update, and a delete", async () => {
    const names = await env.SANCTIONS_DB.prepare("SELECT name FROM d1_migrations").all();
    expect((names.results || []).map((row) => row.name)).toContain(MIGRATION_NAME);
    const botId = deriveVersionedBotId(42n, 1n);
    await env.SANCTIONS_DB.prepare(
      "INSERT INTO phase1_pending_dispute_windows (bot_id, epoch_index, epoch_length_seconds, kind, opened_at, chain_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(botId, 3, Number(DEFAULT_EPOCH_LENGTH_SECONDS), "recovery", 30, CHAIN_ID_NUMBER).run();
    await expect(env.SANCTIONS_DB.prepare(
      "INSERT INTO phase1_pending_dispute_windows (bot_id, epoch_index, epoch_length_seconds, kind, opened_at, chain_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(botId, 3, Number(DEFAULT_EPOCH_LENGTH_SECONDS), "hostile-transfer", 31, CHAIN_ID_NUMBER).run()).rejects.toThrow(/UNIQUE/);
    await expect(env.SANCTIONS_DB.prepare(
      "UPDATE phase1_pending_dispute_windows SET kind = ? WHERE bot_id = ?",
    ).bind("hostile-transfer", botId).run()).rejects.toThrow(/append-only/);
    await expect(env.SANCTIONS_DB.prepare(
      "DELETE FROM phase1_pending_dispute_windows WHERE bot_id = ?",
    ).bind(botId).run()).rejects.toThrow(/append-only/);
    const row = await env.SANCTIONS_DB.prepare(
      "SELECT kind FROM phase1_pending_dispute_windows WHERE bot_id = ?",
    ).bind(botId).first();
    expect(row).toEqual({ kind: "recovery" });
  });

  it("shares one window across recovery and hostile transfer, then allows the next epoch", async () => {
    const length = Number(MIN_EPOCH_LENGTH_SECONDS);
    const epoch = NOW / BigInt(length);
    const next = (epoch + 1n) * BigInt(length);
    const proof = await signed({ agentId: 7n, expiresAt: next + 1000n });
    const upstream = mockUpstream();
    const open = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "recovery", epochLengthSeconds: length, timestamp: "1", epochIndex: "0" },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: upstream.fetchImpl, nowSeconds: NOW },
    ));
    expect(open.status).toBe(200);
    expect(open.json.kind).toBe("recovery");
    expect(open.json.epochIndex).toBe(epoch.toString());
    expect(open.json.cap).toBe(1);
    expect(open.json.hardRule).toBe(HARD_RULE);
    expect(open.json.epochIndex).not.toBe("0");

    const hostile = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "hostile-transfer", epochLengthSeconds: length },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(hostile.status).toBe(409);
    expect(hostile.json.code).toBe("PENDING_DISPUTE_CAP");
    expect(hostile.json.existingKind).toBe("recovery");
    expect(hostile.json.message).toBe(HARD_RULE);

    const count = await env.SANCTIONS_DB.prepare(
      "SELECT COUNT(*) AS n FROM phase1_pending_dispute_windows WHERE bot_id = ?",
    ).bind(proof.message.botId).first();
    expect(count.n).toBe(1);

    const later = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "hostile-transfer", epochLengthSeconds: length },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: next },
    ));
    expect(later.status).toBe(200);
    expect(later.json.kind).toBe("hostile-transfer");
    expect(later.json.epochIndex).toBe((epoch + 1n).toString());

    const viewed = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        search: `?botId=${proof.message.botId}&epochLengthSeconds=${length}`,
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { nowSeconds: next },
    ));
    expect(viewed.status).toBe(200);
    expect(viewed.json.used).toBe(1);
    expect(viewed.json.window.kind).toBe("hostile-transfer");
  });

  it("refuses a second length that still overlaps, and refuses an arbitrator override", async () => {
    const proof = await signed({ agentId: 8n, expiresAt: NOW + 2_592_000n });
    const first = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "recovery" },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(first.status).toBe(200);
    expect(first.json.epochLengthSeconds).toBe(Number(DEFAULT_EPOCH_LENGTH_SECONDS));

    const overlap = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "hostile-transfer", epochLengthSeconds: Number(MIN_EPOCH_LENGTH_SECONDS) },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(overlap.status).toBe(409);
    expect(overlap.json.code).toBe("PENDING_DISPUTE_CAP");

    const before = await env.SANCTIONS_DB.prepare(
      "SELECT COUNT(*) AS n FROM phase1_pending_dispute_windows WHERE bot_id = ?",
    ).bind(proof.message.botId).first();
    const blocked = mockUpstream();
    const override = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "hostile-transfer", arbitrator: true, override: true },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: blocked.fetchImpl, nowSeconds: NOW + 1n },
    ));
    expect(override.status).toBe(403);
    expect(override.json.code).toBe("NO_ARBITRATOR_OVERRIDE");
    expect(blocked.calls).toHaveLength(0);
    const after = await env.SANCTIONS_DB.prepare(
      "SELECT COUNT(*) AS n FROM phase1_pending_dispute_windows WHERE bot_id = ?",
    ).bind(proof.message.botId).first();
    expect(after.n).toBe(before.n);

    const short = await read(await handleBinding(
      request("/v1/binding/pending-dispute", { search: `?botId=${proof.message.botId}&epochLengthSeconds=86399` }),
      baseEnv(),
      "/v1/binding/pending-dispute",
    ));
    expect(short.json.code).toBe("EPOCH_LENGTH_OUT_OF_RANGE");
    const long = await read(await handleBinding(
      request("/v1/binding/pending-dispute", { search: `?botId=${proof.message.botId}&epochLengthSeconds=2592001` }),
      baseEnv(),
      "/v1/binding/pending-dispute",
    ));
    expect(long.json.code).toBe("EPOCH_LENGTH_OUT_OF_RANGE");
    const badKind = await read(await handleBinding(
      request("/v1/binding/pending-dispute", {
        method: "POST",
        body: { ...proof.body, kind: "arbitrator" },
      }),
      baseEnv(),
      "/v1/binding/pending-dispute",
      { fetchImpl: mockUpstream().fetchImpl, nowSeconds: NOW },
    ));
    expect(badKind.json.code).toBe("INVALID_DISPUTE_KIND");
  });
});
