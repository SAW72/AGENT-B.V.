// Stuck reservation recovery, against the real rewards service code.
// The app bundle runs in the harness DOM. Its /api/rewards/* calls go through the
// app's real Worker relay (src/rewardsRelay.mjs), which signs and forwards them to
// the real service HTTP handler (services/thyreos-rewards, SAW72/AGENT-B.V. main).
// The chain is simulated on both sides. Nothing here touches the live testnet.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  createChainMock,
  countChainSubmissions,
  waitFor,
  loadBrowserApp,
  readHistory,
} from "./browser_app_harness.mjs";
import { handleRewardsRequest } from "../src/rewardsRelay.mjs";
import { createThyreosRelayHandler } from "../shared/thyreos-client/relay.mjs";
import { REWARDS_RESERVATION_STORE_KEY } from "../src/rewardsClient.mjs";

const testDir = path.dirname(new URL(import.meta.url).pathname);
const serviceCandidates = [
  path.resolve(testDir, "../../services/thyreos-rewards"),
  path.resolve(testDir, "../../../services/thyreos-rewards"),
];
const SERVICE_DIR =
  process.env.THYREOS_REWARDS_SERVICE_DIR ||
  serviceCandidates.find((dir) => existsSync(path.join(dir, "src", "http.mjs"))) ||
  serviceCandidates[1];

async function loadService() {
  const src = (f) => pathToFileURL(path.join(SERVICE_DIR, "src", f)).href;
  if (!existsSync(path.join(SERVICE_DIR, "src", "http.mjs"))) {
    throw new Error("Real rewards service code not found at " + SERVICE_DIR + ". Set THYREOS_REWARDS_SERVICE_DIR.");
  }
  const [constants, auth, crypto, http, ledger, signer, storage] = await Promise.all([
    import(src("constants.mjs")),
    import(src("auth.mjs")),
    import(src("crypto.mjs")),
    import(src("http.mjs")),
    import(src("ledger.mjs")),
    import(src("signer.mjs")),
    import(src("storage.mjs")),
  ]);
  return { constants, auth, crypto, http, ledger, signer, storage };
}

function serviceChain(PINNED_CHAIN_ID, PINNED_NETWORK_ID) {
  const nonces = new Map();
  const balances = new Map();
  const txs = new Map();
  return {
    nonces,
    setBalance: (a, v) => balances.set(a, BigInt(v)),
    putTx: (t, i) => txs.set(t, i),
    async getHeight() { return { chainId: PINNED_CHAIN_ID, networkId: PINNED_NETWORK_ID, height: 3200000 }; },
    async getBalance(a) { return { address: a, amount: balances.get(a) ?? 0n, height: 3200000 }; },
    async getNonce(a) { const n = nonces.get(a) ?? 0; return { address: a, confirmed: n, pending: n, next: n }; },
    async getTransaction(tx) {
      const f = txs.get(tx);
      if (!f) return { tx, reportedTx: tx, included: false, includedExplicit: true, finality: "pending", confirmations: 0 };
      return { tx, reportedTx: tx, includedExplicit: true, blockHeight: 3200050, height: 3200060, ...f };
    },
    async getFinality(tx) {
      const f = txs.get(tx);
      if (!f || !f.included) return { tx, reportedTx: tx, included: false, includedExplicit: true, confirmations: 0, height: 3200060, label: "pending" };
      return { tx, reportedTx: tx, included: true, includedExplicit: true, confirmations: 4, height: 3200060, label: "NODE-CLAIMED FINAL", failed: false };
    },
  };
}

const APP_SECRET = "local-test-secret-agent-bv-only";
const OP_SECRET = "local-test-operator-secret-only";

async function startRealService({ livePayout = false } = {}) {
  const m = await loadService();
  const { PINNED_CHAIN_ID, PINNED_NETWORK_ID, REWARDS_SIGN_CONTEXT } = m.constants;
  let clock = Date.now();
  const chain = serviceChain(PINNED_CHAIN_ID, PINNED_NETWORK_ID);
  const reserve = m.crypto.generateTestnetKeypair();
  const sk = m.crypto.generateTestnetKeypair();
  const signer = m.signer.createTestnetSigner({ publicKey: sk.publicKey, secretKey: sk.secretKey });
  const storage = new m.storage.MemoryStorage();
  const service = new m.ledger.RewardsService({
    storage,
    chainClient: chain,
    signer,
    broadcaster: livePayout
      ? { liveEnabled: true, async submitTransfer(signed) { chain.putTx(signed.tx, { included: true, failed: false, finality: "NODE-CLAIMED FINAL", confirmations: 4 }); return { tx: signed.tx }; } }
      : { liveEnabled: false, async submitTransfer() { throw new Error("disabled"); } },
    now: () => clock,
  });
  const handler = m.http.createRewardsHttpHandler({
    service,
    appSecrets: { "agent-bv": APP_SECRET, "other-app": "local-other-app" },
    operatorSecrets: { "op-test": OP_SECRET },
  });
  async function admin(pathname, body) {
    const rawBody = JSON.stringify(body);
    const ts = String(Math.floor(clock / 1000));
    const nonce = m.crypto.randomHex(16);
    const sig = m.auth.signAdminRequest(OP_SECRET, { operatorId: "op-test", method: "POST", pathAndQuery: pathname, timestamp: ts, nonce, rawBody });
    const res = await handler(new Request("https://rewards.example" + pathname, {
      method: "POST",
      headers: { "x-rewards-operator": "op-test", "x-rewards-timestamp": ts, "x-rewards-nonce": nonce, "x-rewards-signature": sig, "content-type": "application/json" },
      body: rawBody,
    }));
    const json = await res.json();
    assert.equal(res.status, 200, pathname + " " + JSON.stringify(json));
    return json;
  }
  chain.setBalance(reserve.address, "800000");
  chain.setBalance(signer.address, "200000");
  await admin("/v1/admin/season", { seasonId: "season_01", status: "open", reserveAddress: reserve.address, payoutWalletAddress: signer.address, maxFeePerPayout: "0" });
  await admin("/v1/admin/pause", { paused: false, reason: "local test" });

   const log = [];
    let svcBrowser = null;
  // Fault plan: drop the reply of the next POST to a matching service path after the service handled it.
  const faults = { dropReplyFor: null, dropAllRepliesFor: null, dropSubmissionReplies: false, dropSubmissionBefore: false, readFault: null };
  let appChain = null;
  const mirror = () => {
    if (!appChain) return;
    for (const [tx, rec] of appChain.txs) {
      const sender = rec.payload.slice(64, 128);
      chain.putTx(tx, {
        included: true,
        failed: false,
        payload: rec.payload,
        commitment: rec.payload.slice(128, 192),
        sender,
        amount: "0",
        blockHeight: 3200050,
        confirmations: 4,
        finality: "NODE-CLAIMED FINAL",
      });
      chain.nonces.set(sender, Math.max(chain.nonces.get(sender) ?? 0, 1));
    }
  };
  const upstream = async (url, init = {}) => {
    mirror();
    const u = new URL(String(url));
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    if (faults.expireBeforeSubmission && method === "POST" && /\/submission$/.test(u.pathname)) {
      faults.expireBeforeSubmission = false;
      await faults.onExpireBeforeSubmission?.();
    }
    if (faults.readFault && method === "GET" && faults.readFault.path.test(u.pathname)) {
      const mode = faults.readFault.mode;
      log.push({ method, path: u.pathname, status: 0, dropped: true, idempotencyKey: "", replayed: false, body: {}, readFault: mode });
      if (mode === "drop") throw new TypeError("simulated dropped connection");
      if (mode === "5xx") return new Response(JSON.stringify({ error: { code: "internal", message: "simulated" } }), { status: 503, headers: { "content-type": "application/json" } });
      if (mode === "timeout") {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 20000);
          init.signal?.addEventListener?.("abort", () => { clearTimeout(t); resolve(); });
        });
        throw new TypeError("simulated timeout");
      }
    }
    if (faults.dropKey && method === "POST" && u.pathname === "/v1/actions" && headers.get("idempotency-key") === faults.dropKey) {
      log.push({ method, path: u.pathname, status: 0, dropped: true, blockedBeforeService: true, idempotencyKey: faults.dropKey, replayed: false, body: {}, requestBody: init.body });
      throw new TypeError("simulated lost request");
    }
    if (faults.dropSubmissionBefore && method === "POST" && /\/submission$/.test(u.pathname)) {
      faults.dropSubmissionBefore = false;
      log.push({ method, path: u.pathname, status: 0, dropped: true, idempotencyKey: "", replayed: false, body: {} });
      throw new TypeError("simulated lost request");
    }
    if (method === "POST" && u.pathname === "/v1/actions" && faults.rateLimitAnyNewKey &&
        (headers.get("idempotency-key") || "") !== faults.rateLimitAnyNewKey) {
      const body = { error: { code: "rate_limited", message: "limited" } };
      log.push({ method, path: u.pathname, status: 429, idempotencyKey: headers.get("idempotency-key") || "", replayed: false, body, dropped: false, retryAfter: "600" });
      return new Response(JSON.stringify(body), { status: 429, headers: { "content-type": "application/json", "Retry-After": "600" } });
    }
    if (method === "POST" && u.pathname === "/v1/actions" && faults.rejectReplacement &&
        log.filter((e) => e.method === "POST" && e.path === "/v1/actions").length >= faults.rejectReplacement) {
      const body = { error: { code: "expired", message: "raw expiry" } };
      log.push({ method, path: u.pathname, status: 410, idempotencyKey: headers.get("idempotency-key") || "", replayed: false, body, dropped: false });
      return new Response(JSON.stringify(body), { status: 410, headers: { "content-type": "application/json" } });
    }
    const res = await handler(new Request("https://rewards.example" + u.pathname + u.search, {
      method,
      headers,
      body: method === "GET" ? undefined : init.body,
    }));
    const text = await res.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
    const entry = {
      method,
      path: u.pathname,
      idempotencyKey: headers.get("idempotency-key") || "",
      status: res.status,
      replayed: res.headers.get("idempotency-replayed") === "true",
      body,
      dropped: false,
    };
    if (method === "POST" && u.pathname === "/v1/actions") {
      entry.requestBody = init.body;
      entry.retryAfter = res.headers.get("Retry-After");
      if (svcBrowser) {
        entry.savedAtResponse = JSON.parse(globalThis.localStorage?.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}");
      }
    }
    log.push(entry);
    if (faults.dropAllRepliesFor && method === "POST" && faults.dropAllRepliesFor.test(u.pathname)) {
      entry.dropped = true;
      throw new TypeError("simulated lost reply");
    }
    if (faults.dropSubmissionReplies && method === "POST" && /\/submission$/.test(u.pathname)) {
      faults.dropSubmissionReplies = false;
      entry.dropped = true;
      throw new TypeError("simulated lost reply");
    }
    if (faults.dropReplyFor && method === "POST" && faults.dropReplyFor.test(u.pathname)) {
      faults.dropReplyFor = null;
      entry.dropped = true;
      throw new TypeError("simulated lost reply");
    }
    if (faults.transform) {
      const changed = await faults.transform({ method, path: u.pathname, status: res.status, body });
      if (changed) return new Response(JSON.stringify(changed), { status: res.status, headers: res.headers });
    }
    if (res.status === 429 && faults.retryAfter !== undefined) {
      const changedHeaders = new Headers(res.headers);
      if (faults.retryAfter === null) changedHeaders.delete("Retry-After");
      else changedHeaders.set("Retry-After", faults.retryAfter);
      return new Response(text, { status: res.status, headers: changedHeaders });
    }
    return new Response(text, { status: res.status, headers: res.headers });
  };

  const result = {
    service, chain, log, faults, upstream, admin,
    setAppChain: (c) => { appChain = c; },
    advance: (ms) => { clock += ms; },
    state: () => service._loadState(),
    REWARDS_SIGN_CONTEXT,
    get browser() { return svcBrowser; },
    set browser(v) { svcBrowser = v; },
  };
  return result;
}

function wireAppToService(chain, svc) {
  const original = chain.fetchImpl;
  const realFetch = globalThis.fetch;
  const env = {
    REWARDS_ENABLED: "true",
    REWARDS_API_BASE: "https://rewards.example",
    REWARDS_APP_SECRET: APP_SECRET,
  };
  const wrapped = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith("/api/rewards/")) {
      const isReservation = href === "/api/rewards/actions" && String(init.method || "GET").toUpperCase() === "POST";
      if (isReservation && svc.browser) {
        svc.browser.requests.push({ key: new Headers(init.headers || {}).get("Idempotency-Key"), body: init.body, at: Date.now() });
        if (svc.browser.workerLimit) return svc.browser.workerLimit();
      }
      const relayed = await handleRewardsRequest(new Request("http://localhost" + href, { ...init, signal: undefined }), env, svc.upstream);
      if (isReservation && svc.browser) {
        svc.browser.responses.push({ status: relayed.status, retryAfter: relayed.headers.get("Retry-After") });
      }
      return relayed;
    }
    return original(url, init);
  };
  chain.fetchImpl = wrapped;
  svc.setAppChain(chain);
  // The harness sets globalThis.fetch to chain.fetchImpl when the app loads.
  return { chain, realFetch };
}

const registrations = (svc) => svc.log.filter((e) => e.method === "POST" && e.path === "/v1/actions");

async function ledgerSummary(svc) {
  const st = await svc.state();
  return {
    actions: Object.values(st.actions).map((a) => ({ id: a.actionId, tx: a.tx })),
    rewards: Object.values(st.rewards).map((r) => ({ id: r.rewardId, actionId: r.actionId, rule: r.rule, status: r.status, reason: r.reason })),
  };
}

async function createAndSignIn(app, svc) {
  const d = app.document;
  await d.getElementById("create-wallet").click();
  await waitFor(() => d.getElementById("wallet-address").textContent);
  const address = d.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
  await svc.admin("/v1/admin/builders", { payoutWallet: address, humanCheckPassed: true });
  await waitFor(() => d.getElementById("rewards-panel").hidden === false);
  await d.getElementById("rewards-sign-in").click();
  await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));
  return address;
}

async function anchor(app, botId, fingerprint) {
  const d = app.document;
  d.getElementById("bot-id").value = botId;
  d.getElementById("fingerprint").value = fingerprint;
  await d.getElementById("anchor").click();
  await waitFor(() => d.getElementById("anchor").disabled === false && /Anchor included\.|did not finish|not repeated|This attempt sent nothing\./.test(d.getElementById("anchor-progress").textContent), 20000);
}

const rewardsText = (app) => app.document.getElementById("rewards-state").textContent;

describe("stuck rewards reservation recovery against the real service", () => {
  it("lost reservation reply, retry gets the same reservation, stamp anchors once, next reward works, never pays twice", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropReplyFor = /^\/v1\/actions$/;
      await anchor(app, "stuck-bot", "77".repeat(32));
      const regs = registrations(svc);
      assert.equal(regs.length, 2, "the lost reply was retried with the same key before anchoring");
      assert.equal(regs[1].idempotencyKey, regs[0].idempotencyKey);
      assert.equal(regs[1].replayed, true, "service replayed the original reservation");
      assert.equal(regs[1].body.actionId, regs[0].body.actionId);
      let led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1, "service recorded one reservation");
      assert.equal(chain.txs.size, 1, "stamp anchored once");
      assert.ok(led.actions[0].tx, "the rewarded anchor was reported");
      assert.ok(["pending", "review", "approved", "paid"].includes(led.rewards[0].status), "reward status " + led.rewards[0].status);
      assert.equal(Object.keys(JSON.parse(app.localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}")).length, 0, "key dropped once settled");

      // The wallet's next reward works (A2 after the first-time reward).
      await anchor(app, "next-bot", "88".repeat(32));
      led = await ledgerSummary(svc);
      // The first-time reward is still pending, so the service may hold the next one
      // with first_action_in_progress. Either way nothing is reserved or paid twice.
      assert.ok(led.actions.length <= 2, rewardsText(app));
      if (led.actions.length === 1) assert.equal(rewardsText(app), TEXT_FIRST_NORMAL);
      assert.equal(chain.txs.size, 2);
      assert.equal(led.rewards.filter((r) => r.status === "paid").length, 0);
      console.log("LOST_REPLY_RETRY", JSON.stringify({ led, regs: regs.map((r) => ({ key: r.idempotencyKey, status: r.status, replayed: r.replayed })) }));
    } finally {
      await app.cleanup();
    }
  });

  it("reload after a lost reservation reply recovers the same reservation with the saved key", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const sessionStorage = createMemoryStorage();
    const localStorage = createMemoryStorage();
    const password = "reload-test-password-1";
    const first = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    let address;
    try {
      address = await createAndSignIn(first, svc);
      first.document.getElementById("wallet-password").value = password;
      await first.document.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(first.document.getElementById("status").textContent));
      // Every reservation reply is lost, and the user chooses to go on without the reward.
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => true;
      await anchor(first, "reload-bot", "99".repeat(32));
      assert.equal((await ledgerSummary(svc)).actions.length, 1);
      assert.equal(chain.txs.size, 1);
      assert.equal(rewardsText(first), "This stamp was saved without a reward. Anchor a different stamp to earn a reward.");
    } finally {
      await first.cleanup();
    }
    const savedBefore = JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}");
    assert.equal(Object.values(savedBefore).length, 1, "saved key survives in localStorage");

    const reloaded = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    try {
      svc.faults.dropAllRepliesFor = null;
      const d = reloaded.document;
      d.getElementById("wallet-password").value = password;
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
      await waitFor(() => d.getElementById("rewards-panel").hidden === false);
      await d.getElementById("rewards-sign-in").click();
      await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));

      await anchor(reloaded, "reload-bot", "99".repeat(32));
      const regs = registrations(svc);
      assert.equal(regs[regs.length - 1].idempotencyKey, regs[0].idempotencyKey, "retry after reload reused the saved key");
      assert.equal(regs[regs.length - 1].replayed, true, "service replayed the original reservation");
      assert.equal(chain.txs.size, 1, "retry after reload did not anchor again");
      let led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1);
      assert.equal(led.rewards[0].status, "rejected");

      await anchor(reloaded, "after-reload-bot", "aa".repeat(32));
      led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 2, rewardsText(reloaded));
      const next = led.rewards.find((r) => r.actionId === led.actions[1].id);
      assert.ok(["pending", "review", "approved", "paid"].includes(next.status), "next reward status " + next.status);
      assert.equal(chain.txs.size, 2);
      assert.equal(led.rewards.filter((r) => r.status === "paid").length, 0);
      console.log("RELOAD_RETRY", JSON.stringify({ led, regs: regs.map((r) => ({ key: r.idempotencyKey, status: r.status, replayed: r.replayed })) }));
    } finally {
      await reloaded.cleanup();
    }
  });
});

// QA follow-up on 0ac06cab. Real rewards service code, simulated chain.
import { clickHistoryAndLookup } from "./browser_app_harness.mjs";

const TEXT_SAVED_WITHOUT_REWARD = "This stamp was saved without a reward. Anchor a different stamp to earn a reward.";
const TEXT_REPORT_UNCONFIRMED =
  "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.";
const TEXT_NOT_ANCHORED =
  "The stamp was not anchored because the rewards service did not confirm a reservation. Try again in a minute.";
const RELEASE_WAIT =
  "The rewards service releases an expired reservation on its next check, usually within 10 minutes, or later if it cannot read the chain.";

function payoutCount(st) {
  return Object.values(st.payoutBatches || {}).length;
}

async function lookupTx(app, tx) {
  const d = app.document;
  const entry = readHistory(app.sessionStorage).find((h) => h.tx === tx);
  d.getElementById("lookup-tx").value = tx;
  d.getElementById("lookup-json").value = entry ? JSON.stringify(entry.preimage) : "";
  d.getElementById("lookup-bot").value = "";
  d.getElementById("lookup-fingerprint").value = "";
  await d.getElementById("lookup").click();
  await waitFor(() => d.getElementById("lookup-result").textContent);
  await new Promise((r) => setTimeout(r, 100));
  return d.getElementById("lookup-result").textContent;
}

async function signInAgain(app) {
  const d = app.document;
  await d.getElementById("rewards-sign-in").click();
  await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));
}

describe("QA follow-up against the real rewards service", () => {
  it("P1: retry after going on without the reward keeps the earlier history entry verified, also after reload", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const sessionStorage = createMemoryStorage();
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "p1-bot", "51".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      assert.equal(chain.txs.size, 1);
      const tx = [...chain.txs.keys()][0];
      const before = await lookupTx(app, tx);
      assert.match(before, /Verified match/, before);

      await anchor(app, "p1-bot", "51".repeat(32));
      assert.equal(chain.txs.size, 1, "retry did not anchor again");
      const after = await lookupTx(app, tx);
      assert.match(after, /Verified match/, "history entry changed after retry: " + after);
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1);
      assert.equal(led.rewards.filter((r) => r.status === "paid").length, 0);
    } finally {
      await app.cleanup();
    }
    const reloaded = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    try {
      const again = await lookupTx(reloaded, [...chain.txs.keys()][0]);
      assert.match(again, /Verified match/, "history entry wrong after reload: " + again);
    } finally {
      await reloaded.cleanup();
    }
  });

  it("P2: a different bot id after a lost reservation reply settles the earlier anchored reservation first", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "p2-bot", "52".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      await anchor(app, "p2-other-bot", "53".repeat(32));
      const led = await ledgerSummary(svc);
      assert.equal(led.rewards[0].status, "rejected", "earlier reservation settled");
      assert.equal(led.actions.length, 2, "different action reserved: " + rewardsText(app));
      const next = led.rewards.find((r) => r.actionId === led.actions[1].id);
      assert.ok(["pending", "review", "approved", "paid"].includes(next.status), "next reward " + next.status);
      assert.equal(chain.txs.size, 2);
      assert.equal(payoutCount(await svc.state()), 0);
    } finally {
      await app.cleanup();
    }
  });

  it("P2: while the service holds an earlier first reward, the block has its own message", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      await anchor(app, "held-bot", "54".repeat(32));
      let led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1, rewardsText(app));
      await anchor(app, "held-other-bot", "55".repeat(32));
      led = await ledgerSummary(svc);
      if (led.actions.length === 1) {
        assert.equal(rewardsText(app), TEXT_FIRST_NORMAL);
        assert.doesNotMatch(rewardsText(app), /saved without a reward\. Anchor|anchor again in a minute/);
      }
      assert.equal(chain.txs.size, 2, "the blocked stamp is still anchored unrewarded");
      const regs = registrations(svc).filter((r) => r.body?.actionId !== led.actions[0].id);
      assert.ok(regs.length <= 2, "no retry loop on the block: " + regs.length);
    } finally {
      await app.cleanup();
    }
  });

  it("P6: lost report reply shows the check-again message, and retrying reports the same transaction", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionReplies = true;
      await anchor(app, "p6-bot", "56".repeat(32));
      assert.equal(rewardsText(app), TEXT_REPORT_UNCONFIRMED);
      assert.equal(chain.txs.size, 1);
      await anchor(app, "p6-bot", "56".repeat(32));
      assert.equal(chain.txs.size, 1, "retry did not anchor again");
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1);
      assert.ok(led.actions[0].tx, "submission recorded on retry");
      assert.ok(["pending", "review", "approved", "paid"].includes(led.rewards[0].status), led.rewards[0].status);
      const tx = [...chain.txs.keys()][0];
      assert.match(await lookupTx(app, tx), /Verified match/);
    } finally {
      await app.cleanup();
    }
  });

  it("P6: reservation never confirmed and user declines: nothing anchored, key kept", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      let asked = "";
      globalThis.confirm = (msg) => { asked = String(msg); return false; };
      await anchor(app, "decline-bot", "57".repeat(32));
      assert.match(asked, /Anchor it without a reward\?/);
      assert.equal(chain.txs.size, 0, "declined, so nothing anchored");
      assert.equal(app.document.getElementById("error").textContent, TEXT_NOT_ANCHORED);
      const regs = registrations(svc);
      assert.equal(regs.length, 3, "bounded retries: " + regs.length);
      assert.ok(regs.every((r) => r.idempotencyKey === regs[0].idempotencyKey));
      globalThis.confirm = () => true;
      svc.faults.dropAllRepliesFor = null;
      await anchor(app, "decline-bot", "57".repeat(32));
      const regs2 = registrations(svc);
      assert.equal(regs2[3].idempotencyKey, regs[0].idempotencyKey, "later try reused the saved key");
      assert.equal(chain.txs.size, 1);
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1);
      assert.ok(led.actions[0].tx);
    } finally {
      await app.cleanup();
    }
  });

  it("P5: corrupted saved retry data is discarded and does not cause a duplicate reward", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "p5-bot", "58".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      assert.equal(chain.txs.size, 1);
      const store = JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY));
      const id = Object.keys(store)[0];
      store[id].anchorTx = 12345;
      localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, JSON.stringify(store));
      await anchor(app, "p5-bot", "58".repeat(32));
      assert.equal(app.document.getElementById("error").hidden, true, app.document.getElementById("error").textContent);
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1, "no second reservation for the same stamp");
      assert.equal(led.rewards.filter((r) => ["approved", "paid"].includes(r.status)).length <= 1, true);

      localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, "{not json");
      await anchor(app, "p5-next", "59".repeat(32));
      assert.equal(app.document.getElementById("anchor-progress").textContent, "Anchor included.");
      const st = await svc.state();
      assert.equal(payoutCount(st), 0);
    } finally {
      await app.cleanup();
    }
  });

  it("P3 expiry: expired reservation gets a new key and new anchor, and says later rewards wait for release", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "exp-bot", "60".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      assert.equal(chain.txs.size, 1);
      const keysBefore = Object.values(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY))).map((r) => r.key);

      const shift = 61 * 60 * 1000;
      svc.advance(shift);
      Date.now = () => realNow() + shift;
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);

      await anchor(app, "exp-bot", "60".repeat(32));
      const text = rewardsText(app);
      assert.doesNotMatch(text, /Sign in again/);
      const regs = registrations(svc);
      const last = regs[regs.length - 1];
      assert.equal(chain.txs.size, 2, "a new anchor for the new reservation: " + text);
      assert.ok(!keysBefore.includes(last.idempotencyKey) || regs.some((r) => !keysBefore.includes(r.idempotencyKey)), "new key used");
      const led = await ledgerSummary(svc);
      const st = await svc.state();
      assert.equal(payoutCount(st), 0);
      console.log("EXPIRY", JSON.stringify({ text, led }));
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("P3 expiry: a rewarded stamp anchored but not submitted within the hour says the reward is lost", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionBefore = true;
      await anchor(app, "late-bot", "61".repeat(32));
      assert.equal(rewardsText(app), TEXT_REPORT_UNCONFIRMED);
      assert.equal(chain.txs.size, 1);
      const shift = 61 * 60 * 1000;
      svc.advance(shift);
      Date.now = () => realNow() + shift;
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);
      await anchor(app, "late-bot", "61".repeat(32));
      const text = rewardsText(app);
      assert.equal(
        text,
        "This reward was lost because its reservation expired. Wait about 10 minutes, then anchor again to earn a reward. It can sometimes take longer.",
      );
      assert.equal(chain.txs.size, 1, "no second anchor of the expired rewarded stamp");
      const led = await ledgerSummary(svc);
      assert.equal(led.rewards.filter((r) => r.status === "paid").length, 0);
      assert.ok(payoutCount(await svc.state()) <= 1);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

});

describe("ERC-8004 notice when the session expires at anchor time", () => {
  it("P4: clears the notice when anchoring learns the rewards session expired", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      const d = app.document;
      d.getElementById("erc8004-agent-id").value = "7";
      d.getElementById("erc8004-registry").value = "0x" + "11".repeat(20);
      for (const h of d.getElementById("erc8004-agent-id").listeners?.input || []) h({ type: "input" });
      const note = d.getElementById("erc8004-rewards-note");
      assert.equal(note.hidden, false, "notice shown while signed in with the link filled");
      const shift = 61 * 60 * 1000;
      svc.advance(shift);
      Date.now = () => realNow() + shift;
      await anchor(app, "note-bot", "63".repeat(32));
      assert.equal(chain.txs.size, 1);
      assert.equal(note.hidden, true, "notice cleared after the app learned the session expired");
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });
});

const TEXT_FIRST_NORMAL =
  "Your first reward is still being processed, so this stamp was saved without a reward. Later stamps can earn rewards after it finishes.";

async function moveClocks(svc, ms, realNow) {
  svc.advance(ms);
  Date.now = () => realNow() + ms;
}

describe("review follow-up on 77f6f3f", () => {
  for (const paid of [false, true]) {
    it(`R1: lost report reply recorded by the service, retry after an hour shows the real state (${paid ? "paid" : "pending"})`, async () => {
      const svc = await startRealService({ livePayout: paid });
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      const realNow = Date.now;
      try {
        await createAndSignIn(app, svc);
        svc.faults.dropSubmissionReplies = true;
        await anchor(app, "r1-bot", "71".repeat(32));
        assert.equal(rewardsText(app), TEXT_REPORT_UNCONFIRMED);
        let led = await ledgerSummary(svc);
        assert.ok(led.actions[0].tx, "service recorded the submission");
        const shift = 61 * 60 * 1000;
        await moveClocks(svc, shift, realNow);
        for (let i = 0; i < (paid ? 6 : 1); i += 1) {
          await svc.admin("/v1/admin/tick", {});
          svc.advance(15000);
          Date.now = () => realNow() + shift + (i + 1) * 15000;
        }
        await signInAgain(app);
        led = await ledgerSummary(svc);
        const statusBefore = led.rewards[0].status;
        if (paid) assert.equal(statusBefore, "paid", "reward paid before retry");
        const payoutsBefore = payoutCount(await svc.state());
        await anchor(app, "r1-bot", "71".repeat(32));
        const text = rewardsText(app);
        assert.equal(chain.txs.size, 1, "no second anchor");
        assert.doesNotMatch(text, /reward is lost/, "false lost message: " + text);
        assert.doesNotMatch(text, /Sign in again/);
        led = await ledgerSummary(svc);
        assert.equal(led.rewards[0].status, statusBefore);
        assert.equal(payoutCount(await svc.state()), payoutsBefore, "no second payout");
        console.log("R1", paid, JSON.stringify({ statusBefore, text, led }));
      } finally {
        Date.now = realNow;
        await app.cleanup();
      }
    });
  }

  it("R2: earlier rewarded anchor, retry reservation reply lost, does not say unrewarded", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionReplies = true;
      await anchor(app, "r2-bot", "72".repeat(32));
      assert.equal(rewardsText(app), TEXT_REPORT_UNCONFIRMED);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "r2-bot", "72".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      const text = rewardsText(app);
      assert.equal(chain.txs.size, 1);
      assert.equal(text, TEXT_REPORT_UNCONFIRMED, "got: " + text);
    } finally {
      await app.cleanup();
    }
  });

  it("R2: went on without a reward, later retry reservation reply lost, says saved without a reward", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "r2b-bot", "73".repeat(32));
      assert.equal(rewardsText(app), TEXT_SAVED_WITHOUT_REWARD);
      await anchor(app, "r2b-bot", "73".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      const text = rewardsText(app);
      assert.equal(chain.txs.size, 1);
      assert.equal(text, TEXT_SAVED_WITHOUT_REWARD, "got: " + text);
    } finally {
      await app.cleanup();
    }
  });

  it("R3: normal first_action_in_progress while the first reward waits says it is being processed", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      await anchor(app, "r3-bot", "74".repeat(32));
      await anchor(app, "r3-other", "75".repeat(32));
      const led = await ledgerSummary(svc);
      const text = rewardsText(app);
      if (led.actions.length === 1) {
        assert.equal(text, TEXT_FIRST_NORMAL, "got: " + text);
      }
    } finally {
      await app.cleanup();
    }
  });

  it("R4: changing the fingerprint after a lost reservation reply settles the earlier reservation first", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "r4-bot", "76".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      assert.equal(chain.txs.size, 1);
      await anchor(app, "r4-bot", "77".repeat(32));
      const led = await ledgerSummary(svc);
      assert.equal(led.rewards[0].status, "rejected", "earlier reservation settled");
      assert.equal(led.actions.length, 2, "changed fingerprint reserved: " + rewardsText(app));
      assert.equal(chain.txs.size, 2);
      assert.equal(payoutCount(await svc.state()), 0);
    } finally {
      await app.cleanup();
    }
  });

  it("R5: direct submission 410 after the reservation expired between check and report", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage });
    const realNow = Date.now;
    let shift = 0;
    try {
      await createAndSignIn(app, svc);
      svc.faults.expireBeforeSubmission = true;
      svc.faults.onExpireBeforeSubmission = async () => {
        // Shorten only this reservation's expiry, so the session stays valid.
        const st = await svc.state();
        for (const a of Object.values(st.actions)) {
          a.expiresAtMs = Date.now() - 1000;
          a.expiresAt = new Date(a.expiresAtMs).toISOString();
        }
      };      await anchor(app, "r5-bot", "78".repeat(32));
      const subs = svc.log.filter((e) => e.method === "POST" && /\/submission$/.test(e.path));
      assert.equal(subs.length, 1);
      assert.equal(subs[0].status, 410, "direct submission 410");
      assert.equal(subs[0].body?.error?.code, "expired");
      const text = rewardsText(app);
      assert.equal(
        text,
        "This reward was lost because its reservation expired. Wait about 10 minutes, then anchor again to earn a reward. It can sometimes take longer.",
      );
      assert.doesNotMatch(text, /Sign in again/);
      assert.equal(chain.txs.size, 1);
      assert.equal(Object.keys(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}")).length, 0, "saved key dropped");
      const keysBefore = subs.length;

      await svc.admin("/v1/admin/tick", {});
      const regsBefore = registrations(svc).length;
      await anchor(app, "r5-bot", "78".repeat(32));
      const regs = registrations(svc).slice(regsBefore);
      assert.ok(regs.length >= 1, "new reservation requested: " + rewardsText(app));
      assert.equal(regs[0].replayed, false, "new key, not a replay");
      assert.equal(chain.txs.size, 2, "new anchor: " + rewardsText(app));
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 2, rewardsText(app));
      assert.ok(led.actions[1].tx, "new anchor reported");
      assert.ok(payoutCount(await svc.state()) <= 1);
      console.log("R5", JSON.stringify({ text, led, rewards: rewardsText(app), keysBefore }));
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("R6: earlier reservation with a recorded submission, retried from a different stamp after an hour, is not dropped blindly", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionReplies = true;
      await anchor(app, "r6-bot", "79".repeat(32));
      assert.equal(rewardsText(app), TEXT_REPORT_UNCONFIRMED);
      assert.equal(Object.keys(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}")).length, 1);
      const shift = 61 * 60 * 1000;
      await moveClocks(svc, shift, realNow);
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);
      const logBefore = svc.log.length;
      await anchor(app, "r6-other", "7a".repeat(32));
      const led = await ledgerSummary(svc);
      assert.equal(chain.txs.size, 2);
      assert.ok(led.actions[0].tx, "recorded submission kept");
      assert.ok(svc.log.slice(logBefore).some((e) => e.method === "GET" && e.path === "/v1/actions/act_000001"), "the earlier reservation was checked with the service before its record was dropped");
      assert.equal(Object.keys(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}")).filter((id) => JSON.parse(id).details.botId === "r6-bot").length, 0, "settled record dropped");
      {
        const st = await svc.state();
        const batches = Object.values(st.payoutBatches || {});
        assert.ok(batches.length <= 1, "no second payout batch");
        assert.ok(batches.every((b) => (b.rewardIds || []).every((rid) => rid === "rwd_000001")), "any payout is for the one recorded reward");
        assert.equal(Object.keys(st.rewards).length, 1, "no second reward");
      }
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });
});


describe("QA and interface follow-up on 8fc2c57", () => {
  it("Q1: third stamp while the first reward is pending says it is being processed", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      await anchor(app, "q1-a", "11".repeat(32));
      await anchor(app, "q1-b", "22".repeat(32));
      const second = rewardsText(app);
      await anchor(app, "q1-c", "33".repeat(32));
            assert.equal(second, TEXT_FIRST_NORMAL);
      assert.equal(rewardsText(app), TEXT_FIRST_NORMAL, "third stamp says the first reward is being processed");
      assert.doesNotMatch(rewardsText(app), /anchor that earlier stamp/);
      assert.match(warnTexts(app), /will not earn a reward/);
    } finally {
      await app.cleanup();
    }
  });

  it("Q2: declined unconfirmed reservation expires, same stamp anchored again", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "q2-bot", "44".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      globalThis.confirm = () => true;
      await moveClocks(svc, 61 * 60 * 1000, realNow);
      await signInAgain(app);
      await anchor(app, "q2-bot", "44".repeat(32));
            assert.doesNotMatch(rewardsText(app), /reward is lost|was lost/);
      assert.match(rewardsText(app), /expired/);
      await svc.admin("/v1/admin/tick", {});
      await svc.admin("/v1/admin/tick", {});
      await anchor(app, "q2-bot", "44".repeat(32));
            {
        const led = await ledgerSummary(svc);
        const last = led.rewards[led.rewards.length - 1];
        assert.ok(["pending", "review", "approved", "paying", "paid"].includes(last.status), "same stamp earned a reward after release: " + last.status);
        assert.equal(led.rewards.filter((r) => r.status === "paid").length <= 1, true);
      }
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });
});

async function expireSessionOnly(app, svc, realNow, shift) {
  svc.advance(shift);
  Date.now = () => realNow() + shift;
}

describe("rewards message states on 8fc2c57 follow-up", () => {
  it("Q3: lost submission reply then session expired keeps the retry", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionReplies = true;
      await anchor(app, "q3-bot", "55".repeat(32));
      svc.faults.dropSubmissionReplies = false;
      await expireSessionOnly(app, svc, realNow, 61 * 60 * 1000);
      await anchor(app, "q3-bot", "55".repeat(32));
            assert.equal(rewardsText(app), "We couldn't confirm the reward because your session expired. Sign in again, then anchor this same stamp to check it.");
      await signInAgain(app);
      await anchor(app, "q3-bot", "55".repeat(32));
            assert.equal(chain.txs.size, 1, "no second anchor");
      assert.match(rewardsText(app), /^A1: /);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("Q5: session expired before anchoring", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      await expireSessionOnly(app, svc, realNow, 61 * 60 * 1000);
      await anchor(app, "q5-bot", "66".repeat(32));
            assert.match(rewardsText(app), /Sign in again/);
      assert.doesNotMatch(rewardsText(app), /Builder session missing/);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("Q8: storage full on history save", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain });
    try {
      await createAndSignIn(app, svc);
      const orig = sessionStorage.setItem.bind(sessionStorage);
      sessionStorage.setItem = (k, v) => {
        if (String(k).includes("history")) throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        return orig(k, v);
      };
      await anchor(app, "q8-bot", "88".repeat(32));
      const d = app.document;
            assert.match(d.getElementById("error").textContent, /^The stamp was anchored, but it couldn't be saved in this browser because browser storage is full\. Keep this transaction hash: [0-9a-f]{64}$/);
      sessionStorage.setItem = orig;
      globalThis.confirm = () => false;
      await anchor(app, "q8-bot", "88".repeat(32));
            assert.equal(chain.txs.size, 1, "retry did not anchor again without agreement");
    } finally {
      await app.cleanup();
    }
  });
});

describe("retry record storage full", () => {
  it("Q8b: storage full on retry-record save", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      const ls = globalThis.localStorage;
      const orig = ls.setItem.bind(ls);
      ls.setItem = (k, v) => {
        if (k === REWARDS_RESERVATION_STORE_KEY && String(v).includes("anchorTx\":\"") && !String(v).includes("anchorTx\":null")) {
          throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        }
        return orig(k, v);
      };
      await anchor(app, "q8b-bot", "89".repeat(32));
      const d = app.document;
            assert.match(d.getElementById("error").textContent, /^The stamp was anchored, but it couldn't be saved in this browser because browser storage is full\. Keep this transaction hash: [0-9a-f]{64}$/);
      ls.setItem = orig;
      globalThis.confirm = () => false;
      await anchor(app, "q8b-bot", "89".repeat(32));
            assert.equal(chain.txs.size, 1, "retry did not anchor again without agreement");
    } finally {
      await app.cleanup();
    }
  });
});

describe("pre-anchor warnings", () => {
  it("Q6: warns before anchoring while first reward is pending", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      await anchor(app, "q6-a", "11".repeat(32));
      let seen = "";
      globalThis.confirm = (m) => { seen += "CONFIRM:" + m; return true; };
      await anchor(app, "q6-b", "22".repeat(32));
            assert.match(warnTexts(app), /Your first reward is still being processed, so this stamp will not earn a reward\./);
      assert.equal(seen, "");
    } finally {
      await app.cleanup();
    }
  });
});

const warnTexts = (app) => (app.document.getElementById("rewards-panel")?.children || []).filter((c) => c.id === "rewards-warning" && !c.hidden).map((c) => c.textContent).join(" ");
const storeCount = () => Object.keys(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}")).length;

describe("security items on Agent BV", () => {
  it("S3: earlier unanchored reservation warns before anchoring, no prompt", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "s3-a", "31".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      const seen = [];
      globalThis.confirm = (m) => { seen.push(m); return true; };
      await anchor(app, "s3-b", "32".repeat(32));
            assert.match(warnTexts(app), /never matched to a stamp/);
      assert.deepEqual(seen, [], "no confirmation prompt");
    } finally {
      await app.cleanup();
    }
  });

  it("S4: unresolved earlier unanchored reservation removed once expired", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "s4-a", "41".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      globalThis.confirm = () => true;
      await moveClocks(svc, 61 * 60 * 1000, realNow);
      await signInAgain(app);
      await anchor(app, "s4-b", "42".repeat(32));
      await svc.admin("/v1/admin/tick", {});
      await anchor(app, "s4-c", "43".repeat(32));
            assert.equal(Object.keys(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}")).some((id) => id.includes("s4-a")), false, "expired earlier reservation removed");
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("S2: earlier anchored stamp that lost its reward is named", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => true;
      await anchor(app, "s2-lost", "51".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      await anchor(app, "s2-next", "52".repeat(32));
            assert.match(rewardsText(app), /An earlier stamp lost its reward: stamp with Bot ID s2-lost\./);
    } finally {
      await app.cleanup();
    }
  });

  it("S1: damaged saved retry data keeps a valid key", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "s1-bot", "61".repeat(32));
      const store = JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY));
      const id = Object.keys(store)[0];
      const key = store[id].key;
      store[id].anchorTx = 12345;
      localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, JSON.stringify(store));
      const after = JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY));
      await anchor(app, "s1-next", "62".repeat(32));
      const now = JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}");
            assert.equal(Object.values(now).some((r) => r.key === key), true, "valid key kept");
    } finally {
      await app.cleanup();
    }
  });
});

const UNREADABLE = "We couldn't confirm the reward state with the rewards service. Try again in a minute.";
const DEFINITE = /lost|still being processed|unrewarded|saved without a reward/;

describe("state can't be read, against the real service", () => {
  for (const mode of ["drop", "5xx", "timeout"]) {
    it(`U-${mode}: expired rewarded anchor whose state read fails says it can't confirm`, async () => {
      const svc = await startRealService();
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      const realNow = Date.now;
      try {
        await createAndSignIn(app, svc);
        svc.faults.dropSubmissionBefore = true;
        await anchor(app, "u-bot", "71".repeat(32));
        const lostText = rewardsText(app);
        await moveClocks(svc, 61 * 60 * 1000, realNow);
        await signInAgain(app);
        svc.faults.readFault = { mode, path: /^\/v1\/actions\// };
        await anchor(app, "u-bot", "71".repeat(32));
        const failedText = rewardsText(app);
        svc.faults.readFault = null;
        await anchor(app, "u-bot", "71".repeat(32));
              assert.equal(failedText, UNREADABLE);
      assert.doesNotMatch(failedText, DEFINITE);
      assert.match(rewardsText(app), /lost because its reservation expired/);
      } finally {
        Date.now = realNow;
        await app.cleanup();
      }
    });

    it(`U2-${mode}: first_action_in_progress whose recent-actions read fails says it can't confirm`, async () => {
      const svc = await startRealService();
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      try {
        await createAndSignIn(app, svc);
        await anchor(app, "u2-a", "72".repeat(32));
        svc.faults.readFault = { mode, path: /^\/v1\/(builder|actions\/)/ };
        await anchor(app, "u2-b", "73".repeat(32));
        const failedText = rewardsText(app);
        svc.faults.readFault = null;
        await anchor(app, "u2-c", "74".repeat(32));
              assert.equal(failedText, "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.");
      assert.doesNotMatch(failedText, /lost|still being processed/);
      assert.match(rewardsText(app), /still being processed/);
      } finally {
        await app.cleanup();
      }
    });
  }
});

async function finishFirstReward(svc, realNow = null) {
  let shift = 0;
  for (let i = 0; i < 6; i += 1) {
    await svc.admin("/v1/admin/tick", {});
    const led = await ledgerSummary(svc);
    if (led.rewards.some((r) => r.rule === "A1" && r.status === "paid")) return led;
    svc.advance(11 * 60 * 1000);
    shift += 11 * 60 * 1000;
    if (realNow) Date.now = () => realNow() + shift;
  }
  return ledgerSummary(svc);
}

describe("advice followed, against the real service", () => {
  it("A-report: report reply lost, same stamp a minute later checks it", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionReplies = true;
      await anchor(app, "ar-bot", "81".repeat(32));
      const first = rewardsText(app);
      await anchor(app, "ar-bot", "81".repeat(32));
            assert.match(first, /Anchor this same stamp again in a minute/);
      assert.match(rewardsText(app), /^A1: /);
      assert.equal(chain.txs.size, 1);
    } finally {
      await app.cleanup();
    }
  });

  it("A-session: session expired before anchoring, sign in, new stamp earns", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      await moveClocks(svc, 61 * 60 * 1000, realNow);
      await anchor(app, "as-a", "82".repeat(32));
      const first = rewardsText(app);
      await signInAgain(app);
      await anchor(app, "as-b", "83".repeat(32));
            assert.match(first, /Sign in again, then anchor a new stamp/);
      assert.match(rewardsText(app), /^A1: /);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("A-lost: reward lost, wait for release, anchor again earns", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropSubmissionBefore = true;
      await anchor(app, "al-bot", "84".repeat(32));
      await moveClocks(svc, 61 * 60 * 1000, realNow);
      await signInAgain(app);
      await anchor(app, "al-bot", "84".repeat(32));
      const lost = rewardsText(app);
      await svc.admin("/v1/admin/tick", {});
      await anchor(app, "al-new", "85".repeat(32));
            assert.match(lost, /Wait about 10 minutes, then anchor again/);
      assert.match(rewardsText(app), /^A1: /);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("A-first: first reward processing, after it finishes a later stamp earns", async () => {
    const svc = await startRealService({ livePayout: true });
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      await anchor(app, "af-a", "86".repeat(32));
      await anchor(app, "af-b", "87".repeat(32));
      const second = rewardsText(app);
      const led = await finishFirstReward(svc, realNow);
      await signInAgain(app);


      await anchor(app, "af-c", "88".repeat(32));
            assert.match(second, /Later stamps can earn rewards after it finishes/);
      assert.match(rewardsText(app), /^A2: /);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("A-earlier-open: settle by re-anchoring the earlier stamp, and by waiting", async () => {
    for (const way of ["settle", "wait"]) {
      const svc = await startRealService();
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      const realNow = Date.now;
      try {
        await createAndSignIn(app, svc);
        svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
        globalThis.confirm = () => false;
        await anchor(app, "ae-a", "91".repeat(32));
        svc.faults.dropAllRepliesFor = null;
        globalThis.confirm = () => true;
        await anchor(app, "ae-b", "92".repeat(32));
        const blocked = rewardsText(app);
        if (way === "settle") {
          await anchor(app, "ae-a", "91".repeat(32));
        } else {
          await moveClocks(svc, 61 * 60 * 1000, realNow);
          await svc.admin("/v1/admin/tick", {});
          await signInAgain(app);
        }
        const settled = rewardsText(app);
        await anchor(app, "ae-c", "93".repeat(32));
        assert.match(blocked, /To use that reservation, anchor the earlier stamp with its original details. Or wait for it to expire, which can take an hour or longer/);
        if (way === "settle") assert.match(settled, /^A1: pending/);
        else assert.match(rewardsText(app), /^A1: pending/, "after waiting, a later stamp earns");
      } finally {
        Date.now = realNow;
        await app.cleanup();
      }
    }
  });

  it("A-expired-not-anchored: anchor again gets a new reservation", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "ax-bot", "94".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      globalThis.confirm = () => true;
      await moveClocks(svc, 61 * 60 * 1000, realNow);
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);
      await anchor(app, "ax-bot", "94".repeat(32));
            assert.match(rewardsText(app), /^A1: /);
      assert.equal((await ledgerSummary(svc)).actions.length, 2, "new reservation");
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });
});

describe("storage full across reload and expiry boundary", () => {
  it("Q8-reload: after reload, retrying a stamp whose anchor could not be saved warns first", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const sessionStorage = createMemoryStorage();
    const localStorage = createMemoryStorage();
    const password = "reload-test-password-1";
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    try {
      const address = await createAndSignIn(app, svc);
      app.document.getElementById("wallet-password").value = password;
      await app.document.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(app.document.getElementById("status").textContent));
      const orig = sessionStorage.setItem.bind(sessionStorage);
      sessionStorage.setItem = (k, v) => {
        if (String(k).includes("history")) throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        return orig(k, v);
      };
      await anchor(app, "q8r-bot", "95".repeat(32));
      assert.equal(chain.txs.size, 1);
      assert.match(app.document.getElementById("error").textContent, /couldn.t be saved in this browser/);
      sessionStorage.setItem = orig;
      globalThis.__q8addr = address;
    } finally {
      await app.cleanup();
    }
    const marker = localStorage.getItem("thyreos-abv-anchor-marker");
    assert.ok(marker && JSON.parse(marker).tx, "marker with tx survives: " + marker);
    assert.equal(JSON.parse(marker).unsaved, true, "marker records the failed save");
    const reloaded = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    try {
      const d = reloaded.document;
      d.getElementById("wallet-password").value = password;
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === globalThis.__q8addr);
      await waitFor(() => d.getElementById("rewards-panel").hidden === false);
      await d.getElementById("rewards-sign-in").click();
      await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));
      const seen = [];
      globalThis.confirm = (m) => { seen.push(m); return false; };
      await anchor(reloaded, "q8r-bot", "95".repeat(32));
      assert.equal(seen.length, 1, "warned after reload: " + JSON.stringify(seen));
      assert.match(seen[0], /already anchored as transaction [0-9a-f]{64}/);
      assert.equal(chain.txs.size, 1, "declining does not anchor again");
    } finally {
      await reloaded.cleanup();
    }
  });

  it("Q8-marker: when even the marker cannot be written, anchoring stops and sends nothing", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage });
    try {
      await createAndSignIn(app, svc);
      const orig = localStorage.setItem.bind(localStorage);
      localStorage.setItem = (k, v) => {
        if (k === "thyreos-abv-anchor-marker") throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        return orig(k, v);
      };
      const seen = [];
      globalThis.confirm = (m) => { seen.push(m); return false; };
      await anchor(app, "q8m-bot", "96".repeat(32));
      assert.deepEqual(seen, []);
      assert.equal(chain.txs.size, 0);
      assert.equal(app.document.getElementById("status").textContent, "This browser couldn't save a record of this stamp. This attempt sent nothing.");
      globalThis.confirm = (m) => { seen.push(m); return true; };
      await anchor(app, "q8m-bot", "96".repeat(32));
      assert.deepEqual(seen, []);
      assert.equal(chain.txs.size, 0);
      localStorage.setItem = orig;
      await anchor(app, "q8m-bot", "96".repeat(32));
      assert.equal(chain.txs.size, 1);
    } finally {
      await app.cleanup();
    }
  });

  it("B-boundary: reserved first reward past expiresAt is not called processing", async () => {
    const { classifyFirstReward, firstActionBlockedState } = await import("../src/rewardsMessages.mjs");
    const exp = "2026-12-30T12:00:00.000Z";
    const at = Date.parse(exp);
    const action = { status: "reserved", expiresAt: exp, rewards: [{ status: "reserved" }] };
    assert.equal(classifyFirstReward([action], at), "reserved_open", "at expiresAt still open");
    assert.equal(classifyFirstReward([action], at + 1), "expired_held", "1 ms past expiresAt is expired");
    assert.equal(firstActionBlockedState([action], at + 1), "FIRST_REWARD_EXPIRED_HELD");
    const stale = { status: "reserved", expiresAt: exp, rewards: [{ status: "expired" }] };
    assert.equal(firstActionBlockedState([stale], at - 1000), "FIRST_REWARD_EXPIRED_HELD", "stale reserved with expired reward");
  });
});

describe("first reward text at the expiry boundary, real service", () => {
  it("B-service: a reserved first reward past expiresAt is not called processing", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "bs-a", "97".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      globalThis.confirm = () => true;
      const st = await svc.state();
      const first = Object.values(st.actions)[0];
      const expires = Date.parse(first.expiresAt);
      // Just before expiry: still open.
      let shift = expires - realNow() - 1000;
      await moveClocks(svc, shift, realNow);
      await signInAgain(app);
      await anchor(app, "bs-b", "98".repeat(32));
      const before = rewardsText(app);
      assert.doesNotMatch(before, /still being processed/);
      assert.match(before, /still open, so this stamp was saved without a reward/);
      // Just past expiry, before the service tick: not processing.
      const next = expires - realNow() + 1000;
      svc.advance(next - shift);
      shift = next;
      Date.now = () => realNow() + shift;
      await anchor(app, "bs-c", "99".repeat(32));
      const after = rewardsText(app);
      assert.doesNotMatch(after, /still being processed/, after);
      assert.match(after, /reservation for this wallet expired/, after);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });
});


describe("review follow-up on unconfirmed states and remaining advice", () => {
  const UNCONFIRMED = "We couldn't confirm the reward state with the rewards service. Try again in a minute.";
  const ANCHORED_UNCONFIRMED = "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.";

  function secondAttemptIsRefusal(svc) {
    return svc.log.some((e) => e.method === "POST" && e.path === "/v1/actions" && e.status === 409);
  }

  for (const mode of ["empty", "unlisted", "reserved-with-tx"]) {
    it("N-" + mode + ": first-reward message follows the service's answer", async () => {
      const svc = await startRealService();
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      try {
        await createAndSignIn(app, svc);
        await anchor(app, "n-a", "b1".repeat(32));
        const captured = svc.log.filter((e) => e.method === "POST" && /\/submission$/.test(e.path)).pop();
        assert.ok(captured?.body?.tx, "service recorded the transaction");
        assert.equal(captured.body.status, "pending", "a submitted action with an unfinished reward is pending at the service");
        svc.faults.transform = ({ method, path, body }) => {
          if (method !== "GET" || !secondAttemptIsRefusal(svc)) return null;
          if (mode === "empty" && path === "/v1/builder") return { ...body, recentActions: [] };
          if (mode === "reserved-with-tx" && /^\/v1\/actions\//.test(path)) {
            return { ...body, status: "reserved", rewards: body.rewards.map((r) => ({ ...r, status: "reserved" })) };
          }
          return null;
        };
        if (mode === "unlisted") {
          // A real action that is finished is not a first reward in progress.
          svc.faults.transform = ({ method, path, body }) => {
            if (method === "GET" && secondAttemptIsRefusal(svc) && /^\/v1\/actions\//.test(path)) {
              return { ...body, status: "paid", rewards: body.rewards.map((r) => ({ ...r, status: "paid" })) };
            }
            return null;
          };
        }
        await anchor(app, "n-b", "b2".repeat(32));
        assert.ok(secondAttemptIsRefusal(svc), "service refused with first_action_in_progress");
        if (mode === "reserved-with-tx") {
          assert.equal(rewardsText(app), TEXT_FIRST_NORMAL);
        } else {
          assert.match(rewardsText(app), /We couldn't confirm the reward\. Anchor this same stamp again in a minute to check it\./);
          assert.doesNotMatch(rewardsText(app), /still being processed|lost/);
        }
        const m = await import("../src/rewardsMessages.mjs");
        const recorded = { ...captured.body, status: "reserved", rewards: captured.body.rewards.map((r) => ({ ...r, status: "reserved" })) };
        assert.equal(m.classifyFirstReward([recorded]), "processing");
        assert.equal(m.firstActionBlockedState([recorded]), "FIRST_REWARD_PROCESSING");
        assert.equal(m.firstActionBlockedState([]), "STATE_UNCONFIRMED");
      } finally {
        await app.cleanup();
      }
    });
  }

  it("N-race: reservation released between the 409 and the state read", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "race-a", "b3".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      let released = false;
      svc.faults.transform = async ({ method, path, status }) => {
        if (!released && method === "POST" && path === "/v1/actions" && status === 409) {
          released = true;
          const st = await svc.state();
          for (const a of Object.values(st.actions)) {
            a.expiresAtMs = Date.now() - 10 * 60 * 1000;
            a.expiresAt = new Date(a.expiresAtMs).toISOString();
          }
          await svc.admin("/v1/admin/tick", {});
        }
        return null;
      };
      await anchor(app, "race-b", "b4".repeat(32));
      svc.faults.transform = null;
      assert.equal(released, true);
      assert.equal((await ledgerSummary(svc)).rewards[0].status, "expired", "the real service released it");
      assert.match(rewardsText(app), /We couldn't confirm the reward\. Anchor this same stamp again in a minute to check it\./);
      assert.doesNotMatch(rewardsText(app), /still being processed|lost/);
      await anchor(app, "race-c", "b5".repeat(32));
      assert.match(rewardsText(app), /^A1: pending/);
    } finally {
      await app.cleanup();
    }
  });

  for (const released of [false, true]) {
    it("SAME-" + (released ? "released" : "held") + ": retrying the same stamp after an unconfirmed refused reservation does not silently anchor twice", async () => {
      const svc = await startRealService();
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      const realNow = Date.now;
      try {
        await createAndSignIn(app, svc);
        svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
        globalThis.confirm = () => false;
        await anchor(app, "same-a", "a1".repeat(32));
        svc.faults.dropAllRepliesFor = null;
        const seen = [];
        globalThis.confirm = (m) => { seen.push(m); return false; };
        svc.faults.readFault = { mode: "drop", path: /^\/v1\/(builder|actions\/)/ };
        await anchor(app, "same-b", "a2".repeat(32));
        svc.faults.readFault = null;
        assert.equal(chain.txs.size, 1);
        const firstTx = [...chain.txs.keys()][0];
        const firstText = rewardsText(app);
        if (released) {
          await moveClocks(svc, 61 * 60 * 1000, realNow);
          await svc.admin("/v1/admin/tick", {});
          await signInAgain(app);
        }
        await anchor(app, "same-b", "a2".repeat(32));
        assert.equal(countChainSubmissions(chain), 1, "no silent second anchor");
        assert.equal(chain.txs.size, 1, "no silent second anchor");
        assert.equal(firstText, ANCHORED_UNCONFIRMED);
        if (released) {
          assert.equal(seen.length, 1, "warned before anchoring the same stamp again");
          assert.ok(seen[0].includes(firstTx));
          assert.ok(rewardsText(app).includes(firstTx) || app.document.getElementById("status").textContent.includes(firstTx));
          globalThis.confirm = (m) => { seen.push(m); return true; };
          await anchor(app, "same-b", "a2".repeat(32));
          assert.equal(chain.txs.size, 2, "agreeing anchors the rewarded stamp once");
          assert.match(rewardsText(app), /^A1: pending/);
        } else {
          assert.equal(seen.length, 0);
          assert.equal(app.document.getElementById("receipt-tx").textContent, firstTx, "shows the earlier transaction");
          assert.ok(rewardsText(app).startsWith("This stamp was already anchored as transaction " + firstTx + ". It was not anchored again."));
          assert.match(rewardsText(app), /still open/);
        }
        const led = await ledgerSummary(svc);
        assert.ok(led.rewards.filter((r) => r.status === "paid").length <= 1);
        assert.ok(led.rewards.filter((r) => ["pending", "approved", "paid"].includes(r.status)).length <= 1);
      } finally {
        Date.now = realNow;
        await app.cleanup();
      }
    });
  }

  it("ADV-unconfirmed: reservation unconfirmed, accepting anchors once without a reward", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      const seen = [];
      globalThis.confirm = (m) => { seen.push(m); return true; };
      await anchor(app, "adv-u", "c1".repeat(32));
      assert.deepEqual(seen, ["The rewards service did not confirm a reservation for this stamp. Anchor it without a reward?"]);
      assert.equal(chain.txs.size, 1);
      assert.equal(rewardsText(app), TEXT_SAVED_WITHOUT_REWARD);
      svc.faults.dropAllRepliesFor = null;
      // Following the resulting advice: a different stamp settles the earlier one and earns a reward.
      await anchor(app, "adv-u2", "c2".repeat(32));
      assert.match(rewardsText(app), /^A1: pending/);
      assert.equal(chain.txs.size, 2);
    } finally {
      await app.cleanup();
    }
  });

  it("ADV-declined: reservation unconfirmed, declining leaves the option to try again", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      const seen = [];
      globalThis.confirm = (m) => { seen.push(m); return false; };
      await anchor(app, "adv-d", "c3".repeat(32));
      assert.deepEqual(seen, ["The rewards service did not confirm a reservation for this stamp. Anchor it without a reward?"]);
      assert.equal(chain.txs.size, 0);
      svc.faults.dropAllRepliesFor = null;
      await anchor(app, "adv-d", "c3".repeat(32));
      assert.equal(chain.txs.size, 1, "exactly one anchor");
      assert.match(rewardsText(app), /^A1: pending/);
    } finally {
      await app.cleanup();
    }
  });

  it("ADV-not-anchored: trying again in a minute anchors exactly once", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => false;
      await anchor(app, "adv-n", "c4".repeat(32));
      assert.equal(app.document.getElementById("status").textContent, TEXT_NOT_ANCHORED);
      assert.equal(chain.txs.size, 0, "nothing anchored");
      svc.faults.dropAllRepliesFor = null;
      await moveClocks(svc, 60 * 1000, realNow);
      await anchor(app, "adv-n", "c4".repeat(32));
      assert.equal(chain.txs.size, 1, "exactly one anchor");
      assert.match(rewardsText(app), /^A1: pending/);
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 1);
      assert.equal(led.rewards.length, 1);
    } finally {
      Date.now = realNow;
      await app.cleanup();
    }
  });

  it("ADV-expired-not-anchored: exact expiry text, then anchoring again earns a pending reward", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    try {
      await createAndSignIn(app, svc);
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => true;
      await anchor(app, "adv-e", "c5".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      assert.equal(chain.txs.size, 1);
      svc.faults.expireBeforeSubmission = true;
      svc.faults.onExpireBeforeSubmission = async () => {
        const st = await svc.state();
        for (const a of Object.values(st.actions)) {
          a.expiresAtMs = Date.now() - 10 * 60 * 1000;
          a.expiresAt = new Date(a.expiresAtMs).toISOString();
        }
      };
      await anchor(app, "adv-e", "c5".repeat(32));
      assert.equal(
        rewardsText(app),
        "This reward reservation expired before it was used, so this stamp earned no reward. Wait about 10 minutes, then anchor again to earn a reward. It can sometimes take longer.",
      );
      assert.equal(chain.txs.size, 1, "no second anchor during the check");
      await svc.admin("/v1/admin/tick", {});
      await anchor(app, "adv-e", "c5".repeat(32));
      assert.match(rewardsText(app), /^A1: pending/);
      const led = await ledgerSummary(svc);
      assert.equal(led.actions.length, 2, "a new reservation");
      assert.equal(chain.txs.size, 2);
      assert.ok(led.rewards.filter((r) => r.status === "paid").length <= 1);
    } finally {
      await app.cleanup();
    }
  });
});

describe("registration after a failed chain read, real service", () => {
  for (const mode of ["once", "all-three-tries"]) {
    it("REG-" + mode + ": registration 503 after a failed chain read, retry with the same saved key succeeds", async () => {
      const svc = await startRealService();
      const chain = createChainMock({ rewardsEnabled: true });
      wireAppToService(chain, svc);
      const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
      try {
        await createAndSignIn(app, svc);
        const originalNonce = svc.chain.getNonce;
        let failures = mode === "once" ? 1 : 1000;
        svc.chain.getNonce = async (...args) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("simulated chain read failure");
          }
          return originalNonce(...args);
        };
        const seen = [];
        globalThis.confirm = (m) => { seen.push(m); return false; };
        await anchor(app, "reg-a", "d1".repeat(32));
        svc.chain.getNonce = originalNonce;
        if (mode === "all-three-tries") {
          assert.deepEqual(registrations(svc).map((e) => e.status), [503, 503, 503]);
          assert.equal(app.document.getElementById("status").textContent, TEXT_NOT_ANCHORED);
          assert.equal(countChainSubmissions(chain), 0);
          assert.equal((await ledgerSummary(svc)).actions.length, 0);
          await anchor(app, "reg-a", "d1".repeat(32));
        }
        const regs = registrations(svc);
        assert.equal(regs[0].status, 503);
        assert.equal(regs[0].body.error?.code, "chain_unavailable");
        assert.equal(regs[regs.length - 1].status, 201, JSON.stringify(regs.map((e) => [e.status, e.body])));
        assert.equal(new Set(regs.map((e) => e.idempotencyKey)).size, 1, "every retry uses the same key");
        assert.equal(countChainSubmissions(chain), 1);
        assert.match(rewardsText(app), /^A1: pending/);
        const led = await ledgerSummary(svc);
        assert.equal(led.actions.length, 1);
        assert.equal(led.rewards.length, 1);
      } finally {
        await app.cleanup();
      }
    });
  }
});

describe("remaining reward message rows and saved anchor notes", () => {
  async function setup(options = {}) {
    const svc = await startRealService(options);
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    let app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    const address = await createAndSignIn(app, svc);
    return {
      svc, chain, localStorage,
      get app() { return app; },
      async saveAndReload() {
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("save-wallet").click();
        await waitFor(() => /Wallet saved encrypted/.test(app.document.getElementById("status").textContent));
      },
      async reload() {
        await app.cleanup();
        app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("unlock-wallet").click();
        await waitFor(() => app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
        await waitFor(() => app.document.getElementById("rewards-panel").hidden === false);
        await signInAgain(app);
      },
    };
  }
  async function change(svc, fn) {
    const st = await svc.state();
    fn(st);
    await svc.service._saveState(st);
  }
  const EXPIRED =
    "This reward reservation expired before it was used, so this stamp earned no reward. Wait about 10 minutes, then anchor again to earn a reward. It can sometimes take longer. " + RELEASE_WAIT;
  const UNCONFIRMED = "We couldn't confirm the reward state with the rewards service. Try again in a minute.";

  it("ROW-definite: service refuses a duplicate of a rewarded stamp with a plain reason", async () => {
    const t = await setup({ livePayout: true });
    const realNow = Date.now;
    try {
      await anchor(t.app, "row-d", "e1".repeat(32));
      await finishFirstReward(t.svc, realNow);
      await signInAgain(t.app);
      globalThis.confirm = () => true;
      await anchor(t.app, "row-d", "e1".repeat(32));
      assert.equal(countChainSubmissions(t.chain), 1, "known rewarded stamp is not sent again");
      assert.match(rewardsText(t.app), /^This stamp was already anchored as transaction [0-9a-f]{64}\. It was not anchored again\. A1: paid/);
    } finally { Date.now = realNow; await t.app.cleanup(); }
  });

  for (const kind of ["definite", "uncertain", "expired"]) {
    it("ROW-expired-" + kind + ": expired reservation, replacement reservation fails", async () => {
      const t = await setup();
      const realNow = Date.now;
      try {
        globalThis.confirm = () => false;
        t.svc.faults.dropAllRepliesFor = new RegExp("^/v1/actions$");
        await anchor(t.app, "row-e", "e2".repeat(32));
        t.svc.faults.dropAllRepliesFor = null;
        await moveClocks(t.svc, 61 * 60 * 1000, realNow);
        await t.svc.admin("/v1/admin/tick", {});
        await signInAgain(t.app);
        if (kind === "definite") {
          await change(t.svc, (st) => { for (const a of Object.values(st.apps)) a.enabled = false; });
        } else if (kind === "uncertain") {
          t.svc.chain.getNonce = async () => { throw new Error("simulated chain failure"); };
        } else {
          t.svc.faults.rejectReplacement = registrations(t.svc).length + 1;
        }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "row-e", "e2".repeat(32));
        console.log("ROW", kind, JSON.stringify({prompts, text: rewardsText(t.app), anchors: countChainSubmissions(t.chain), progress: t.app.document.getElementById("anchor-progress").textContent}));
        if (kind === "definite") {
          assert.equal(rewardsText(t.app), "This reward reservation expired before it was used. This stamp is unrewarded. Rewards are not enabled for this app.");
        } else {
          assert.ok(prompts.some((m) => /did not confirm a reservation/.test(m)), prompts.join(" | "));
          assert.equal(countChainSubmissions(t.chain), 0);
          assert.equal(rewardsText(t.app), "We couldn't confirm the reward state with the rewards service. Try again in a minute.");
        }
        assert.doesNotMatch(rewardsText(t.app), /Sign in again|raw expiry/);
      } finally { Date.now = realNow; await t.app.cleanup(); }
    });
  }

  it("ROW-submission: service refuses a submission when another transaction is already attached", async () => {
    const t = await setup();
    try {
      t.svc.faults.transform = async ({ method, path, status, body }) => {
        if (method === "POST" && path === "/v1/actions" && status === 201) {
          await change(t.svc, (st) => { st.actions[body.actionId].tx = "ee".repeat(32); });
          t.svc.faults.transform = null;
        }
        return null;
      };
      await anchor(t.app, "row-s", "e3".repeat(32));
      const sub = t.svc.log.filter((e) => e.method === "POST" && e.path.endsWith("/submission")).at(-1);
      assert.equal(sub.status, 409);
      assert.equal(rewardsText(t.app), "The stamp was anchored, but the reward submission was not recorded. A different transaction is already attached to this action.");
      assert.equal(countChainSubmissions(t.chain), 1);
    } finally { await t.app.cleanup(); }
  });

  it("ROW-refresh: submission recorded, refreshing the builder status fails", async () => {
    const t = await setup();
    try {
      t.svc.faults.transform = ({ method, path, status }) => {
        if (method === "POST" && path.endsWith("/submission") && status === 202) {
          t.svc.faults.readFault = { mode: "5xx", path: new RegExp("^/v1/builder$") };
        }
        return null;
      };
      await anchor(t.app, "row-r", "e4".repeat(32));
      t.svc.faults.readFault = null;
      assert.equal(
        rewardsText(t.app),
        "A1: pending (2000 test tokens) The stamp was anchored and the reward was recorded, but the current reward status could not be loaded. Try again in a minute.",
      );
      assert.equal((await ledgerSummary(t.svc)).actions[0].tx, [...t.chain.txs.keys()][0]);
    } finally { await t.app.cleanup(); }
  });

  it("ROW-none: switching to a new wallet clears the rewards view", async () => {
    const t = await setup();
    try {
      globalThis.confirm = () => true;
      await t.app.document.getElementById("create-wallet").click();
      await waitFor(() => rewardsText(t.app) !== "");
      assert.equal(rewardsText(t.app), "No reward action yet.");
    } finally { await t.app.cleanup(); }
  });

  it("ROW-action: service answers with an action state and no reward entries", async () => {
    const t = await setup();
    try {
      // The real service always attaches a reward to an action. Remove the entries
      // from its answer to reach the app's fallback to the action's own status.
      t.svc.faults.transform = ({ method, path, status, body }) => {
        if (status >= 200 && status < 300 && path.startsWith("/v1/actions")) return { ...body, rewards: [] };
        return null;
      };
      await anchor(t.app, "row-a", "e6".repeat(32));
      assert.equal(rewardsText(t.app), "Action state: pending");
      assert.equal((await ledgerSummary(t.svc)).actions[0].tx, [...t.chain.txs.keys()][0]);
    } finally { await t.app.cleanup(); }
  });

  it("SAME-between-reload: another stamp in between and a reload keep the already-anchored warning", async () => {
    const t = await setup();
    const realNow = Date.now;
    try {
      globalThis.confirm = () => false;
      t.svc.faults.dropAllRepliesFor = new RegExp("^/v1/actions$");
      await anchor(t.app, "same-a", "a1".repeat(32));
      t.svc.faults.dropAllRepliesFor = null;
      t.svc.faults.readFault = { mode: "drop", path: new RegExp("^/v1/(builder|actions/)") };
      await anchor(t.app, "same-b", "a2".repeat(32));
      t.svc.faults.readFault = null;
      assert.equal(countChainSubmissions(t.chain), 1);
      const firstTx = [...t.chain.txs.keys()][0];
      const refusedKey = registrations(t.svc).at(-1).idempotencyKey;
      await t.saveAndReload();

      await moveClocks(t.svc, 61 * 60 * 1000, realNow);
      await t.svc.admin("/v1/admin/tick", {});
      await signInAgain(t.app);
      const before = t.svc.log.length;
      await anchor(t.app, "same-c", "a3".repeat(32));
      assert.equal(rewardsText(t.app), "A1: pending (2000 test tokens)", "another stamp still earns a reward");
      assert.equal(countChainSubmissions(t.chain), 2);
      assert.equal(t.svc.log.slice(before).some((e) => e.idempotencyKey === refusedKey), false, "refused key is not replayed");

      await t.reload();
      const seen = [];
      globalThis.confirm = (m) => { seen.push(m); return false; };
      await anchor(t.app, "same-b", "a2".repeat(32));
      assert.equal(countChainSubmissions(t.chain), 2, "no second anchor of the same stamp after reload");
      assert.ok(rewardsText(t.app).startsWith("This stamp was already anchored as transaction " + firstTx + ". It was not anchored again."), rewardsText(t.app));
    } finally { Date.now = realNow; await t.app.cleanup(); }
  });

  it("SAME-bounded: saved already-anchored notes are kept past 20 entries", async () => {
    const t = await setup();
    try {
      t.svc.faults.dropAllRepliesFor = new RegExp("^/v1/actions$");
      globalThis.confirm = () => false;
      await anchor(t.app, "bound-start", "f0".repeat(32));
      t.svc.faults.dropAllRepliesFor = null;
      const notes = Array.from({ length: 20 }, (_, i) => ({ key: "old-" + i + ":" + "f1".repeat(32), tx: (i + 1).toString(16).padStart(64, "0") }));
      t.localStorage.setItem("thyreos-abv-unconfirmed-anchors", JSON.stringify(notes));
      t.svc.faults.readFault = { mode: "drop", path: new RegExp("^/v1/(builder|actions/)") };
      await anchor(t.app, "bound-new", "f2".repeat(32));
      t.svc.faults.readFault = null;
      const saved = JSON.parse(t.localStorage.getItem("thyreos-abv-unconfirmed-anchors"));
      assert.equal(saved.length, 21);
      assert.equal(saved.some((e) => e.key === notes[0].key), true);
      assert.equal(saved.at(-1).key, "bound-new:" + "f2".repeat(32));
    } finally { await t.app.cleanup(); }
  });
});

const SERVICE_HAS_REGISTRATION_LIMIT = typeof (await loadService()).constants.REGISTRATION_CHAIN_ATTEMPT_LIMIT === "number";
describe("rewards service registration rate limit, real service", () => {
  const hasLimit = SERVICE_HAS_REGISTRATION_LIMIT;
  const WAIT_KEY = "thyreos-abv-rewards-registration-wait";
  const waitText = (seconds) => seconds + (seconds === 1 ? " second" : " seconds");
  const info = (seconds) =>
    "The rewards service is limiting reward requests. Wait " + waitText(seconds) +
    ", then try again. You can still anchor this stamp without a reward.";
  const question = (seconds) =>
    "The rewards service is limiting reward requests. Wait " + waitText(seconds) +
    ", then try again. Anchor this stamp without a reward now?";
  const BOT = "rl-bot";
  const FP = "ab".repeat(32);


  // The merged service before draft PR #189 has no such limit.
  function limitedTest(name, fn) {
    it(name, hasLimit ? {} : { skip: "This service commit has no registration rate limit (added in AGENT-B.V. #189)." }, fn);
  }

  async function fixture(fn, options = {}) {
    const svc = await startRealService(options);
    svc.browser = { requests: [], responses: [], workerLimit: null };
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    let app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    const realNow = Date.now;
    const originalConfirm = globalThis.confirm;
    let frozen = null;
    const f = {
      svc, chain, localStorage,
      prompts: [],
      answer: false,
      failChain: false,
      chainFailures: 0,
      get app() { return app; },
      stored: () => JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}"),
      records: () => Object.values(f.stored()),
      count: () => svc.browser.requests.length,
      // Freeze both clocks so the remaining wait shown to the user is exact.
      elapsed() { return frozen - frozenStart; },
      freeze() {
        frozen = realNow();
        Date.now = () => frozen;
      },
      at(ms) {
        const target = frozenStart + ms;
        const delta = target - frozen;
        svc.advance(delta);
        frozen = target;
      },
    };
    let frozenStart = 0;
    globalThis.confirm = (m) => { f.prompts.push(m); return f.answer; };
    try {
      const address = await createAndSignIn(app, svc);
      f.freeze();
      frozenStart = frozen;
      const originalNonce = svc.chain.getNonce;
      svc.chain.getNonce = async (...args) => {
        if (f.failChain) {
          f.chainFailures += 1;
          throw new Error("simulated chain read failure");
        }
        return originalNonce(...args);
      };
      f.reachLimit = async () => {
        const startLog = registrations(svc).length;
        f.chainFailures = 0;
        f.failChain = true;
        // First click: three failed reads. Second click: two failed reads, then 429.
        await anchor(app, BOT, FP);
        await anchor(app, BOT, FP);
        assert.deepEqual(registrations(svc).slice(startLog).filter((e) => !e.blockedBeforeService).map((e) => e.status), [503, 503, 503, 503, 503, 429],
          JSON.stringify(registrations(svc).map((e) => [e.status, e.body])));
        assert.equal(f.chainFailures, 5);
        f.failChain = false;
      };
      f.saveWallet = async () => {
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("save-wallet").click();
        await waitFor(() => /Wallet saved encrypted/.test(app.document.getElementById("status").textContent));
      };
      f.reload = async () => {
        await app.cleanup();
        app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
        globalThis.confirm = (m) => { f.prompts.push(m); return f.answer; };
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("unlock-wallet").click();
        await waitFor(() => app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
        await waitFor(() => app.document.getElementById("rewards-panel").hidden === false);
        await signInAgain(app);
      };
      await fn(f);
    } finally {
      Date.now = realNow;
      await app.cleanup();
      globalThis.confirm = originalConfirm;
    }
  }

  limitedTest("RL-wait: real failed chain reads reach the limit, the same key waits, also after a click and a reload", async () => {
    await fixture(async (f) => {
      await f.saveWallet();
      await f.reachLimit();
      const limited = registrations(f.svc).at(-1);
      assert.equal(limited.body.error.code, "rate_limited");
      assert.equal(limited.retryAfter, "600");
      assert.deepEqual(f.svc.browser.responses.at(-1), { status: 429, retryAfter: "600" }, "relay forwards Retry-After");
      assert.deepEqual(f.prompts.slice(-1), [question(600)]);
      assert.equal(rewardsText(f.app), info(600));
      assert.equal(f.app.document.getElementById("status").textContent, info(600));
      const saved = f.stored();
      assert.deepEqual(saved, limited.savedAtResponse, "saved key and retry data are unchanged");
      assert.equal(f.records().length, 1);
      const key = f.records()[0].key;
      assert.equal(key, limited.idempotencyKey);
      assert.equal(countChainSubmissions(f.chain), 0);
      assert.equal((await ledgerSummary(f.svc)).actions.length, 0);

      const before = f.count();
      f.prompts.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 1600));
      assert.equal(f.count(), before, "no automatic retry during the wait");

      f.at(1000);
      await anchor(f.app, BOT, FP);
      assert.deepEqual(f.prompts, [question(599)]);
      assert.equal(rewardsText(f.app), info(599));
      assert.equal(f.count(), before, "a second click sends nothing during the wait");

      await f.reload();
      assert.deepEqual(f.stored(), saved);
      f.at(300000);
      await anchor(f.app, BOT, FP);
      f.at(599000);
      await anchor(f.app, BOT, FP);
      assert.equal(rewardsText(f.app), info(1));
      assert.equal(f.count(), before, "no request after reload before the wait ends");
      assert.equal(registrations(f.svc).length, before);
      assert.equal(countChainSubmissions(f.chain), 0);

      f.at(600000);
      await anchor(f.app, BOT, FP);
      const own = registrations(f.svc).filter((e) => JSON.parse(e.requestBody).details?.botId === BOT);
      assert.ok(own.length >= 7);
      assert.equal(new Set(own.map((e) => e.idempotencyKey)).size, 1, "same key after the wait");
      assert.equal(own.at(-1).idempotencyKey, key);
      assert.equal(own.at(-1).status, 201, JSON.stringify(own.map((e) => [e.status, e.body])));
      assert.equal(new Set(own.map((e) => e.requestBody)).size, 1, "same retry data");
      const led = await ledgerSummary(f.svc);
      assert.equal(led.actions.length, 1);
      assert.equal(led.rewards.length, 1);
      assert.equal(countChainSubmissions(f.chain), 1);
      assert.equal(led.actions[0].tx.replace(/^0x/, ""), [...f.chain.txs.keys()][0].replace(/^0x/, ""));
      assert.equal(f.localStorage.getItem(WAIT_KEY), null);
    });
  });

  limitedTest("RL-unrewarded: the user can anchor without a reward during the wait, only once", async () => {
    await fixture(async (f) => {
      await f.saveWallet();
      await f.reachLimit();
      const before = f.count();
      const key = f.records()[0].key;
      f.answer = true;
      f.prompts.length = 0;
      await anchor(f.app, BOT, FP);
      assert.deepEqual(f.prompts, [question(600)]);
      assert.equal(countChainSubmissions(f.chain), 1, "anchored without a reward during the wait");
      assert.equal(rewardsText(f.app), "This stamp was saved without a reward. Anchor a different stamp to earn a reward.");
      assert.equal((await ledgerSummary(f.svc)).actions.length, 0);
      assert.equal(f.records()[0].key, key);
      assert.equal(f.records()[0].savedWithoutReward, true);
      assert.equal(f.records()[0].anchorTx, [...f.chain.txs.keys()][0]);
      await f.reload();
      await anchor(f.app, BOT, FP);
      assert.equal(f.count(), before, "anchoring without a reward sends no reservation request during the wait");
      assert.equal(countChainSubmissions(f.chain), 1, "the same stamp is not anchored again");
    });
  });

  limitedTest("RL-anchored: an already anchored stamp keeps its transaction during the wait", async () => {
    await fixture(async (f) => {
      await anchor(f.app, "rl-first", "ad".repeat(32));
      for (let i = 0; i < 6; i += 1) {
        await f.svc.admin("/v1/admin/tick", {});
        const led = await ledgerSummary(f.svc);
        if (led.rewards.some((r) => r.rule === "A1" && r.status === "paid")) break;
        f.at(f.elapsed() + 11 * 60 * 1000);
      }
      assert.ok((await ledgerSummary(f.svc)).rewards.some((r) => r.rule === "A1" && r.status === "paid"));
      await signInAgain(f.app);

      f.svc.faults.dropSubmissionBefore = true;
      await anchor(f.app, BOT, FP);
      assert.equal(countChainSubmissions(f.chain), 2, rewardsText(f.app));
      const record = f.records().find((r) => r.anchorTx);
      assert.ok(record, JSON.stringify(f.stored()));
      assert.notEqual(record.savedWithoutReward, true);
      const tx = record.anchorTx;

      // The earlier stamp's replay is lost on the way to the service while another
      // stamp reaches the limit with failed chain reads.
      f.svc.faults.dropKey = record.key;
      // Earlier settlement and later replays of the other stamp are separate.
      f.failChain = true;
      for (let i = 0; i < 6 && !registrations(f.svc).some((e) => e.status === 429); i += 1) {
        await anchor(f.app, "rl-limit", "ae".repeat(32));
      }
      f.failChain = false;
      f.svc.faults.dropKey = null;
      const limited = registrations(f.svc).find((e) => e.status === 429);
      assert.ok(limited, JSON.stringify(registrations(f.svc).map((e) => [e.status, e.body])));

      const before = f.count();
      f.prompts.length = 0;
      await anchor(f.app, BOT, FP);
      assert.equal(f.count(), before);
      assert.deepEqual(f.prompts, []);
      assert.equal(countChainSubmissions(f.chain), 2);
      assert.equal(rewardsText(f.app),
        "This stamp was already anchored. The rewards service is limiting reward requests. Wait " +
        waitText(Number(limited.retryAfter)) + ", then anchor this same stamp again to check it.");
      const kept = f.records().find((r) => r.key === record.key);
      assert.equal(kept.anchorTx, tx);

      f.at(f.elapsed() + 600000);
      await anchor(f.app, BOT, FP);
      assert.equal(countChainSubmissions(f.chain), 2, "no second anchor after the wait");
      const led = await ledgerSummary(f.svc);
      assert.equal(led.actions.filter((a) => String(a.tx || "").replace(/^0x/, "") === tx.replace(/^0x/, "")).length, 1);
    }, { livePayout: true });
  });

  limitedTest("RL-headers: missing, zero, invalid and very large Retry-After give a bounded wait", async () => {
    await fixture(async (f) => {
      const cases = [
        [null, 60],
        ["0", 60],
        ["later", 60],
        ["-10", 60],
        ["Wed, 21 Oct 2015 07:28:00 GMT", 60],
        ["9".repeat(200), 600],
      ];
      let elapsed = 0;
      for (let i = 0; i < cases.length; i += 1) {
        const [header, expected] = cases[i];
        f.svc.faults.retryAfter = header;
        // Make the real service limit active again before each case.
        f.failChain = true;
        let found = false;
        for (let n = 0; n < 8 && !found; n += 1) {
          const countBefore = registrations(f.svc).length;
          await anchor(f.app, BOT, FP);
          found = registrations(f.svc).slice(countBefore).some((e) => e.status === 429);
        }
        f.failChain = false;
        assert.ok(found, "limit reached for header " + String(header).slice(0, 20));
        assert.equal(rewardsText(f.app), info(expected));
        const key = f.records()[0].key;
        const before = f.count();
        elapsed += expected * 1000 - 1000;
        f.at(elapsed);
        await anchor(f.app, BOT, FP);
        assert.equal(f.count(), before, "no request before the bounded wait ends");
        assert.equal(f.records()[0].key, key);
        elapsed += 1000;
        f.at(elapsed);
      }
      // After the capped wait, the user can try again even if the header was enormous.
      await anchor(f.app, BOT, FP);
      assert.equal(registrations(f.svc).at(-1).status, 201);
      assert.equal(countChainSubmissions(f.chain), 1);
      assert.equal((await ledgerSummary(f.svc)).actions.length, 1);
    });
  });

  limitedTest("RL-storage: if the wait cannot be saved, this page still does not retry early", async () => {
    await fixture(async (f) => {
      const setItem = f.localStorage.setItem.bind(f.localStorage);
      f.localStorage.setItem = (k, v) => {
        if (k === WAIT_KEY) throw new Error("storage full");
        return setItem(k, v);
      };
      await f.reachLimit();
      const before = f.count();
      await anchor(f.app, BOT, FP);
      assert.equal(f.count(), before);
      assert.equal(rewardsText(f.app), info(600));
      f.at(600000);
      f.localStorage.setItem = setItem;
      await anchor(f.app, BOT, FP);
      assert.equal(countChainSubmissions(f.chain), 1);
      assert.equal((await ledgerSummary(f.svc)).actions.length, 1);
    });
  });

  it("RL-other-429: the app Worker's own 429 is not treated as the rewards service limit", async () => {
    await fixture(async (f) => {
      const worker = createThyreosRelayHandler();
      f.svc.browser.workerLimit = () => worker(
        new Request("http://localhost/api/health", { headers: { "CF-Connecting-IP": "203.0.113.9" } }),
        { RELAY_RATE_LIMITER: { async limit() { return { success: false }; } } },
      );
      const direct = await f.svc.browser.workerLimit();
      assert.equal(direct.status, 429);
      assert.deepEqual(await direct.json(), { ok: false, error: "Rate limit exceeded." });
      await anchor(f.app, BOT, FP);
      assert.equal(f.count(), 1);
      assert.equal(f.localStorage.getItem(WAIT_KEY), null);
      assert.equal(f.prompts.some((p) => p.includes("limiting reward requests")), false);
      assert.equal(rewardsText(f.app).includes("limiting reward requests"), false);

      // With the Worker limit gone, the app immediately sends the next request.
      f.svc.browser.workerLimit = null;
      await anchor(f.app, "rl-next", "af".repeat(32));
      assert.equal(f.count(), 2);
      assert.equal(registrations(f.svc).at(-1).status, 201);
      assert.equal(f.svc.browser.responses.at(-1).retryAfter, null);
    });
  });
  it("QA5: a new wallet in the same browser is not told to wait", async () => {
    await fixture(async (f) => {
      await f.reachLimit();
      const first = f.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
      f.prompts.length = 0;
      await anchor(f.app, "wait-a", "a1".repeat(32));
      const sameWallet = rewardsText(f.app) + " " + f.prompts.join(" ");
      assert.match(sameWallet, /limiting reward requests/, sameWallet);
      f.answer = true;
      await f.app.document.getElementById("create-wallet").click();
      await waitFor(() => f.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") !== first);
      const second = f.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
      await f.svc.admin("/v1/admin/builders", { payoutWallet: second, humanCheckPassed: true });
      await waitFor(() => f.app.document.getElementById("rewards-panel").hidden === false);
      await f.app.document.getElementById("rewards-sign-in").click();
      await waitFor(() => /Rewards session is active/.test(f.app.document.getElementById("status").textContent));
      f.prompts.length = 0;
      f.answer = true;
      await anchor(f.app, "wait-b", "b1".repeat(32));
      const other = rewardsText(f.app) + " " + f.prompts.join(" ");
      console.log("QA5", JSON.stringify({sameWallet, other, anchors: countChainSubmissions(f.chain)}));
      assert.doesNotMatch(other, /limiting reward requests/, other);
    });
  });

  it("QA5: an old browser-wide wait from 9b71e00 still applies to the wallet that saved it", async () => {
    await fixture(async (f) => {
      await f.reachLimit();
      const first = f.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
      const scopedKey = WAIT_KEY + ":" + first;
      const scoped = JSON.parse(f.localStorage.getItem(scopedKey) || "null");
      const until = scoped?.until || Date.now() + 120000;
      f.localStorage.removeItem(scopedKey);
      f.localStorage.setItem(WAIT_KEY, JSON.stringify({ until }));
      f.prompts.length = 0;
      await anchor(f.app, "legacy-a", "c1".repeat(32));
      f.answer = true;
      const sameWallet = rewardsText(f.app) + " " + f.prompts.join(" ");
      assert.match(sameWallet, /limiting reward requests/, sameWallet);
      await f.app.document.getElementById("create-wallet").click();
      await waitFor(() => f.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") !== first);
      const second = f.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
      await f.svc.admin("/v1/admin/builders", { payoutWallet: second, humanCheckPassed: true });
      await waitFor(() => f.app.document.getElementById("rewards-panel").hidden === false);
      await f.app.document.getElementById("rewards-sign-in").click();
      await waitFor(() => /Rewards session is active/.test(f.app.document.getElementById("status").textContent));
      f.prompts.length = 0;
      f.answer = true;
      await anchor(f.app, "legacy-b", "d1".repeat(32));
      const other = rewardsText(f.app) + " " + f.prompts.join(" ");
      console.log("QA5-legacy", JSON.stringify({sameWallet, other}));
      assert.doesNotMatch(other, /limiting reward requests/, other);
    });
  });


});

describe("Agent BV follow-up on 9b71e00", () => {
  async function setup(options = {}) {
    const rewardsEnabled = options.rewardsEnabled !== false;
    const svc = await startRealService(options);
    const chain = createChainMock({ rewardsEnabled });
    if (rewardsEnabled) wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    let app = await loadBrowserApp({ rewardsEnabled, sessionStorage, chain, localStorage });
    let address = null;
    if (rewardsEnabled) address = await createAndSignIn(app, svc);
    else {
      await app.document.getElementById("create-wallet").click();
      await waitFor(() => app.document.getElementById("wallet-address").textContent);
      address = app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
    }
    return {
      svc, chain, localStorage, sessionStorage,
      get app() { return app; },
      async saveAndReload() {
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("save-wallet").click();
        await waitFor(() => /Wallet saved encrypted/.test(app.document.getElementById("status").textContent));
      },
      async reload() {
        await app.cleanup();
        app = await loadBrowserApp({ rewardsEnabled, sessionStorage, chain, localStorage });
        if (!rewardsEnabled) return;
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("unlock-wallet").click();
        await waitFor(() => app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
        await waitFor(() => app.document.getElementById("rewards-panel").hidden === false);
        await signInAgain(app);
      },
    };
  }

  const MAYBE = /^This browser couldn't read the saved data for this stamp\. This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet\./;

  for (const reload of [false, true]) {
    it("ITEM5: lost submission reply, other stamp, then original sends nothing" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        t.svc.faults.dropSubmissionReplies = true;
        await anchor(t.app, "item5-a", "a5".repeat(32));
        const firstTx = [...t.chain.txs.keys()][0];
        assert.equal(countChainSubmissions(t.chain), 1);
        await anchor(t.app, "item5-b", "b5".repeat(32));
        if (reload) {
          await t.saveAndReload();
          await t.reload();
        }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "item5-a", "a5".repeat(32));
        assert.equal(countChainSubmissions(t.chain), 2, "original stamp was not anchored again; count=" + countChainSubmissions(t.chain) + " text=" + rewardsText(t.app));
        assert.ok(rewardsText(t.app).startsWith("This stamp was already anchored as transaction " + firstTx + ". It was not anchored again."), rewardsText(t.app));
        assert.match(rewardsText(t.app), /A1:/, rewardsText(t.app));
      } finally { await t.app.cleanup(); }
    });
  }

  it("ITEM4: retry of the same stamp does not warn that the first reward is pending", async () => {
    const t = await setup();
    try {
      await anchor(t.app, "item4-a", "a4".repeat(32));
      globalThis.confirm = () => false;
      await anchor(t.app, "item4-a", "a4".repeat(32));
      assert.doesNotMatch(warnTexts(t.app), /first reward is still being processed/, warnTexts(t.app));
    } finally { await t.app.cleanup(); }
  });

  it("ITEM4: later A2 pending does not show the first-reward warning", async () => {
    const t = await setup({ livePayout: true });
    const realNow = Date.now;
    try {
      await anchor(t.app, "item4-p", "c4".repeat(32));
      await finishFirstReward(t.svc, realNow);
      await signInAgain(t.app);
      await anchor(t.app, "item4-q", "d4".repeat(32));
      await anchor(t.app, "item4-r", "e4".repeat(32));
      assert.doesNotMatch(warnTexts(t.app), /first reward is still being processed/, warnTexts(t.app) + " | " + rewardsText(t.app));
    } finally { Date.now = realNow; await t.app.cleanup(); }
  });

  it("ITEM4: different stamp while the first reward is pending still warns", async () => {
    const t = await setup();
    try {
      await anchor(t.app, "item4-x", "f4".repeat(32));
      await anchor(t.app, "item4-y", "04".repeat(32));
      assert.match(warnTexts(t.app), /Your first reward is still being processed, so this stamp will not earn a reward\./);
    } finally { await t.app.cleanup(); }
  });

  for (const reload of [false, true]) {
    it("ITEM7: damaged saved transaction hash asks before sending" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        t.svc.faults.dropSubmissionReplies = true;
        await anchor(t.app, "item7-a", "a7".repeat(32));
        const store = JSON.parse(t.localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}");
        assert.ok(Object.keys(store).length >= 1, "saved reservation");
        for (const id of Object.keys(store)) {
          if (store[id].anchorTx) store[id].anchorTx = "damaged";
        }
        t.localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, JSON.stringify(store));
        t.localStorage.removeItem("thyreos-abv-unconfirmed-anchors");
        t.localStorage.removeItem("thyreos-abv-sent-stamps");
        t.sessionStorage.clear();
        if (reload) {
          await t.saveAndReload();
          await t.reload();
        }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        const before = countChainSubmissions(t.chain);
        await anchor(t.app, "item7-a", "a7".repeat(32));
        assert.ok(prompts.some((m) => MAYBE.test(m)), "asked: " + prompts.join(" | ") + " text=" + rewardsText(t.app));
        assert.equal(countChainSubmissions(t.chain), before, "cancel sends nothing");
      } finally { await t.app.cleanup(); }
    });
  }

  it("ITEM8: lost earlier reward is named without action id and without savedWithoutReward", async () => {
    const t = await setup();
    const realNow = Date.now;
    try {
      t.svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      globalThis.confirm = () => true;
      await anchor(t.app, "item8-a", "a8".repeat(32));
      t.svc.faults.dropAllRepliesFor = null;
      const store = JSON.parse(t.localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}");
      for (const rec of Object.values(store)) {
        delete rec.actionId;
        delete rec.savedWithoutReward;
      }
      t.localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, JSON.stringify(store));
      await anchor(t.app, "item8-b", "b8".repeat(32));
      assert.match(rewardsText(t.app), /An earlier stamp lost its reward: stamp with Bot ID item8-a\./, rewardsText(t.app));
    } finally { Date.now = realNow; await t.app.cleanup(); }
  });

  it("ITEM9: oldest already-anchored note is kept, so a later retry still knows the stamp", async () => {
    const t = await setup();
    try {
      const notes = Array.from({ length: 21 }, (_, i) => ({ key: "old-" + i + ":" + "f1".repeat(32), tx: (i + 1).toString(16).padStart(64, "0") }));
      t.localStorage.setItem("thyreos-abv-unconfirmed-anchors", JSON.stringify(notes));
      const prompts = [];
      globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
      await anchor(t.app, "old-0", "f1".repeat(32));
      assert.equal(countChainSubmissions(t.chain), 0, "oldest noted stamp was not sent again; prompts=" + prompts.join(" | ") + " text=" + rewardsText(t.app));
      const saved = JSON.parse(t.localStorage.getItem("thyreos-abv-unconfirmed-anchors"));
      assert.equal(saved.some((e) => e.key === notes[0].key), true);
    } finally { await t.app.cleanup(); }
  });

  it("CLEAN: brand-new stamp in a clean browser is not asked", async () => {
    const t = await setup();
    try {
      const prompts = [];
      globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
      await anchor(t.app, "clean-a", "c1".repeat(32));
      assert.deepEqual(prompts, []);
      assert.equal(countChainSubmissions(t.chain), 1);
    } finally { await t.app.cleanup(); }
  });

  for (const reload of [false, true]) {
    it("RULE: unreadable reservation store asks before a new send" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        t.localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, "{not-json");
        if (reload) {
          await t.saveAndReload();
          await t.reload();
        }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "rule-u", "d1".repeat(32));
        assert.ok(prompts.some((m) => MAYBE.test(m)), "asked: " + prompts.join(" | "));
        assert.equal(countChainSubmissions(t.chain), 0);
      } finally { await t.app.cleanup(); }
    });
  }

  it("REWARDS-OFF: damaged reward records do not add a question", async () => {
    const t = await setup({ rewardsEnabled: false });
    try {
      const prompts = [];
      globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
      await anchor(t.app, "off-a", "0f".repeat(32));
      assert.deepEqual(prompts, []);
      assert.equal(countChainSubmissions(t.chain), 1);
      t.localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, "{not-json");
      await anchor(t.app, "off-b", "1f".repeat(32));
      assert.deepEqual(prompts, [], "rewards off does not ask about damaged reward records");
      assert.equal(countChainSubmissions(t.chain), 2);
    } finally { await t.app.cleanup(); }
  });
});


describe("anchor send rule paths", () => {
  async function setup() {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    let app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    const address = await createAndSignIn(app, svc);
    return {
      svc, chain, localStorage, sessionStorage,
      get app() { return app; },
      async saveAndReload() {
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("save-wallet").click();
        await waitFor(() => /Wallet saved encrypted/.test(app.document.getElementById("status").textContent));
      },
      async reload() {
        await app.cleanup();
        app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("unlock-wallet").click();
        await waitFor(() => app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
        await waitFor(() => app.document.getElementById("rewards-panel").hidden === false);
        await signInAgain(app);
      },
    };
  }
  const MAYBE = /^This browser couldn't read the saved data for this stamp\. This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet\./;

  for (const reload of [false, true]) {
    it("RULE-set-aside: set-aside reservation data asks before sending" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        t.localStorage.setItem(REWARDS_RESERVATION_STORE_KEY + "-set-aside", JSON.stringify(["{broken"]));
        if (reload) { await t.saveAndReload(); await t.reload(); }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "aside-a", "aa".repeat(32));
        assert.ok(prompts.some((m) => MAYBE.test(m)), prompts.join(" | "));
        assert.equal(countChainSubmissions(t.chain), 0);
      } finally { await t.app.cleanup(); }
    });

    it("RULE-notes-damaged: damaged saved anchor notes ask before sending" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        t.localStorage.setItem("thyreos-abv-unconfirmed-anchors", "{broken");
        if (reload) { await t.saveAndReload(); await t.reload(); }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "notes-a", "ab".repeat(32));
        assert.ok(prompts.some((m) => MAYBE.test(m)), prompts.join(" | "));
        assert.equal(countChainSubmissions(t.chain), 0);
      } finally { await t.app.cleanup(); }
    });

    it("RULE-9b71-note: a 9b71e00 already-anchored note still stops a silent second anchor" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        const tx = "cd".repeat(32);
        t.localStorage.setItem("thyreos-abv-unconfirmed-anchors", JSON.stringify([{ key: "oldnote:" + "ac".repeat(32), tx }]));
        if (reload) { await t.saveAndReload(); await t.reload(); }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "oldnote", "ac".repeat(32));
        assert.equal(countChainSubmissions(t.chain), 0, "noted stamp not sent; prompts=" + prompts.join(" | ") + " text=" + rewardsText(t.app));
      } finally { await t.app.cleanup(); }
    });

    it("RULE-marker: a 9b71e00 anchor marker with no hash asks before sending" + (reload ? " after reload" : ""), async () => {
      const t = await setup();
      try {
        t.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({ botId: "mark-a", fingerprint: "ad".repeat(32), tx: null }));
        if (reload) { await t.saveAndReload(); await t.reload(); }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "mark-a", "ad".repeat(32));
        assert.ok(prompts.some((m) => m === "This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet. Check your earlier transactions before you continue. Anchor it again? This sends a new transaction. Cancel sends nothing."), "prompts=" + prompts.join(" | ") + " text=" + rewardsText(t.app));
        assert.equal(prompts.some((m) => /storage is full/i.test(m)), false, prompts.join(" | "));
        assert.equal(countChainSubmissions(t.chain), 0);
      } finally { await t.app.cleanup(); }
    });
  }
});

describe("429 on replacement of an expired reservation", () => {
  it("ITEM10: 429 on the request that replaces an expired reservation", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain, localStorage });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      globalThis.confirm = () => false;
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "item10", "aa".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      assert.equal(countChainSubmissions(chain), 0, "declined, nothing anchored");
      const savedKey = Object.values(JSON.parse(localStorage.getItem(REWARDS_RESERVATION_STORE_KEY) || "{}"))[0]?.key;
      assert.ok(savedKey, "saved reservation key");
      await moveClocks(svc, 61 * 60 * 1000, realNow);
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);
      const start = registrations(svc).length;
      // Limit only the replacement key, not the replay of the expired reservation.
      const original = svc.upstream;
      svc.faults.rateLimitAnyNewKey = savedKey;
      const prompts = [];
      globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
      await anchor(app, "item10", "aa".repeat(32));
      const after = registrations(svc).slice(start);
      const replacement = after.filter((e) => e.idempotencyKey && e.idempotencyKey !== savedKey);
      assert.ok(replacement.some((e) => e.status === 429 && e.body?.error?.code === "rate_limited"), JSON.stringify(after.map((e) => [e.status, e.idempotencyKey, e.body?.error?.code])));
      assert.match(rewardsText(app) + " " + prompts.join(" "), /limiting reward requests/, rewardsText(app) + " | " + prompts.join(" | "));
      assert.equal(countChainSubmissions(chain), 0, "declined, so the replacement limit sent no anchor");
    } finally { Date.now = realNow; await app.cleanup(); }
  });
});

describe("QA follow-up on 9b71e008", () => {
  async function setup(options = {}) {
    const rewardsEnabled = options.rewardsEnabled !== false;
    const svc = await startRealService(options);
    const chain = createChainMock({ rewardsEnabled });
    if (rewardsEnabled) wireAppToService(chain, svc);
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    let app = await loadBrowserApp({ rewardsEnabled, sessionStorage, chain, localStorage });
    let address = null;
    if (rewardsEnabled) address = await createAndSignIn(app, svc);
    else {
      await app.document.getElementById("create-wallet").click();
      await waitFor(() => app.document.getElementById("wallet-address").textContent);
    }
    return {
      svc, chain, localStorage, sessionStorage,
      get app() { return app; },
      async saveAndReload() {
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("save-wallet").click();
        await waitFor(() => /Wallet saved encrypted/.test(app.document.getElementById("status").textContent));
      },
      async reload() {
        await app.cleanup();
        app = await loadBrowserApp({ rewardsEnabled, sessionStorage, chain, localStorage });
        app.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app.document.getElementById("unlock-wallet").click();
        await waitFor(() => app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
        if (rewardsEnabled) {
          await waitFor(() => app.document.getElementById("rewards-panel").hidden === false);
          await signInAgain(app);
        }
      },
    };
  }

  for (const mode of ["plain", "reload", "between"]) {
    it("QA1: retry of a stamp saved during the first-reward hold asks first (" + mode + ")", async () => {
      const t = await setup();
      try {
        await anchor(t.app, "hold-first", "11".repeat(32));
        await anchor(t.app, "hold-second", "22".repeat(32));
        const before = countChainSubmissions(t.chain);
        if (mode === "between") await anchor(t.app, "hold-third", "33".repeat(32));
        if (mode === "reload") { await t.saveAndReload(); await t.reload(); }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        const mid = countChainSubmissions(t.chain);
        await anchor(t.app, "hold-second", "22".repeat(32));
        assert.ok(prompts.some((m) => /already anchored/.test(m)), "asked: " + prompts.join(" | ") + " text=" + rewardsText(t.app));
        assert.equal(countChainSubmissions(t.chain), mid, "cancel sends nothing");
        assert.ok(before >= 2);
      } finally { await t.app.cleanup(); }
    });

    it("QA2: retry after accepting an unrewarded anchor asks first (" + mode + ")", async () => {
      const t = await setup();
      try {
        t.svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
        globalThis.confirm = () => true;
        await anchor(t.app, "qa-retry", "44".repeat(32));
        t.svc.faults.dropAllRepliesFor = null;
        if (mode === "between") await anchor(t.app, "qa-other", "55".repeat(32));
        if (mode === "reload") { await t.saveAndReload(); await t.reload(); }
        const prompts = [];
        globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
        await anchor(t.app, "qa-retry", "44".repeat(32));
        const mid = countChainSubmissions(t.chain);
        prompts.length = 0;
        await anchor(t.app, "qa-retry", "44".repeat(32));
        assert.ok(prompts.some((m) => /already anchored/.test(m)), "asked: " + prompts.join(" | ") + " text=" + rewardsText(t.app));
        assert.equal(countChainSubmissions(t.chain), mid, "cancel sends nothing");
      } finally { await t.app.cleanup(); }
    });
  }

  it("QA3: replacement reservation 503 asks before anchoring", async () => {
    const t = await setup();
    const realNow = Date.now;
    try {
      globalThis.confirm = () => false;
      t.svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(t.app, "qa3", "66".repeat(32));
      t.svc.faults.dropAllRepliesFor = null;
      assert.equal(countChainSubmissions(t.chain), 0);
      await moveClocks(t.svc, 61 * 60 * 1000, realNow);
      await t.svc.admin("/v1/admin/tick", {});
      await signInAgain(t.app);
      const originalNonce = t.svc.chain.getNonce;
      let nonceCalls = 0; t.svc.chain.getNonce = async () => { nonceCalls += 1; throw new Error("simulated chain read failure"); };
      const prompts = [];
      globalThis.confirm = (m) => { prompts.push(String(m)); return false; };
      await anchor(t.app, "qa3", "66".repeat(32));
      t.svc.chain.getNonce = originalNonce;
      const led = await ledgerSummary(t.svc); console.log("QA3", JSON.stringify({led, nonceCalls, prompts, text: rewardsText(t.app), anchors: countChainSubmissions(t.chain), regs: registrations(t.svc).map(e => [e.status, e.idempotencyKey, e.replayed])}));
      assert.ok(prompts.length > 0, "asked before anchoring; text=" + rewardsText(t.app));
      assert.equal(countChainSubmissions(t.chain), 0, "cancel sends nothing");
    } finally { Date.now = realNow; await t.app.cleanup(); }
  });

  it("QA8: rewards off shows the save option and reload can unlock", async () => {
    const t = await setup({ rewardsEnabled: false });
    try {
      assert.equal(t.app.document.getElementById("persist-box").hidden, false);
      const address = t.app.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
      await t.saveAndReload();
      await t.app.cleanup();
      const app2 = await loadBrowserApp({ rewardsEnabled: false, sessionStorage: t.sessionStorage, chain: t.chain, localStorage: t.localStorage });
      try {
        assert.equal(app2.document.getElementById("persist-box").hidden, false);
        app2.document.getElementById("wallet-password").value = "reload-test-password-1";
        await app2.document.getElementById("unlock-wallet").click();
        await waitFor(() => app2.document.getElementById("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") === address);
      } finally { await app2.cleanup(); }
    } finally { await t.app.cleanup(); }
  });
});


describe("clock skew, wait scope, history repair", () => {
  it("QA4: slow browser clock does not say the reward was lost", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage: createMemoryStorage() });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      globalThis.confirm = () => false;
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "skew-slow", "77".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      const shift = 61 * 60 * 1000;
      svc.advance(shift);
      Date.now = () => realNow() + shift - 2 * 60 * 1000;
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);
      globalThis.confirm = () => true;
      await anchor(app, "skew-slow", "77".repeat(32));
      assert.doesNotMatch(rewardsText(app), /This reward was lost/, rewardsText(app));
    } finally { Date.now = realNow; await app.cleanup(); }
  });

  it("QA4: fast browser clock does not say the reward was lost", async () => {
    const svc = await startRealService();
    const chain = createChainMock({ rewardsEnabled: true });
    wireAppToService(chain, svc);
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain, localStorage: createMemoryStorage() });
    const realNow = Date.now;
    try {
      await createAndSignIn(app, svc);
      globalThis.confirm = () => false;
      svc.faults.dropAllRepliesFor = /^\/v1\/actions$/;
      await anchor(app, "skew-fast", "78".repeat(32));
      svc.faults.dropAllRepliesFor = null;
      const shift = 61 * 60 * 1000;
      svc.advance(shift);
      Date.now = () => realNow() + shift + 2 * 60 * 1000;
      await svc.admin("/v1/admin/tick", {});
      await signInAgain(app);
      globalThis.confirm = () => true;
      await anchor(app, "skew-fast", "78".repeat(32));
      assert.doesNotMatch(rewardsText(app), /This reward was lost/, rewardsText(app));
    } finally { Date.now = realNow; await app.cleanup(); }
  });
});
