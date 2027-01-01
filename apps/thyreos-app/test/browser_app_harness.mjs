import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "../shared/thyreos-client/version.mjs";
import {
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  deriveThyreosAddress,
  hexToBytes,
} from "../shared/thyreos-client/wallet.mjs";
import { buildAgentBvStamp } from "../src/agentBvStamp.mjs";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const INDEX_HTML = readFileSync(path.join(APP_ROOT, "public/index.html"), "utf8");
const SESSION_KEY = "thyreos-abv-stamp-history";

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get() { return "application/json"; } },
    async text() {
      return text;
    },
    async json() {
      return body;
    },
  };
}

function u64le(value) {
  const out = new Uint8Array(8);
  let n = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function u128le(value) {
  const out = new Uint8Array(16);
  let n = BigInt(value);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function anchorPayload({ sender, commitment, nonce = 0n }) {
  const bytes = new Uint8Array(120);
  bytes.set(hexToBytes(PINNED_CHAIN_ID), 0);
  bytes.set(hexToBytes(sender), 32);
  bytes.set(hexToBytes(commitment), 64);
  bytes.set(u128le(0n), 96);
  bytes.set(u64le(nonce), 112);
  return bytesToHex(bytes);
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    get length() {
      return map.size;
    },
  };
}

class FakeClassList {
  constructor(node) {
    this.node = node;
    this.tokens = new Set();
  }
  add(...names) {
    for (const name of names) this.tokens.add(name);
    this.node.className = [...this.tokens].join(" ");
  }
  remove(...names) {
    for (const name of names) this.tokens.delete(name);
    this.node.className = [...this.tokens].join(" ");
  }
  toggle(name, force) {
    const on = force === undefined ? !this.tokens.has(name) : Boolean(force);
    if (on) this.add(name);
    else this.remove(name);
    return on;
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.textContent = "";
    this.className = "";
    this.href = "";
    this.download = "";
    this.id = "";
    this.type = "";
    this.files = null;
    this.classList = new FakeClassList(this);
  }
  get innerHTML() {
    return this._innerHTML || "";
  }
  set innerHTML(value) {
    this._innerHTML = String(value ?? "");
    this.children = [];
    if (!this._innerHTML) this.textContent = "";
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "id") this.id = String(value);
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }
  removeEventListener(type, handler) {
    this.listeners[type] = (this.listeners[type] || []).filter((fn) => fn !== handler);
  }
  async click() {
    const event = { type: "click", target: this, preventDefault() {} };
    for (const handler of this.listeners.click || []) {
      await handler(event);
    }
  }
  querySelectorAll(selector) {
    const matches = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (selector === "li" && child.tagName === "LI") matches.push(child);
        if (selector === "button.copy" && child.tagName === "BUTTON" && child.classList.tokens.has("copy")) {
          matches.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
}

function createDocument() {
  const elements = new Map();
  const document = {
    hidden: false,
    listeners: {},
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tagName) {
      return new FakeElement(tagName, document);
    },
    querySelectorAll(selector) {
      const matches = [];
      for (const node of elements.values()) {
        if (selector === "button.copy" && node.tagName === "BUTTON" && node.classList.tokens.has("copy")) {
          matches.push(node);
        }
      }
      return matches;
    },
    addEventListener(type, handler) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(handler);
    },
    removeEventListener(type, handler) {
      this.listeners[type] = (this.listeners[type] || []).filter((fn) => fn !== handler);
    },
  };

  const ids = [...INDEX_HTML.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  for (const id of ids) {
    const node = new FakeElement("div", document);
    node.id = id;
    const textMatch = INDEX_HTML.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`));
    if (textMatch) node.textContent = textMatch[1].trim();
    elements.set(id, node);
  }
  const anchorDialog = elements.get("anchor-question");
  if (anchorDialog) {
    anchorDialog.tagName = "DIALOG";
    anchorDialog.open = false;
    anchorDialog.showModal = () => {
      anchorDialog.open = true;
      if (document.manualAnchorDialog) return;
      queueMicrotask(async () => {
        if (!anchorDialog.open) return;
        const text = elements.get("anchor-question-text").textContent;
        let answer = false;
        try {
          answer = typeof document.answerAnchorDialog === "function"
            ? await document.answerAnchorDialog(text) === true
            : (document.testTab ? document.testTab.confirm : globalThis.confirm)(text) === true;
        } catch {
          answer = false;
        }
        if (!anchorDialog.open) return;
        await elements.get(answer ? "anchor-question-yes" : "anchor-question-cancel").click();
      });
    };
    anchorDialog.close = () => {
      if (!anchorDialog.open) return;
      anchorDialog.open = false;
      queueMicrotask(() => {
        for (const handler of [...(anchorDialog.listeners.close || [])]) {
          handler({ type: "close", target: anchorDialog });
        }
      });
    };
  }

  const progress = elements.get("progress");
  for (const step of [1, 2, 3, 4]) {
    const item = new FakeElement("li", document);
    item.dataset.step = String(step);
    progress.appendChild(item);
  }
  elements.get("source-chain").value = "84532";
  elements.get("error").hidden = true;
  elements.get("wallet-box").hidden = true;
  elements.get("receipt").hidden = true;
  elements.get("lookup-result").hidden = true;
  elements.get("rewards-panel").hidden = true;
  elements.get("persist-box").hidden = true;
  return document;
}

const chainSubmissions = new WeakMap();
export function countChainSubmissions(chain) {
  return chainSubmissions.get(chain.txs) || 0;
}

function createChainMock({ rewardsEnabled = false } = {}) {
  const txs = new Map();
  let lastAnchor = null;
  let reserved = null;

  function rememberAnchor({ sender, commitment, nonce }) {
    const message = buildAnchorMessage({
      chainIdHex: PINNED_CHAIN_ID,
      senderAddress: sender,
      commitment,
      nonce,
    });
    const tx = bytesToHex(computeAnchorTxId(message));
    const record = {
      tx,
      included: true,
      payload: anchorPayload({ sender, commitment, nonce: BigInt(nonce) }),
      blockHeight: 7,
      height: 7,
      confirmations: 100,
      finality: "final",
      commitment,
    };
    chainSubmissions.set(txs, (chainSubmissions.get(txs) || 0) + 1);
    txs.set(tx, record);
    lastAnchor = record;
    return record;
  }

  class MockWebSocket {
    constructor() {
      this.readyState = 0;
      this.listeners = { open: [], message: [], error: [], close: [] };
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatch("open", {});
        this.dispatch("message", {
          data: JSON.stringify({
            type: "challenge",
            chainId: PINNED_CHAIN_ID,
            challenge: "ab".repeat(32),
          }),
        });
      });
    }
    addEventListener(type, handler) {
      this.listeners[type].push(handler);
    }
    dispatch(type, event) {
      for (const handler of this.listeners[type] || []) handler(event);
    }
    send(text) {
      const payload = JSON.parse(text);
      const sender = bytesToHex(deriveThyreosAddress(hexToBytes(payload.publicKey)));
      const record = rememberAnchor({
        sender,
        commitment: String(payload.commitment || "").toLowerCase(),
        nonce: Number(payload.nonce || 0),
      });
      queueMicrotask(() => {
        this.dispatch("message", { data: JSON.stringify({ ok: true, tx: record.tx }) });
      });
    }
    close() {
      this.readyState = 3;
      this.dispatch("close", {});
    }
  }

  async function fetchImpl(url, init = {}) {
    const href = String(url);
    const method = String(init.method || "GET").toUpperCase();
    if (href === "/api/rewards/status") {
      return jsonResponse({ ok: true, enabled: rewardsEnabled, disclaimer: "testnet" });
    }
    if (href === "/api/rewards/rules") {
      return jsonResponse({ disclaimer: "testnet", rewards: [] });
    }
    if (href === "/api/rewards/challenges" && method === "POST") {
      const body = JSON.parse(init.body || "{}");
      return jsonResponse({
        challengeId: "ch_000001",
        message: JSON.stringify({
          app: "agent-bv",
          domain: `thyreos/rewards/${body.purpose || "session"}/v1`,
          purpose: body.purpose || "session",
        }),
      }, 201);
    }
    if (href === "/api/rewards/challenges/ch_000001/complete" && method === "POST") {
      return jsonResponse({
        purpose: "session",
        builderId: "bld_000001",
        sessionToken: "sess_" + "ab".repeat(24),
      });
    }
    if (href === "/api/rewards/builder") {
      return jsonResponse({
        builderId: "bld_000001",
        allowance: { routineRemaining24h: "13000", seasonRemaining: "298000" },
        capReached: false,
        recentActions: [],
      });
    }
    if (href === "/api/rewards/actions" && method === "POST") {
      const body = JSON.parse(init.body || "{}");
      const issuedAt = Math.floor(Date.now() / 1000);
      const built = buildAgentBvStamp({
        botId: body.details?.botId || "history-bot",
        fingerprint: "602de00ab71a7f6acda84bfe700b2877e85d6bb59f362b204f5ad2ee06c2604f",
        sourceChainId: 84532,
        attestorHex: body.sender,
        issuedAt,
        expiresAt: issuedAt + 86400,
        sequence: 1,
        allowlistEpoch: 1,
        denied: 0,
        erc8004: body.details?.erc8004 ?? null,
      });
      reserved = {
        actionId: "act_000001",
        status: "reserved",
        commitment: built.commitmentHex,
        stamp: {
          botId: built.stamp.botId,
          fingerprint: bytesToHex(built.stamp.fingerprintHash),
          sourceChainId: built.stamp.sourceChainId,
          attestorHex: bytesToHex(built.stamp.attestor),
          issuedAt: built.stamp.issuedAt,
          expiresAt: built.stamp.expiresAt,
          sequence: built.stamp.sequence,
          allowlistEpoch: built.stamp.allowlistEpoch,
          denied: built.stamp.denied,
          erc8004: built.stamp.erc8004
            ? {
                agentId: built.stamp.erc8004.agentId,
                registry: bytesToHex(built.stamp.erc8004.registry),
              }
            : null,
          thyreosChainId: bytesToHex(built.stamp.thyreosChainId),
        },
        rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "reserved" }],
        bindingRecord: { builderId: "bld_000001" },
      };
      return jsonResponse(reserved, 201);
    }
    if (href === "/api/rewards/actions/act_000001/submission" && method === "POST") {
      return jsonResponse({
        actionId: "act_000001",
        status: "pending",
        tx: lastAnchor?.tx,
        rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "pending" }],
      }, 202);
    }
    if (href === "/api/rewards/actions/act_000001") {
      return jsonResponse({
        actionId: "act_000001",
        status: "paid",
        rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "paid" }],
      });
    }
    if (href === "/api/thyreos/height") {
      return jsonResponse({ chainId: PINNED_CHAIN_ID, networkId: PINNED_NETWORK_ID, height: 7 });
    }
    const balance = href.match(/^\/api\/thyreos\/balance\/([0-9a-fA-F]+)$/);
    if (balance) return jsonResponse({ amount: "1000", height: 7 });
    const nonce = href.match(/^\/api\/thyreos\/nonce\/([0-9a-fA-F]+)$/);
    if (nonce) return jsonResponse({ confirmed: 0, pending: 0 });
    const tx = href.match(/^\/api\/thyreos\/tx\/([0-9a-fA-F]+)$/);
    if (tx) {
      const record = txs.get(tx[1].toLowerCase());
      if (!record) {
        return jsonResponse({
          confirmations: 0,
          height: 7,
          included: false,
          label: "probabilistic pending",
          tx: tx[1].toLowerCase(),
        });
      }
      return jsonResponse(record);
    }
    const finality = href.match(/^\/api\/thyreos\/finality\/([0-9a-fA-F]+)$/);
    if (finality) return jsonResponse({ confirmations: 100, label: "final", finality: "final" });
    if (href === "/api/faucet/drip") return jsonResponse({ ok: true });
    return jsonResponse({ error: `unmocked ${href}` }, 500);
  }

  return { fetchImpl, MockWebSocket, txs, getReserved: () => reserved };
}

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for the app.");
}

let isolatedTabCount = 0;
async function loadBrowserApp({ rewardsEnabled = false, sessionStorage, chain = null, localStorage = null, isolated = false }) {
  const document = createDocument();
  localStorage = localStorage || createMemoryStorage();
  const activeChain = chain || createChainMock({ rewardsEnabled });
  const previous = {
    document: globalThis.document,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    location: globalThis.location,
    confirm: globalThis.confirm,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
  };
  const windowListeners = {};
  globalThis.document = document;
  globalThis.sessionStorage = sessionStorage;
  globalThis.localStorage = localStorage;
  globalThis.fetch = activeChain.fetchImpl;
  globalThis.WebSocket = activeChain.MockWebSocket;
  globalThis.location = { host: "127.0.0.1:4179", protocol: "http:", href: "http://127.0.0.1:4179/" };
  globalThis.confirm = () => true;
  globalThis.addEventListener = (type, handler) => {
    if (!windowListeners[type]) windowListeners[type] = [];
    windowListeners[type].push(handler);
  };
  globalThis.removeEventListener = (type, handler) => {
    windowListeners[type] = (windowListeners[type] || []).filter((fn) => fn !== handler);
  };

  const dir = mkdtempSync(path.join(tmpdir(), "abv-history-"));
  const outfile = path.join(dir, "app.bundle.js");
  // Separate tabs in one Node process: give each bundle its own browser globals.
  let tab = null;
  let tabGlobal = null;
  if (isolated) {
    tab = {
      document,
      sessionStorage,
      localStorage,
      fetch: activeChain.fetchImpl,
      WebSocket: activeChain.MockWebSocket,
      location: globalThis.location,
      confirm: () => true,
      addEventListener: (...args) => globalThis.addEventListener(...args),
      removeEventListener: (...args) => globalThis.removeEventListener(...args),
    };
    document.testTab = tab;
    tabGlobal = "__abvTestTab" + (++isolatedTabCount) + "_" + Math.random().toString(36).slice(2);
    globalThis[tabGlobal] = new Proxy({}, {
      get(_, key) {
        if (Object.prototype.hasOwnProperty.call(tab, key)) return tab[key];
        const value = Reflect.get(globalThis, key, globalThis);
        return typeof value === "function" && ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "queueMicrotask", "addEventListener", "removeEventListener", "fetch"].includes(key)
          ? value.bind(globalThis) : value;
      },
      set(_, key, value) {
        if (Object.prototype.hasOwnProperty.call(tab, key)) tab[key] = value;
        else globalThis[key] = value;
        return true;
      },
      has(_, key) { return Object.prototype.hasOwnProperty.call(tab, key) || key in globalThis; },
    });
  }
  await esbuild.build({
    absWorkingDir: APP_ROOT,
    ...(isolated ? {
      define: Object.fromEntries(["globalThis", "document", "sessionStorage", "localStorage", "confirm", "location", "WebSocket", "fetch"].map((name) =>
        [name, name === "globalThis" ? "globalThis." + tabGlobal : "globalThis." + tabGlobal + "." + name])),
    } : {}),
    entryPoints: [path.join(APP_ROOT, "src/browserApp.mjs")],
    bundle: true,
    outfile,
    format: "esm",
    platform: "browser",
    alias: {
      "@noble/hashes/sha3": path.join(APP_ROOT, "node_modules/@noble/hashes/sha3.js"),
      "@noble/hashes/sha3.js": path.join(APP_ROOT, "node_modules/@noble/hashes/sha3.js"),
    },
  });
  await import(`${pathToFileURL(outfile).href}?t=${Date.now()}-${Math.random()}`);
  await waitFor(() => document.getElementById("status").textContent);
  return {
    document,
    chain: activeChain,
    sessionStorage,
    localStorage,
    tab,
    async fireBeforeUnload() {
      const event = {
        type: "beforeunload",
        defaultPrevented: false,
        returnValue: undefined,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      for (const handler of windowListeners.beforeunload || []) {
        await handler(event);
      }
      return event;
    },
    async cleanup() {
      // Receipt refresh waits 2s before the first finality poll. Keep the mock
      // fetch in place until that poll can finish, or the loop retries for 120s.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      // A pending reward keeps the app's status watcher scheduled (15s and up).
      // Hide the page so the watcher pauses and clears that timer, the same way
      // it does in a hidden browser tab, or the test process never exits.
      document.hidden = true;
      for (const handler of document.listeners?.visibilitychange || []) {
        handler({ type: "visibilitychange", target: document });
      }
      rmSync(dir, { recursive: true, force: true });
      if (isolated) {
        // Keep the proxy until timers settle; other isolated tabs have their own globals.
      }
      globalThis.document = previous.document;
      globalThis.sessionStorage = previous.sessionStorage;
      globalThis.localStorage = previous.localStorage;
      globalThis.fetch = previous.fetch;
      globalThis.WebSocket = previous.WebSocket;
      globalThis.location = previous.location;
      globalThis.confirm = previous.confirm;
      globalThis.addEventListener = previous.addEventListener;
      globalThis.removeEventListener = previous.removeEventListener;
    },
  };
}

async function anchorStamp(app, { botId, fingerprint, erc8004 = false } = {}) {
  const { document } = app;
  await document.getElementById("create-wallet").click();
  await waitFor(() => document.getElementById("wallet-address").textContent);
  document.getElementById("bot-id").value = botId;
  document.getElementById("fingerprint").value = fingerprint;
  if (erc8004) {
    document.getElementById("erc8004-agent-id").value = "1";
    document.getElementById("erc8004-registry").value = "0x1111111111111111111111111111111111111111";
  }
  await document.getElementById("anchor").click();
  await waitFor(() => document.getElementById("receipt-tx").textContent);
  await waitFor(() => {
    const raw = app.sessionStorage.getItem(SESSION_KEY);
    return raw && JSON.parse(raw).length > 0;
  });
}

async function clickHistoryAndLookup(app) {
  const list = app.document.getElementById("session-list");
  const button = list.children[0]?.children[0];
  assert.equal(Boolean(button), true);
  await button.click();
  await app.document.getElementById("lookup").click();
  await waitFor(() => app.document.getElementById("lookup-result").textContent);
  return app.document.getElementById("lookup-result").textContent;
}

function readHistory(sessionStorage) {
  return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "[]");
}

function toLegacyHistory(sessionStorage) {
  const history = readHistory(sessionStorage);
  for (const entry of history) {
    const hex = String(entry.preimage?.thyreosChainId || "");
    if (/^[0-9a-f]{64}$/.test(hex)) {
      const bytes = hexToBytes(hex);
      const indexed = {};
      for (let i = 0; i < bytes.length; i += 1) indexed[i] = bytes[i];
      entry.preimage.thyreosChainId = indexed;
    }
    delete entry.preimage.attestorHex;
    delete entry.preimage.attestor;
  }
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(history));
  return history;
}


export {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
  anchorStamp,
  clickHistoryAndLookup,
  readHistory,
  toLegacyHistory,
  SESSION_KEY,
};
