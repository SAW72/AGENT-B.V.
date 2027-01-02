import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
  countChainSubmissions,
  readHistory,
} from "./browser_app_harness.mjs";
import {
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  deriveThyreosAddress,
  hexToBytes,
} from "../shared/thyreos-client/wallet.mjs";
import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import { attachThyreosSessionWebSocket } from "../shared/thyreos-client/relay.mjs";

function ageSavedAnchors(f, confirmed = 0) {
  // The original transaction is still absent and has not consumed the confirmed nonce.
  const walletKeys = new Set();
  for (const record of JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]")) {
    walletKeys.add(record.key);
  }
  for (const key of walletKeys) {
    const record = JSON.parse(f.localStorage.getItem(key) || "null");
    if (!record) continue;
    record.sentAt = Date.now() - 61000;
    record.updatedAt = record.sentAt;
    f.localStorage.setItem(key, JSON.stringify(record));
  }
  f.confirmedNonce = confirmed;
}

const apps = [];
let restoreEnv = null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get() { return "application/json"; } },
    async text() { return JSON.stringify(body); },
    async json() { return body; },
  };
}

afterEach(async () => {
  const closing = apps.splice(0);
  for (const app of closing) {
    app.document.hidden = true;
    for (const handler of app.document.listeners?.visibilitychange || []) {
      handler({ type: "visibilitychange", target: app.document });
    }
  }
  // Keep bindings until the fixture timers below are cleared is unnecessary:
  // each test restores only the navigation lock descriptor.
  if (restoreEnv) restoreEnv();
  restoreEnv = null;
});
after(() => {
  setTimeout(() => process.exit(process.exitCode || 0), 100).unref();
});

async function fixture(rewardsEnabled) {
  const originalLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
  const queues = new Map();
  const lockNames = [];
  const locks = {
    request(name, options, callback) {
      lockNames.push(name);
      const run = typeof options === "function" ? options : callback;
      const previous = queues.get(name) || Promise.resolve();
      const current = previous.then(() => run({ name }));
      queues.set(name, current.catch(() => {}));
      return current;
    },
  };
  Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: locks });
  restoreEnv = () => {
    if (originalLocks) Object.defineProperty(globalThis.navigator, "locks", originalLocks);
    else delete globalThis.navigator.locks;
  };

  const chain = createChainMock({ rewardsEnabled });
  const localStorage = createMemoryStorage();
  const f = {
    chain, localStorage, lockNames, prompts: [], answer: false,
    submits: 0,
    mode: "normal",
    holdReply: null,
    holdInclusion: null,
    savedAtSubmit: [],
    failHistory: false,
  };
  const originalFetch = chain.fetchImpl;
  chain.fetchImpl = async (url, init) => {
    const href = String(url);
    if (f.intercept) {
      const intercepted = await f.intercept(href, init || {});
      if (intercepted) return intercepted;
    }
    if (href.includes("/api/thyreos/nonce/")) {
      // A transaction that the test has not included has not consumed its confirmed nonce.
      let confirmed = f.submits;
      const address = href.split("/api/thyreos/nonce/")[1].toLowerCase();
      for (const [index, record] of [...chain.txs.values()].entries()) {
        if (record.included !== false) continue;
        const payload = String(record.payload || "");
        if (payload.length === 240) {
          const nonce = Number(Buffer.from(payload.slice(224), "hex").readBigUInt64LE());
          const sender = payload.slice(64, 128);
          if (sender === address) confirmed = Math.min(confirmed, nonce);
          else if (![...chain.txs.values()].some((r) => String(r.payload || "").slice(64, 128) === address)) {
            confirmed = Math.min(confirmed, nonce);
          }
        } else {
          confirmed = Math.min(confirmed, index);
        }
      }
      if (typeof f.confirmedNonce === "number") {
        return response({ confirmed: f.confirmedNonce, pending: f.submits });
      }
      return response({ confirmed, pending: f.submits });
    }
    const tx = href.match(/^\/api\/thyreos\/tx\/([0-9a-f]+)$/i);
    if (tx && f.blockTxReads) {
      f.blockedTxReads = (f.blockedTxReads || 0) + 1;
      return response({ error: "unavailable" }, 503);
    }
    if (tx && f.holdInclusion) await f.holdInclusion.promise;
    return originalFetch(url, init);
  };

  const Base = chain.MockWebSocket;
  function record(payload) {
    const sender = bytesToHex(deriveThyreosAddress(hexToBytes(payload.publicKey)));
    const nonce = Number(payload.nonce || 0);
    const commitment = String(payload.commitment).toLowerCase();
    const tx = bytesToHex(computeAnchorTxId(buildAnchorMessage({
      chainIdHex: PINNED_CHAIN_ID, senderAddress: sender, commitment, nonce,
    })));
    const le = Buffer.alloc(24);
    le.writeBigUInt64LE(BigInt(nonce), 16);
    return {
      tx, included: true,
      payload: PINNED_CHAIN_ID + sender + commitment + le.toString("hex"),
      blockHeight: 7, height: 7, confirmations: 100, finality: "final", commitment,
    };
  }

  chain.MockWebSocket = class extends Base {
    send(text) {
      const payload = JSON.parse(text);
      f.submits += 1;
      f.savedAtSubmit.push({
        pending: localStorage.getItem("thyreos-abv-anchor-pending"),
        record: (() => {
          const key = "thyreos-abv-anchor-send:" + bytesToHex(deriveThyreosAddress(hexToBytes(payload.publicKey))) + ":shared-stamp:" + "ab".repeat(32);
          return localStorage.getItem(key);
        })(),
      });
      if (f.holdReply) {
        super.send(text);
        const originalDispatch = this.dispatch.bind(this);
        this.dispatch = (type, event) => {
          if (type === "message") {
            f.holdReply.promise.then(() => originalDispatch(type, event));
            return;
          }
          originalDispatch(type, event);
        };
        return;
      }
      super.send(text);
    }
  };

  f.useRelay = (drop) => {
    f.relaySubmits = 0;
    f.drop = drop;
    chain.MockWebSocket = class {
      constructor() {
        this.readyState = 0;
        this.events = new Map();
        const serverEvents = new Map();
        const client = this;
        const server = {
          accept() {},
          addEventListener(type, fn) {
            if (!serverEvents.has(type)) serverEvents.set(type, []);
            serverEvents.get(type).push(fn);
          },
          send(data) {
            queueMicrotask(() => client.dispatch("message", { data }));
          },
          close() {
            queueMicrotask(() => {
              if (client.readyState !== 3) {
                client.readyState = 3;
                client.dispatch("close", {});
              }
            });
          },
        };
        this.serverEvents = serverEvents;
        const connectTcp = async () => {
          if (f.drop === "closed_port") {
            const err = new Error("connect ECONNREFUSED");
            err.code = "ECONNREFUSED";
            throw err;
          }
          let controller;
          const encoder = new TextEncoder();
          const readable = new ReadableStream({ start(c) { controller = c; } });
          const end = () => { try { controller.close(); } catch {} };
          const writable = new WritableStream({
            write(chunk) {
              const line = new TextDecoder().decode(chunk).trim();
              const reply = (s) => controller.enqueue(encoder.encode(s + "\n"));
              if (line === "CHAIN") return reply("CHAIN " + PINNED_CHAIN_ID);
              if (line === "CHALLENGE") return reply("CHALLENGE " + "ab".repeat(32));
              if (line.startsWith("AUTH ")) {
                if (f.drop === "before") return end();
                return reply("ADMIT session token");
              }
              if (line.startsWith("SUBMIT ")) {
                f.submits += 1;
                f.relaySubmits += 1;
                const entry = record(client.payload);
                if (f.drop === "after_included") {
                  chain.txs.set(entry.tx, entry);
                  return end();
                }
                if (f.drop === "after_unknown") {
                  chain.txs.set(entry.tx, {
                    confirmations: 0,
                    height: 7,
                    included: false,
                    label: "probabilistic pending",
                    tx: entry.tx,
                  });
                  return end();
                }
                chain.txs.set(entry.tx, entry);
                return reply("OK " + entry.tx);
              }
              reply("REJECT unknown");
            },
          });
          return {
            readable, writable, opened: Promise.resolve({}),
            async close() { end(); },
          };
        };
        queueMicrotask(() => {
          this.readyState = 1;
          this.dispatch("open", {});
          attachThyreosSessionWebSocket(server, { connectTcp, idleTimeoutMs: 5000 });
        });
      }
      addEventListener(type, fn) {
        if (!this.events.has(type)) this.events.set(type, []);
        this.events.get(type).push(fn);
      }
      dispatch(type, event) {
        for (const fn of this.events.get(type) || []) fn(event);
      }
      send(text) {
        this.payload = JSON.parse(text);
        for (const fn of this.serverEvents.get("message") || []) fn({ data: text });
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        for (const fn of this.serverEvents.get("close") || []) fn({});
        this.dispatch("close", {});
      }
    };
  };

  f.tab = async (kind = "create") => {
    const app = await loadBrowserApp({
      rewardsEnabled,
      sessionStorage: createMemoryStorage(),
      chain,
      localStorage,
      isolated: true,
    });
    apps.push(app);
    app.el = (id) => app.document.getElementById(id);
    app.tab.confirm = (message) => {
      f.prompts.push(String(message));
      return f.answer;
    };
    if (kind === "create") {
      await app.el("create-wallet").click();
      await waitFor(() => app.el("wallet-address").textContent);
    } else if (kind === "unlock") {
      app.el("wallet-password").value = "cross-tab-test-password";
      await app.el("unlock-wallet").click();
      await waitFor(() => app.el("wallet-address").textContent);
    }
    if (rewardsEnabled && kind !== "none") {
      await waitFor(() => app.el("rewards-panel").hidden === false);
      await app.el("rewards-sign-in").click();
    }
    app.el("bot-id").value = "shared-stamp";
    app.el("fingerprint").value = "ab".repeat(32);
    app.click = () => app.el("anchor").click();
    app.progress = () => app.el("anchor-progress").textContent;
    app.text = () => [app.el("status").textContent, app.el("error").textContent, app.el("anchor-progress").textContent].join("\n");
    return app;
  };
  f.save = async (app) => {
    app.el("wallet-password").value = "cross-tab-test-password";
    await app.el("save-wallet").click();
    await waitFor(() => /Wallet saved encrypted/.test(app.el("status").textContent));
  };
  return f;
}

for (const rewardsEnabled of [false, true]) {
  const mode = rewardsEnabled ? "rewards on" : "rewards off";
  describe("cross-tab and repeated anchor clicks, " + mode, { timeout: 30000 }, () => {
    it("two tabs clicking together send once and the second tab asks before sending", async () => {
      const f = await fixture(rewardsEnabled);
      const a = await f.tab();
      await f.save(a);
      const b = await f.tab("unlock");
      assert.equal(a.el("wallet-address").textContent, b.el("wallet-address").textContent);
      f.holdReply = deferred();
      const first = a.click();
      await waitFor(() => f.submits === 1);
      const sending = JSON.parse(f.savedAtSubmit[0].record);
      assert.equal(sending.status, "sending");
      assert.match(sending.tx, /^[0-9a-f]{64}$/);
      assert.equal(JSON.parse(f.savedAtSubmit[0].pending)[0].tx, sending.tx);
      const second = b.click();
      await sleep(300);
      assert.equal(f.submits, 1);
      f.holdReply.resolve();
      f.holdReply = null;
      await Promise.all([first, second]);
      assert.equal(countChainSubmissions(f.chain), 1);
      assert.equal(f.prompts.length, 1);
      assert.match(f.prompts[0], /Anchor it again\?/);
      assert.equal(a.progress(), "Anchor included.");
      assert.equal(b.progress(), "Anchor not repeated.");
      assert.equal(f.lockNames.length > 0, true);

      await b.click();
      assert.equal(f.submits, 1);
      assert.equal(f.prompts.length, 2);
      assert.equal(b.progress(), "Anchor not repeated.");

      const reloaded = await f.tab("unlock");
      await reloaded.click();
      assert.equal(f.submits, 1);
      assert.equal(f.prompts.length, 3);
      assert.equal(reloaded.progress(), "Anchor not repeated.");
    });

    for (const delay of [0, 50]) {
      it("double click " + (delay === 0 ? "in the same tick" : "50 ms apart") + " opens at most one prompt and sends once", async () => {
        const f = await fixture(rewardsEnabled);
        const a = await f.tab();
        f.holdInclusion = deferred();
        const first = a.click();
        assert.equal(a.el("anchor").disabled, true);
        if (delay) await sleep(delay);
        const second = a.click();
        await sleep(20);
        f.holdInclusion.resolve();
        f.holdInclusion = null;
        await Promise.all([first, second]);
        assert.equal(f.submits, 1);
        assert.deepEqual(f.prompts, []);
        assert.equal(a.progress(), "Anchor included.");
        assert.equal(a.el("status").textContent, "Stamp anchored. Next: review the receipt, then look the stamp up.");
        assert.equal(a.el("error").textContent, "");
        const tx = a.el("receipt-tx").textContent;
        assert.equal(f.chain.txs.get(tx)?.included, true);

        f.answer = true;
        f.holdInclusion = deferred();
        const repeat1 = a.click();
        if (delay) await sleep(delay);
        const repeat2 = a.click();
        await sleep(20);
        f.holdInclusion.resolve();
        f.holdInclusion = null;
        await Promise.all([repeat1, repeat2]);
        assert.equal(f.prompts.length, 1);
        assert.equal(f.submits, 2);
        assert.equal(a.progress(), "Anchor included.");
        assert.equal(a.el("error").textContent, "");
      });
    }

    it("a landed anchor stays anchored when saving history fails", async () => {
      const f = await fixture(rewardsEnabled);
      const a = await f.tab();
      const original = a.sessionStorage.setItem;
      a.sessionStorage.setItem = (key, value) => {
        if (key === "thyreos-abv-stamp-history") throw new Error("QuotaExceededError");
        return original(key, value);
      };
      await a.click();
      assert.equal(f.submits, 1);
      assert.equal(a.progress(), "Anchor included.");
      assert.match(a.el("status").textContent, /^Stamp anchored/);
      assert.doesNotMatch(a.text(), /Fix the error and retry|Anchor did not finish/);
    });

    it("reload before the submit reply shows the saved transaction without a wallet", async () => {
      const f = await fixture(rewardsEnabled);
      const a = await f.tab();
      f.holdReply = deferred();
      f.holdInclusion = deferred();
      void a.click();
      await waitFor(() => f.submits === 1);
      const saved = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending"));
      assert.equal(saved.length, 1);
      const reloaded = await f.tab("none");
      await waitFor(() => /checking the Thyreos testnet/.test(reloaded.el("pending-anchors").textContent));
      const tx = saved[0].tx;
      assert.equal(reloaded.el("wallet-address").textContent, "");
      assert.ok(reloaded.el("pending-anchors").textContent.includes(tx));
      assert.ok(reloaded.el("pending-anchors").textContent.includes(saved[0].wallet));
      f.holdInclusion.resolve();
      const hold = f.holdReply;
      f.holdInclusion = null;
      await waitFor(() => /confirmed on the Thyreos testnet/.test(reloaded.el("pending-anchors").textContent));
      assert.equal(
        reloaded.el("pending-anchors").textContent,
        "Saved stamp shared-stamp: confirmed on the Thyreos testnet. Transaction " + tx + ". Sender " + saved[0].wallet + ".",
      );
      assert.equal(reloaded.el("receipt-tx").textContent, tx);
      assert.equal(f.submits, 1);
      hold.resolve();
      await waitFor(() => a.progress() === "Anchor included.");
    });

    it("reload after the submit reply and before confirmation says the transaction is waiting", async () => {
      const f = await fixture(rewardsEnabled);
      const a = await f.tab();
      f.holdInclusion = deferred();
      const first = a.click();
      await waitFor(() => {
        const saved = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]");
        return saved.length === 1 && saved[0].status === "sent";
      });
      const saved = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending"))[0];
      const record = f.chain.txs.get(saved.tx);
      record.included = false;
      const gate = f.holdInclusion;
      f.holdInclusion = null;
      const reloaded = await f.tab("none");
      await waitFor(() => reloaded.el("pending-anchors").textContent && !/checking/.test(reloaded.el("pending-anchors").textContent));
      assert.equal(
        reloaded.el("pending-anchors").textContent,
        "Saved stamp shared-stamp: still waiting to be included on the Thyreos testnet. Transaction " + saved.tx + ". Sender " + saved.wallet + ".",
      );
      assert.equal(reloaded.el("receipt-tx").textContent, "");
      assert.equal(f.submits, 1);
      record.included = true;
      gate.resolve();
      await first;
    });

    it("reload with an unknown transaction says it cannot tell whether it was anchored", async () => {
      const f = await fixture(rewardsEnabled);
      const a = await f.tab();
      f.holdReply = deferred();
      const first = a.click();
      await waitFor(() => f.submits === 1);
      const saved = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending"))[0];
      const record = f.chain.txs.get(saved.tx);
      f.chain.txs.delete(saved.tx);
      const reloaded = await f.tab("none");
      await waitFor(() => reloaded.el("pending-anchors").textContent && !/checking/.test(reloaded.el("pending-anchors").textContent));
      assert.equal(
        reloaded.el("pending-anchors").textContent,
        "Saved stamp shared-stamp: we can't tell whether it was anchored. Transaction " + saved.tx + ". Sender " + saved.wallet + ".",
      );
      assert.equal(f.submits, 1);
      f.chain.txs.set(saved.tx, record);
      f.holdReply.resolve();
      f.holdReply = null;
      await first;
    });
  });
}

describe("node connection drops through the relay", { timeout: 30000 }, () => {
  it("a drop before submit says it is safe to try again and a retry sends once", async () => {
    const f = await fixture(false);
    f.useRelay("before");
    const a = await f.tab();
    await a.click();
    assert.equal(f.submits, 0);
    assert.equal(a.el("error").textContent, "The connection to the Thyreos testnet dropped before the transaction was sent. It is safe to try again.");
    f.drop = "none";
    await a.click();
    assert.equal(f.submits, 1);
    assert.deepEqual(f.prompts, []);
    assert.equal(a.progress(), "Anchor included.");
  });

  it("a drop after an included submit shows the landed transaction", async () => {
    const f = await fixture(false);
    f.useRelay("after_included");
    const a = await f.tab();
    await a.click();
    assert.equal(f.submits, 1);
    const tx = [...f.chain.txs.keys()][0];
    assert.equal(a.progress(), "Anchor included.");
    assert.equal(a.el("receipt-tx").textContent, tx);
    assert.equal(a.el("status").textContent, "The connection to the Thyreos testnet dropped, but transaction " + tx + " is on the chain. It was sent once.");
    assert.equal(a.el("error").textContent, "");
    assert.equal(readHistory(a.sessionStorage).length, 1);
  });

  it("a drop after submit with an unknown result asks before any retry", async () => {
    const f = await fixture(false);
    f.useRelay("after_unknown");
    const a = await f.tab();
    await a.click();
    assert.equal(f.submits, 1);
    assert.equal(a.el("error").textContent, "The connection to the Thyreos testnet dropped. We couldn't confirm whether the transaction was sent. Check your earlier transactions before you try again.");
    assert.equal(a.el("receipt-tx").textContent, "");
    f.drop = "none";
    await a.click();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.submits, 1);
    assert.equal(a.progress(), "Anchor not repeated.");
  });

  it("a closed node port shows the unreachable message and sends nothing", async () => {
    const f = await fixture(false);
    f.useRelay("closed_port");
    const a = await f.tab();
    await a.click();
    assert.equal(f.submits, 0);
    assert.equal(a.el("error").textContent, "The Thyreos testnet can't be reached right now. Try again in a minute.");
  });
});


describe("reward state for a repeated anchor", { timeout: 30000 }, () => {
  for (const scenario of ["pending reward", "recent actions fail", "second wallet"]) {
    it(scenario + " never claims that the earlier anchor had no reward", async () => {
      const f = await fixture(true);
      let repeat = false;
      const original = f.chain.fetchImpl;
      f.chain.fetchImpl = async (url, init = {}) => {
        const href = String(url);
        const method = String(init.method || "GET").toUpperCase();
        if (repeat && href === "/api/rewards/builder" && method === "GET") {
          if (scenario === "recent actions fail") return response({ error: "unavailable" }, 503);
          const base = await (await original(url, init)).json();
          base.recentActions = scenario === "pending reward" ? [{ actionId: "act_000001", status: "pending" }] : [];
          return response(base);
        }
        if (repeat && href === "/api/rewards/actions/act_000001" && method === "GET" && scenario === "pending reward") {
          return response({
            actionId: "act_000001",
            status: "pending",
            tx: [...f.chain.txs.keys()][0],
            rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "pending" }],
          });
        }
        return original(url, init);
      };
      const a = await f.tab();
      await a.click();
      assert.equal(f.submits, 1);
      assert.equal(a.progress(), "Anchor included.");
      const tx = a.el("receipt-tx").textContent;
      repeat = true;
      let current = a;
      if (scenario === "second wallet") current = await f.tab("create");
      await current.click();

      assert.equal(f.submits, 1);
      assert.equal(f.prompts.some((p) => /without a reward/.test(p)), false);
      assert.doesNotMatch(current.el("status").textContent + current.el("rewards-state").textContent, /without a reward/);
      assert.equal(current.progress(), "Anchor not repeated.");
      if (scenario === "pending reward") {
        assert.deepEqual(f.prompts, []);
        assert.equal(current.el("status").textContent, "This stamp was already anchored as transaction " + tx + ". It was not anchored again.");
        assert.equal(current.el("rewards-state").textContent.includes("A1: pending (2000 test tokens)"), true);
      } else {
        assert.deepEqual(f.prompts, [
          "This stamp was already anchored as transaction " + tx + ". We couldn't confirm whether it earned a reward. Anchor it again? This sends a new transaction. Cancel sends nothing.",
        ]);
      }
    });
  }
});

describe("repeat anchor questions match the earlier transaction", { timeout: 30000 }, () => {
  const unknownQuestion =
    "This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet. Check your earlier transactions before you continue. Anchor it again? This sends a new transaction. Cancel sends nothing.";

  it("second tab asks the pending question while the first tab's transaction is pending", async () => {
    const f = await fixture(false);
    const a = await f.tab();
    await f.save(a);
    const b = await f.tab("unlock");
    assert.equal(a.el("wallet-address").textContent, b.el("wallet-address").textContent);
    assert.equal(a.localStorage, b.localStorage);

    const set = f.chain.txs.set.bind(f.chain.txs);
    f.chain.txs.set = (tx, record) => {
      if (f.submits === 1) record.included = false;
      return set(tx, record);
    };
    const first = a.click();
    try {
      await waitFor(() => {
        const marker = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker") || "null");
        const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]");
        return marker?.tx && pending[0]?.status === "sent" && a.progress() === "Waiting for the transaction to land in a block...";
      });
      const tx = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker")).tx;
      assert.deepEqual(f.prompts, []);
      assert.equal(readHistory(b.sessionStorage).length, 0);
      const expected = "Transaction " + tx + " for this stamp is still pending. Anchor it again? This sends a new transaction. Cancel sends nothing.";

      f.answer = false;
      await b.click();
      assert.deepEqual(f.prompts, [expected]);
      assert.equal(f.submits - 1, 0);

      f.prompts.length = 0;
      f.answer = true;
      await b.click();
      assert.deepEqual(f.prompts, [expected]);
      assert.equal(f.submits - 1, 1);
    } finally {
      for (const record of f.chain.txs.values()) record.included = true;
      f.chain.txs.set = set;
      await first;
    }
  });

  it("retry after a drop with an unknown result asks whether to send again", async () => {
    const f = await fixture(false);
    f.useRelay("after_unknown");
    const a = await f.tab();
    await a.click();
    assert.equal(f.submits, 1);
    assert.deepEqual(f.prompts, []);
    assert.match(a.el("error").textContent, /couldn't confirm whether the transaction was sent/);
    f.drop = "none";

    ageSavedAnchors(f);
    const tx = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker")).tx;
    const warned = "We couldn't confirm whether transaction " + tx + " for this stamp landed on the Thyreos testnet. It can still land. If you anchor it again, both transactions could land. Anchor it again? This sends a new transaction. Cancel sends nothing.";
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [warned]);
    assert.equal(f.submits - 1, 0);

    f.prompts.length = 0;
    f.answer = true;
    await a.click();
    assert.deepEqual(f.prompts, [warned]);
    assert.equal(f.submits - 1, 1);
  });

  it("retry after a dropped reply and blocked transaction read reports the included earlier transaction", async () => {
    const f = await fixture(false);
    f.useRelay("after_included");
    const a = await f.tab();
    await f.save(a);
    f.blockTxReads = true;
    await a.click();
    assert.equal(f.submits, 1);
    assert.ok(f.blockedTxReads > 0);
    assert.deepEqual(f.prompts, []);
    assert.equal(a.el("error").textContent, "The connection to the Thyreos testnet dropped. We couldn't confirm whether the transaction was sent. Check your earlier transactions before you try again.");
    const tx = [...f.chain.txs.keys()][0];
    assert.equal(f.chain.txs.get(tx).included, true);
    const expected = "This stamp was already anchored as transaction " + tx + ". Anchor it again? This sends a new transaction. Cancel sends nothing.";

    f.drop = "none";
    f.blockTxReads = false;
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [expected]);
    assert.equal(f.submits - 1, 0);
    assert.doesNotMatch(a.text(), /storage is full|couldn't be saved/);

    f.prompts.length = 0;
    f.answer = true;
    await a.click();
    assert.deepEqual(f.prompts, [expected]);
    assert.equal(f.submits - 1, 1);
  });

  it("a save that really failed in this tab still asks the storage-full question", async () => {
    const f = await fixture(false);
    const a = await f.tab();
    const original = a.sessionStorage.setItem;
    a.sessionStorage.setItem = (key, value) => {
      if (key === "thyreos-abv-stamp-history") throw new Error("QuotaExceededError");
      return original(key, value);
    };
    await a.click();
    assert.equal(f.submits, 1);
    const tx = [...f.chain.txs.keys()][0];
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [
      "This stamp was already anchored as transaction " + tx + ", but it couldn't be saved in this browser. Anchor it again? This sends a new transaction. Cancel sends nothing.",
    ]);
    assert.equal(f.submits - 1, 0);
    f.answer = true;
    await a.click();
    assert.equal(f.submits - 1, 1);
  });
});

describe("anchoring without Web Locks", { timeout: 30000 }, () => {
  it("without navigator.locks the page asks first and Cancel sends nothing", async () => {
    const f = await fixture(false);
    const removed = [];
    try {
      for (let owner = globalThis.navigator; owner; owner = Object.getPrototypeOf(owner)) {
        const descriptor = Object.getOwnPropertyDescriptor(owner, "locks");
        if (descriptor) {
          assert.equal(delete owner.locks, true);
          removed.push({ owner, descriptor });
        }
      }
      assert.equal(globalThis.navigator.locks, undefined);
      const a = await f.tab();
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [
        "This browser can't coordinate with other tabs, so it can't be sure another tab isn't sending this stamp. Check your other tabs. Anchor it anyway? This sends a new transaction. Cancel sends nothing.",
      ]);
      assert.equal(f.submits, 0);
      assert.equal(countChainSubmissions(f.chain), 0);
    } finally {
      for (const { owner, descriptor } of removed.reverse()) {
        Object.defineProperty(owner, "locks", descriptor);
      }
    }
  });
});

describe("rewards-on wording follows the earlier transaction on chain", { timeout: 30000 }, () => {
  const unknownQuestion = (tx) =>
    "We couldn't confirm whether transaction " + tx + " for this stamp landed on the Thyreos testnet. It can still land. If you anchor it again, both transactions could land. Anchor it again? This sends a new transaction. Cancel sends nothing.";
  const unknownCancel = (tx) =>
    "This stamp may already have been sent as transaction " + tx + ", and we couldn't confirm its state. This stamp was not anchored again.";
  const pendingQuestion = (tx) =>
    "Transaction " + tx + " for this stamp is still pending. We couldn't confirm whether it earned a reward. Anchor it again? This sends a new transaction. Cancel sends nothing.";
  const pendingStatus = (tx) =>
    "Transaction " + tx + " for this stamp is still pending. This stamp was not anchored again.";
  const confirmedQuestion = (tx) =>
    "This stamp was already anchored as transaction " + tx + ". We couldn't confirm whether it earned a reward. Anchor it again? This sends a new transaction. Cancel sends nothing.";

  async function dropped(drop = "after_unknown") {
    const f = await fixture(true);
    f.useRelay(drop);
    const a = await f.tab();
    f.blockTxReads = drop !== "after_unknown";
    await a.click();
    assert.equal(f.submits, 1);
    f.blockTxReads = false;
    f.drop = "none";
    const tx = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker"))?.tx || [...f.chain.txs.keys()][0];
    assert.match(tx, /^[0-9a-f]{64}$/);
    return { f, a, tx };
  }

  function unknownRewards(f) {
    f.intercept = (href, init) => {
      if (href === "/api/rewards/builder" && String(init.method || "GET").toUpperCase() === "GET") {
        return response({ error: "unavailable" }, 503);
      }
      return null;
    };
  }

  for (const variant of ["not stored", "stored but unreadable"]) {
    it("rewards on, retry after a dropped connection with an unknown result checks the earlier transaction (" + variant + ")", async () => {
      const { f, a, tx } = await dropped(variant === "not stored" ? "after_unknown" : "after_included");
      f.blockTxReads = variant !== "not stored";
      unknownRewards(f);
      ageSavedAnchors(f);
      f.answer = false;
      await a.click();
      if (variant === "stored but unreadable") {
        assert.deepEqual(f.prompts, []);
        assert.match(a.el("status").textContent, /couldn't read a valid answer/);
      } else {
        assert.deepEqual(f.prompts, [unknownQuestion(tx)]);
      }
      assert.equal(f.submits, 1);
    });
  }

  it("rewards on, Cancel after a dropped connection with an unknown result shows the unknown state and sends nothing", async () => {
    const { f, a, tx } = await dropped();
    unknownRewards(f);
    ageSavedAnchors(f);
    f.answer = false;
    await a.click();
    assert.equal(a.el("status").textContent, unknownCancel(tx));
    assert.equal(a.el("rewards-state").textContent, unknownCancel(tx));
    assert.equal(a.progress(), "Anchor not repeated.");
    assert.equal(f.submits, 1);
    assert.equal(countChainSubmissions(f.chain), 0);

    f.prompts.length = 0;
    f.answer = true;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(tx)]);
    assert.equal(f.submits, 2);
  });

  async function withPending(run) {
    const f = await fixture(true);
    const set = f.chain.txs.set.bind(f.chain.txs);
    f.chain.txs.set = (tx, record) => {
      record.included = false;
      return set(tx, record);
    };
    const a = await f.tab();
    await f.save(a);
    const first = a.click();
    try {
      await waitFor(() => {
        const marker = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker") || "null");
        return marker?.tx && a.progress() === "Waiting for the transaction to land in a block...";
      });
      const tx = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker")).tx;
      const b = await f.tab("unlock");
      await run({ f, a, b, tx, first });
    } finally {
      for (const record of f.chain.txs.values()) record.included = true;
      f.chain.txs.set = set;
      await first;
    }
  }

  it("rewards on, retry while the earlier transaction is pending asks the pending question", async () => {
    await withPending(async ({ f, b, tx }) => {
      unknownRewards(f);
      f.answer = false;
      await b.click();
      assert.deepEqual(f.prompts, [pendingQuestion(tx)]);
      assert.equal(b.el("status").textContent, pendingStatus(tx));
      assert.equal(b.el("rewards-state").textContent, pendingStatus(tx));
      assert.equal(f.submits, 1);
    });
  });

  it("rewards on, a confirmed transaction with an unknown reward keeps the unknown-reward question", async () => {
    await withPending(async ({ f, b, tx }) => {
      unknownRewards(f);
      f.answer = false;
      await b.click();
      assert.deepEqual(f.prompts, [pendingQuestion(tx)]);

      f.chain.txs.get(tx).included = true;
      f.prompts.length = 0;
      await b.click();
      assert.deepEqual(f.prompts, [confirmedQuestion(tx)]);
      const cancelled = "This stamp was already anchored as transaction " + tx + ". It was not anchored again.";
      assert.equal(b.el("status").textContent, cancelled);
      assert.equal(b.el("rewards-state").textContent, cancelled);
      assert.equal(f.submits, 1);
    });
  });

  it("rewards on, a second tab reports that the rewarded earlier transaction is still pending", async () => {
    await withPending(async ({ f, b, tx }) => {
      f.intercept = (href, init) => {
        const method = String(init.method || "GET").toUpperCase();
        if (href === "/api/rewards/builder" && method === "GET") {
          return response({
            builderId: "bld_000001",
            allowance: { routineRemaining24h: "13000", seasonRemaining: "298000" },
            capReached: false,
            recentActions: [{ actionId: "act_000001", status: "pending" }],
          });
        }
        if (href === "/api/rewards/actions/act_000001" && method === "GET") {
          return response({
            actionId: "act_000001",
            status: "pending",
            tx,
            rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "pending" }],
          });
        }
        return null;
      };
      await b.click();
      assert.deepEqual(f.prompts, []);
      assert.equal(b.el("status").textContent, pendingStatus(tx));
      assert.equal(b.el("rewards-state").textContent, pendingStatus(tx) + " A1: pending (2000 test tokens)");
      assert.equal(f.submits, 1);
    });
  });

  it("rewards on, a failed reward lookup reports a pending transaction as pending", async () => {
    await withPending(async ({ f, b, tx }) => {
      f.intercept = (href, init) => {
        const method = String(init.method || "GET").toUpperCase();
        if (method === "GET" && (href === "/api/rewards/builder" || href.startsWith("/api/rewards/actions/"))) {
          return response({ error: "unavailable" }, 503);
        }
        if (method === "POST" && href === "/api/rewards/actions") {
          return response({ error: "first_action_in_progress", code: "first_action_in_progress" }, 409);
        }
        return null;
      };
      const seen = [];
      b.tab.confirm = (message) => {
        f.prompts.push(String(message));
        seen.push(b.el("rewards-state").textContent);
        return false;
      };
      await b.click();
      const expected = "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.";
      assert.deepEqual(seen, [expected]);
      assert.deepEqual(f.prompts, [pendingQuestion(tx)]);
      assert.equal(f.submits, 1);
    });
  });

  it("rewards on, a new transaction with an unknown reward changes from pending to anchored after inclusion", async () => {
    const f = await fixture(true);
    f.intercept = (href, init) => {
      const method = String(init.method || "GET").toUpperCase();
      if (method === "GET" && (href === "/api/rewards/builder" || href.startsWith("/api/rewards/actions/"))) {
        return response({ error: "unavailable" }, 503);
      }
      if (method === "POST" && href === "/api/rewards/actions") {
        return response({ error: "first_action_in_progress", code: "first_action_in_progress" }, 409);
      }
      return null;
    };
    const set = f.chain.txs.set.bind(f.chain.txs);
    f.chain.txs.set = (tx, record) => {
      record.included = false;
      return set(tx, record);
    };
    const a = await f.tab();
    const first = a.click();
    try {
      await waitFor(() => a.progress() === "Waiting for the transaction to land in a block...");
      assert.equal(a.el("rewards-state").textContent,
        "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.");
    } finally {
      for (const record of f.chain.txs.values()) record.included = true;
      f.chain.txs.set = set;
      await first;
    }
    assert.equal(a.progress(), "Anchor included.");
    assert.equal(a.el("rewards-state").textContent,
      "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.");
    assert.equal(f.submits, 1);
  });

  it("failing to save that the stamp is being sent stops and sends nothing", async () => {
    const f = await fixture(false);
    const original = f.localStorage.setItem.bind(f.localStorage);
    f.localStorage.setItem = (key, value) => {
      if (String(key).startsWith("thyreos-abv-anchor-send:")) throw new Error("QuotaExceededError");
      return original(key, value);
    };
    const a = await f.tab();
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, []);
    assert.equal(a.el("status").textContent, "This browser couldn't save a record of this stamp. This attempt sent nothing.");
    assert.equal(f.submits, 0);
  });

  for (const enabled of [false, true]) {
    it("the rewards-only wallet saving note is " + (enabled ? "shown when rewards are on" : "hidden when rewards are off"), async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      await waitFor(() => a.el("persist-box").hidden === false);
      const { readFileSync } = await import("node:fs");
      const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
      assert.equal((html.match(/Optional for rewards sessions/g) || []).length, 1);
      assert.match(html, /<span id="persist-rewards-note" hidden>Optional for rewards sessions:/);
      assert.equal(a.el("persist-rewards-note").hidden, !enabled);
      assert.equal(a.el("persist-note").hidden, enabled);
    });
  }
});

describe("Cancel when browser storage is full", { timeout: 30000 }, () => {
  for (const enabled of [false, true]) {
    it("an anchor marker that cannot be saved replaces the checking status and sends nothing (" + (enabled ? "rewards on" : "rewards off") + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      const original = f.localStorage.setItem.bind(f.localStorage);
      f.localStorage.setItem = (key, value) => {
        if (key === "thyreos-abv-anchor-marker") throw new Error("QuotaExceededError");
        return original(key, value);
      };
      a.tab.confirm = (message) => {
        f.prompts.push(String(message));
        return true;
      };
      await a.click();
      assert.deepEqual(f.prompts, []);
      assert.equal(a.el("status").textContent, "This browser couldn't save a record of this stamp. This attempt sent nothing.");
      assert.equal(a.progress(), "This browser couldn't save a record of this stamp. This attempt sent nothing.");
      assert.equal(f.submits, 0);
      assert.equal(countChainSubmissions(f.chain), 0);
    });
  }

  it("rewards on, Cancel on the storage warning for an uncertain stamp clears the checking status", async () => {
    const f = await fixture(true);
    const a = await f.tab();
    f.localStorage.setItem("thyreos-abv-unconfirmed-anchors", "not valid json");
    f.answer = false;
    await a.click();
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0], /^This browser couldn't read the saved data for this stamp\./);
    assert.equal(a.el("status").textContent, "");
    assert.equal(a.progress(), "Anchor not repeated.");
    assert.equal(f.submits, 0);
  });
});

describe("a saved marker without a transaction hash", { timeout: 30000 }, () => {
  const unknownQuestion =
    "This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet. Check your earlier transactions before you continue. Anchor it again? This sends a new transaction. Cancel sends nothing.";
  const storageQuestion =
    "Browser storage is full, so this browser cannot tell whether this stamp was already anchored. Check your earlier transactions before you continue. Anchor it anyway? This sends a new transaction. Cancel sends nothing.";

  for (const enabled of [false, true]) {
    const mode = enabled ? "rewards on" : "rewards off";
    it("a marker with no transaction hash and no failed save asks the unknown-state question (" + mode + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({
        botId: "shared-stamp", fingerprint: "ab".repeat(32), tx: null,
      }));
      f.answer = false;
      await a.click();
      assert.equal(f.prompts[0], unknownQuestion);
      assert.equal(f.prompts.some((p) => /storage is full/i.test(p)), false);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(a.el("status").textContent, "");
      assert.equal(f.submits, 0);

      f.prompts.length = 0;
      f.answer = true;
      await a.click();
      assert.equal(f.prompts[0], unknownQuestion);
      assert.equal(f.prompts.some((p) => /storage is full/i.test(p)), false);
      assert.equal(f.submits, 1);
    });

    it("a marker with no transaction hash and a recorded failed save still says storage is full (" + mode + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({
        botId: "shared-stamp", fingerprint: "ab".repeat(32), tx: null, unsaved: true,
      }));
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [storageQuestion]);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(f.submits, 0);
    });
  }
});

describe("mobile layout, recovered pending rewards and unreadable saved data", { timeout: 30000 }, () => {
  const unreadableQuestion =
    "This browser couldn't read the saved data for this stamp. This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet. Check your earlier transactions before you continue. Anchor it again? This sends a new transaction. Cancel sends nothing.";

  it("status and reward messages wrap long transaction numbers", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    assert.match(html, /id="status"/);
    assert.match(html, /id="rewards-state"/);
    assert.ok(css.split("\n").includes("#status, #rewards-state { overflow-wrap: anywhere; }"));
  });

  for (const variant of ["reward submission fails", "reward lookups fail"]) {
    it("rewards on, second tab waiting for a recovered pending transaction shows the pending reward message (" + variant + ")", async () => {
      const f = await fixture(true);
      f.intercept = (href, init) => {
        const method = String(init.method || "GET").toUpperCase();
        if (method === "POST" && href === "/api/rewards/actions/act_000001/submission") {
          return response({ error: "unavailable" }, 503);
        }
        if (f.failLookups && (
          (method === "GET" && (href === "/api/rewards/builder" || href.startsWith("/api/rewards/actions/"))) ||
          (method === "POST" && href === "/api/rewards/actions")
        )) {
          return response({ error: "unavailable" }, 503);
        }
        return null;
      };
      const set = f.chain.txs.set.bind(f.chain.txs);
      f.chain.txs.set = (tx, record) => {
        record.included = false;
        return set(tx, record);
      };
      const a = await f.tab();
      await f.save(a);
      const first = a.click();
      let second = null;
      try {
        await waitFor(() => a.progress() === "Waiting for the transaction to land in a block...");
        assert.equal(a.el("rewards-state").textContent,
          "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.");
        const b = await f.tab("unlock");
        f.failLookups = variant === "reward lookups fail";
        second = b.click();
        await waitFor(() => b.progress() === "Waiting for the transaction to land in a block...");
        await waitFor(() => b.el("rewards-state").textContent !== "");
        // Let the chain check before the inclusion wait finish.
        await sleep(100);
        assert.equal(b.el("rewards-state").textContent,
          "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.",
          b.text());
        assert.deepEqual(f.prompts, []);
        assert.equal(f.submits, 1);
        for (const record of f.chain.txs.values()) record.included = true;
        await second;
        assert.equal(b.progress(), "Anchor included.");
        assert.equal(b.el("rewards-state").textContent,
          "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.");
      } finally {
        for (const record of f.chain.txs.values()) record.included = true;
        f.chain.txs.set = set;
        await Promise.allSettled([first, second].filter(Boolean));
      }
    });
  }

  for (const [name, key, value] of [
    ["saved anchor list", "thyreos-abv-unconfirmed-anchors", "not valid json"],
    ["saved anchor list entries", "thyreos-abv-unconfirmed-anchors", JSON.stringify([{ broken: true }])],
    ["saved marker", "thyreos-abv-anchor-marker", "not valid json"],
  ]) {
    it("rewards on, unreadable " + name + " asks the unreadable-data question", async () => {
      const f = await fixture(true);
      const a = await f.tab();
      f.localStorage.setItem(key, value);
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(f.submits, 0);

      f.prompts.length = 0;
      f.answer = true;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(f.submits, 1);
    });
  }

  for (const damaged of ["not valid json", "42"]) {
    it("rewards off, damaged marker with no other record asks before a fresh stamp sends (" + damaged + ")", async () => {
      const f = await fixture(false);
      const a = await f.tab();
      f.localStorage.setItem("thyreos-abv-anchor-marker", damaged);
      assert.equal(f.localStorage.getItem("thyreos-abv-anchor-pending"), null);
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(f.submits, 0);

      f.prompts.length = 0;
      f.answer = true;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(f.submits, 1);
    });
  }

});

describe("two tabs writing the shared anchor marker", { timeout: 30000 }, () => {
  it("a late reply does not put its transaction on another tab's marker", async () => {
    const f = await fixture(false);
    const a = await f.tab();
    await f.save(a);
    // Different wallets can still submit at the same time and share the marker storage.
    const b = await f.tab("create");
    assert.notEqual(a.el("wallet-address").textContent, b.el("wallet-address").textContent);
    b.el("bot-id").value = "other-stamp";
    const marker = () => JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker") || "null");
    const firstHold = deferred();
    const secondHold = deferred();
    let first = null;
    let second = null;
    try {
      f.holdReply = firstHold;
      first = a.click();
      await waitFor(() => f.submits === 1);
      const firstTx = [...f.chain.txs.keys()][0];
      f.holdReply = secondHold;
      second = b.click();
      await waitFor(() => f.submits === 2);
      const both = marker();
      const secondTx = [...f.chain.txs.keys()].find((tx) => tx !== firstTx);
      firstHold.resolve();
      await first;
      assert.equal(a.progress(), "Anchor included.", a.text());
      const remaining = marker();
      assert.equal(remaining?.botId, "other-stamp");
      assert.equal(remaining?.fingerprint, "ab".repeat(32));
      assert.equal(remaining?.tx, null);
      assert.equal(both?.otherMarkers?.[0]?.botId, "shared-stamp");
      secondHold.resolve();
      await second;
      assert.equal(b.progress(), "Anchor included.", b.text());
      assert.equal(f.submits, 2);
      const shared = (stamp) => JSON.parse(f.localStorage.getItem(
        "thyreos-abv-anchor-send:" + (stamp === "shared-stamp" ? a : b).el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") +
        ":" + stamp + ":" + "ab".repeat(32),
      ) || "null");
      assert.equal(shared("shared-stamp")?.tx, firstTx);
      assert.equal(shared("other-stamp")?.tx, secondTx);
      f.answer = false;
      await a.click();
      await b.click();
      assert.equal(f.submits, 2);
      assert.equal(f.prompts.length, 2);
    } finally {
      firstHold.resolve();
      secondHold.resolve();
      f.holdReply = null;
      await Promise.allSettled([first, second].filter(Boolean));
    }
  });
});

describe("two tabs cleaning up reward reservations", { timeout: 30000 }, () => {
  it("cleanup keeps a reservation that another tab anchored while the check waited", async () => {
    const f = await fixture(true);
    const key = "thyreos-abv-rewards-reservations";
    const saved = () => Object.values(JSON.parse(f.localStorage.getItem(key) || "{}"));
    let mode = "";
    let held = false;
    const hold = deferred();
    let first = null;
    try {
      f.intercept = async (href, init) => {
        const method = String(init.method || "GET").toUpperCase();
        if (mode === "reserve fails" && method === "POST" && href === "/api/rewards/actions") {
          return response({ error: "unavailable" }, 503);
        }
        if (method === "POST" && href.endsWith("/submission")) {
          return response({ error: "unavailable" }, 503);
        }
        if (mode === "hold cleanup" && method === "GET" && href === "/api/rewards/actions/act_000001" && !held) {
          held = true;
          await hold.promise;
          return response({ actionId: "act_000001", status: "expired", rewards: [] });
        }
        return null;
      };
      const a = await f.tab();
      await f.save(a);
      const b = await f.tab("unlock");
      mode = "reserve fails";
      await b.click();
      assert.equal(saved().length, 1, b.text());
      mode = "hold cleanup";
      a.el("bot-id").value = "other-stamp";
      f.answer = false;
      first = a.click();
      await waitFor(() => held);
      await b.click();
      assert.equal(f.submits, 1, b.text());
      const before = saved().find((r) => r.anchorTx);
      assert.ok(before, JSON.stringify(saved()) + b.text());

      // Stop the first tab before it sends anything unrelated.
      mode = "reserve fails";
      hold.resolve();
      await first;
      assert.deepEqual(saved().find((r) => r.key === before.key), before);
    } finally {
      hold.resolve();
      if (first) await Promise.allSettled([first]);
    }
  });
});

describe("wallet-level ordering of sends across tabs", { timeout: 30000 }, () => {
  async function strictFixture(rewardsEnabled = false) {
    const f = await fixture(rewardsEnabled);
    const Original = f.chain.MockWebSocket;
    f.attempts = [];
    f.accepted = [];
    f.rejectNext = false;
    f.replyHold = null;
    f.intercept = (href) => {
      if (href.includes("/api/thyreos/nonce/")) {
        const n = f.accepted.length;
        return response({ confirmed: n, pending: n });
      }
      return null;
    };
    f.chain.MockWebSocket = class extends Original {
      send(text) {
        const payload = JSON.parse(text);
        f.attempts.push(Number(payload.nonce));
        if (f.rejectNext || Number(payload.nonce) !== f.accepted.length) {
          f.rejectNext = false;
          f.submits += 1;
          queueMicrotask(() => this.dispatch("message", {
            data: JSON.stringify({ ok: false, code: "ERR Nonce", error: "ERR Nonce" }),
          }));
          return;
        }
        f.accepted.push({ nonce: Number(payload.nonce), commitment: payload.commitment });
        const hold = f.replyHold;
        if (hold) {
          const dispatch = this.dispatch.bind(this);
          this.dispatch = (type, event) => {
            if (type === "message") hold.promise.then(() => dispatch(type, event));
            else dispatch(type, event);
          };
        }
        super.send(text);
      }
    };
    return f;
  }

  for (const rewardsEnabled of [false, true]) {
    it("simultaneous different stamps from the same wallet send with consecutive nonces (rewards " + (rewardsEnabled ? "on" : "off") + ")", async () => {
      const f = await strictFixture(rewardsEnabled);
      const a = await f.tab();
      await f.save(a);
      const b = await f.tab("unlock");
      b.el("bot-id").value = "different-stamp";
      b.el("fingerprint").value = "cd".repeat(32);
      const hold = deferred();
      f.replyHold = hold;
      let pending = [];
      try {
        pending = [a.click(), b.click()];
        const wallet = a.el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
        await waitFor(() => f.attempts.length >= 1);
        await waitFor(() => f.attempts.length >= 2 ||
          f.lockNames.filter((name) => name === "thyreos-abv-wallet-send:" + wallet).length === 2);
        assert.deepEqual(f.attempts, [0], "the second tab must wait for the first submission");
        f.replyHold = null;
        hold.resolve();
        await Promise.all(pending);
        assert.deepEqual(f.attempts, [0, 1], a.text() + "\n" + b.text());
        assert.equal(f.accepted.length, 2);
        assert.notEqual(f.accepted[0].commitment, f.accepted[1].commitment);
        assert.equal(a.progress(), "Anchor included.", a.text());
        assert.equal(b.progress(), "Anchor included.", b.text());
        assert.deepEqual(f.prompts, []);
        assert.equal(f.lockNames.filter((name) => name.includes("-anchor-send:")).length, 2);
        await b.click();
        assert.equal(f.attempts.length, 2);
        assert.equal(f.prompts.length, 1);
      } finally {
        f.replyHold = null;
        hold.resolve();
        await Promise.allSettled(pending);
      }
    });
  }

  it("ERR Nonce says the rejected stamp was not anchored and can safely be tried again", async () => {
    const f = await strictFixture(false);
    const a = await f.tab();
    await f.save(a);
    const b = await f.tab("unlock");
    await a.click();
    assert.equal(a.progress(), "Anchor included.", a.text());

    b.el("bot-id").value = "different-stamp";
    f.rejectNext = true;
    await b.click();
    const text = "Another transaction from this wallet used the same transaction number. This stamp was not anchored, and it is safe to try again.";
    assert.equal(b.el("error").textContent, text, b.text());
    assert.equal(b.el("status").textContent, text, b.text());
    assert.equal(b.progress(), text, b.text());
    assert.equal(f.accepted.length, 1);
    assert.equal(f.localStorage.getItem("thyreos-abv-anchor-marker"), null);

    await b.click();
    assert.equal(b.progress(), "Anchor included.", b.text());
    assert.equal(b.el("error").textContent, "");
    assert.equal(f.accepted.length, 2);
    assert.deepEqual(f.prompts, []);
  });
});

const SAVE_FAILED = "This browser couldn't save a record of this stamp. This attempt sent nothing.";

function failAnchorSave(f, kind) {
  const original = f.localStorage.setItem.bind(f.localStorage);
  const state = { failed: 0, markerWrites: 0, restore() { f.localStorage.setItem = original; } };
  f.localStorage.setItem = (key, value) => {
    const k = String(key);
    let fail = false;
    if (k === "thyreos-abv-anchor-marker") state.markerWrites += 1;
    if (kind === "guard") fail = k.startsWith("thyreos-abv-anchor-send:");
    if (kind === "pending") fail = k === "thyreos-abv-anchor-pending";
    if (kind === "marker") fail = k === "thyreos-abv-anchor-marker";
    if (kind === "guard before submit") fail = k.startsWith("thyreos-abv-anchor-send:") && Boolean(JSON.parse(value).tx);
    if (kind === "pending before submit") fail = k === "thyreos-abv-anchor-pending" && JSON.parse(value).some((e) => e.tx && e.status === "sending");
    if (kind === "marker before submit") fail = k === "thyreos-abv-anchor-marker" && state.markerWrites > 1;
    if (fail) {
      state.failed += 1;
      throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
    }
    return original(key, value);
  };
  return state;
}

const saveKinds = ["guard", "pending", "marker", "guard before submit", "pending before submit", "marker before submit"];

describe("failed anchor saves stop before sending", { timeout: 30000 }, () => {
  for (const enabled of [false, true]) {
    it("a failed first save sends nothing even when continuing is accepted (rewards " + (enabled ? "on" : "off") + ")", async () => {
      for (const kind of saveKinds) {
        // Each subcase uses its own fixture and restores storage afterward.
        const f = await fixture(enabled);
        const a = await f.tab();
        f.answer = true;
        const failure = failAnchorSave(f, kind);
        await a.click();
        assert.ok(failure.failed > 0, kind);
        assert.equal(f.submits, 0, kind + ": " + a.text());
        assert.equal(countChainSubmissions(f.chain), 0, kind);
        assert.equal(a.el("status").textContent, SAVE_FAILED, kind + ": " + a.text());
        assert.equal(a.el("error").textContent, SAVE_FAILED, kind);
        assert.deepEqual(f.prompts, [], kind);
        failure.restore();
        await a.click();
        assert.equal(f.submits, 1, kind + " retry: " + a.text());
        const app = apps.pop();
        app.document.hidden = true;
        if (restoreEnv) restoreEnv();
        restoreEnv = null;
      }
    });

    it("an already-approved extra anchor sends nothing if saving fails (rewards " + (enabled ? "on" : "off") + ")", async () => {
      for (const kind of saveKinds) {
        const f = await fixture(enabled);
        const a = await f.tab();
        await a.click();
        assert.equal(f.submits, 1, a.text());
        const wallet = a.el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
        const key = "thyreos-abv-anchor-send:" + wallet + ":shared-stamp:" + "ab".repeat(32);
        const previous = f.localStorage.getItem(key);
        assert.ok(previous, kind);
        let failure = null;
        const questions = [];
        const approve = (message) => {
          questions.push(String(message));
          if (!failure) failure = failAnchorSave(f, kind);
          return true;
        };
        a.tab.confirm = approve;
        await a.click();
        assert.equal(questions.length, 1, kind + ": " + JSON.stringify(questions) + "\n" + a.text());
        assert.ok(failure && failure.failed > 0, kind);
        assert.equal(f.submits, 1, kind + ": " + a.text());
        assert.equal(countChainSubmissions(f.chain), 1, kind);
        assert.equal(a.el("status").textContent, SAVE_FAILED, kind + ": " + a.text());
        const retained = f.localStorage.getItem(key);
        assert.ok(retained, kind + ": the next attempt must still ask");
        if (kind !== "guard before submit") assert.equal(retained, previous, kind);
        failure.restore();
        const app = apps.pop();
        app.document.hidden = true;
        if (restoreEnv) restoreEnv();
        restoreEnv = null;
      }
    });
  }
});

describe("anchor questions use the app dialog", { timeout: 30000 }, () => {
  async function openQuestion(a, f) {
    let finished = false;
    const running = a.click().then(() => { finished = true; }, (err) => { finished = true; throw err; });
    running.catch(() => {});
    await waitFor(() => finished || a.el("anchor-question")?.open === true);
    assert.equal(a.el("anchor-question")?.open, true, "app dialog should open: " + a.text() + " native: " + JSON.stringify(f.prompts));
    return { running };
  }
  function dispatch(target, type, event = {}) {
    for (const handler of [...(target?.listeners?.[type] || [])]) {
      handler({ type, preventDefault() {}, ...event });
    }
  }
  function manual(a, f) {
    const native = [];
    a.document.manualAnchorDialog = true;
    a.tab.confirm = (message) => {
      native.push(String(message));
      f.prompts.push(String(message));
      return false;
    };
    return native;
  }

  for (const enabled of [false, true]) {
    it("repeat anchor asks in the app dialog, Escape cancels, and Yes sends (rewards " + (enabled ? "on" : "off") + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      await a.click();
      await f.save(a);
      const b = await f.tab("unlock");
      const native = manual(a, f);
      const nativeB = manual(b, f);

      const first = await openQuestion(a, f);
      assert.match(a.el("anchor-question-text").textContent, /Anchor it again\?/);
      assert.equal(f.submits, 1);
      dispatch(a.el("anchor-question"), "cancel");
      await first.running;
      assert.equal(a.el("anchor-question").open, false);
      assert.equal(f.submits, 1);
      assert.equal(a.progress(), "Anchor not repeated.", a.text());

      const second = await openQuestion(a, f);
      dispatch(a.document, "keydown", { key: "Escape" });
      await second.running;
      assert.equal(a.el("anchor-question").open, false);
      assert.equal(f.submits, 1);

      const third = await openQuestion(a, f);
      await a.el("anchor-question-cancel").click();
      await third.running;
      assert.equal(f.submits, 1);

      // Another tab can acquire the released per-stamp lock.
      const other = await openQuestion(b, f);
      await b.el("anchor-question-yes").click();
      await other.running;
      assert.equal(f.submits, 2, b.text());
      assert.equal(b.progress(), "Anchor included.", b.text());
      assert.deepEqual(native, []);
      assert.deepEqual(nativeB, []);
    });
  }

  it("without navigator.locks the app dialog asks first and Escape sends nothing", async () => {
    const f = await fixture(false);
    Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: undefined });
    const a = await f.tab();
    const native = manual(a, f);
    const first = await openQuestion(a, f);
    assert.match(a.el("anchor-question-text").textContent, /can't coordinate with other tabs/);
    dispatch(a.el("anchor-question"), "keydown", { key: "Escape" });
    await first.running;
    assert.equal(f.submits, 0);

    const second = await openQuestion(a, f);
    await a.el("anchor-question-yes").click();
    await second.running;
    assert.equal(f.submits, 1, a.text());
    assert.deepEqual(native, []);
  });

  it("rewards reservation questions use the app dialog and closing cancels", async () => {
    const f = await fixture(true);
    const a = await f.tab();
    const native = manual(a, f);
    f.intercept = async (href, init) => {
      if (href.includes("/api/rewards/actions") && String(init.method || "GET").toUpperCase() === "POST" && /\/api\/rewards\/actions$/.test(href)) {
        return response({ error: "unavailable" }, 503);
      }
      return null;
    };
    const first = await openQuestion(a, f);
    assert.equal(a.el("anchor-question-text").textContent,
      "The rewards service did not confirm a reservation for this stamp. Anchor it without a reward?");
    a.el("anchor-question").close();
    await first.running;
    assert.equal(f.submits, 0);
    assert.deepEqual(native, []);
  });

  it("anchor questions cancel without a native dialog when the app dialog is unavailable", async () => {
    const f = await fixture(false);
    const a = await f.tab();
    await a.click();
    f.answer = true;
    const dialog = a.el("anchor-question");
    if (dialog) delete dialog.showModal;
    await a.click();
    assert.equal(f.submits, 1, a.text());
    assert.deepEqual(f.prompts, []);
    assert.equal(a.progress(), "Anchor not repeated.", a.text());
  });
});

describe("recovering an earlier transaction from the live node response", { timeout: 30000 }, () => {
  const READ_FAILED = "This browser couldn't read a valid answer from the Thyreos testnet, so it can't tell whether this stamp was already anchored. This attempt sent nothing. Try again when the connection works.";
  const neverQuestion = (tx) => "Transaction " + tx + " can never land on the Thyreos testnet, because another transaction from this wallet used its transaction number. This stamp was not anchored by that transaction. Anchor it again? This sends a new transaction. Cancel sends nothing.";
  const unknownQuestion = (tx) => "We couldn't confirm whether transaction " + tx + " for this stamp landed on the Thyreos testnet. It can still land. If you anchor it again, both transactions could land. Anchor it again? This sends a new transaction. Cancel sends nothing.";

  async function stuck(enabled, { confirmed = 1, reportFails = false } = {}) {
    const f = await fixture(enabled);
    const a = await f.tab();
    const c = { old: "", reads: 0, initial: true, txFailure: null, nonceBody: undefined, landedOnRead: 0, original: null };
    f.intercept = (href) => {
      if (reportFails && href.includes("/submission")) return response({ error: "unavailable" }, 503);
      const match = href.match(/^\/api\/thyreos\/tx\/([0-9a-f]+)$/i);
      if (c.initial && f.submits === 1 && match) {
        c.old = match[1];
        return response({ error: "unavailable" }, 503);
      }
      if (/^\/api\/thyreos\/nonce\//.test(href) && c.nonceBody !== undefined) {
        if (c.nonceBody === "fail") return response({ error: "unavailable" }, 503);
        return response(c.nonceBody);
      }
      if (c.old && match && match[1] === c.old) {
        c.reads += 1;
        if (c.txFailure === "fail") return response({ error: "unavailable" }, 503);
        if (c.txFailure === "malformed") return response({ tx: c.old, included: "false" });
        if (c.txFailure === "404") return response({ error: "not found" }, 404);
        if (c.landedOnRead && c.reads >= c.landedOnRead) return response(c.original);
        return response({ confirmations: 0, height: 3634597, included: false, label: "probabilistic pending", tx: c.old });
      }
      return null;
    };
    await a.click();
    assert.equal(f.submits, 1, a.text());
    assert.ok(c.old, a.text());
    c.initial = false;
    f.confirmedNonce = confirmed;
    c.original = { ...f.chain.txs.get(c.old), included: true };
    c.wallet = a.el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
    c.key = "thyreos-abv-anchor-send:" + c.wallet + ":shared-stamp:" + "ab".repeat(32);
    c.saved = () => JSON.stringify(
      ["thyreos-abv-anchor-marker", "thyreos-abv-sent-stamps", "thyreos-abv-rewards-reservations", c.key]
        .map((key) => f.localStorage.getItem(key)),
    );
    return { f, a, c };
  }

  function installConsumer(f, c, confirmations = 2) {
    const consumer = "ef".repeat(32);
    const commitment = "11".repeat(32);
    const le = Buffer.alloc(24);
    le.writeBigUInt64LE(0n, 16);
    f.chain.txs.set(consumer, {
      tx: consumer,
      included: true,
      confirmations,
      payload: PINNED_CHAIN_ID + c.wallet + commitment + le.toString("hex"),
      sender: c.wallet,
      blockHeight: 7,
      height: 7,
      commitment,
    });
    f.localStorage.setItem(
      "thyreos-abv-anchor-send:" + c.wallet + ":consumer-stamp:" + commitment,
      JSON.stringify({
        status: "sent",
        wallet: c.wallet,
        tx: consumer,
        nonce: 0,
        commitment,
      }),
    );
    c.consumer = consumer;
    return consumer;
  }

  it("ABV-F2: settling shows one sentence and a later click rechecks without sending", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    f.answer = true;
    await a.click();
    const settling = "Transaction " + c.old + " is not found on the Thyreos testnet right now. This wallet's transaction number is spent on the current tip and still settling. This attempt sent nothing. Try again after the chain settles.";
    assert.deepEqual(f.prompts, []);
    assert.equal(f.submits, 1);
    assert.equal(a.el("status").textContent, settling, a.text());
    assert.equal(a.el("error").textContent, "");
    assert.equal(a.progress(), "Anchor not repeated.");
    await a.click();
    assert.equal(f.submits, 1);
    assert.equal(a.el("status").textContent, settling, a.text());
  });

  it("TG-8: a depth-2 consumer with a different payload nonce stays settling", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    const consumer = installConsumer(f, c, 2);
    const record = f.chain.txs.get(consumer);
    const le = Buffer.alloc(8);
    le.writeBigUInt64LE(1n);
    record.payload = record.payload.slice(0, 224) + le.toString("hex");
    f.answer = true;
    await a.click();
    assert.deepEqual(f.prompts, []);
    assert.equal(f.submits, 1);
    assert.match(a.el("status").textContent, /still settling/);
  });

  it("GATE-ABV-01: a consumer hash saved only on the marker can reach never_lands", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    const consumer = installConsumer(f, c, 2);
    f.localStorage.removeItem("thyreos-abv-anchor-send:" + c.wallet + ":consumer-stamp:" + "11".repeat(32));
    const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]")
      .filter((entry) => entry.tx !== consumer);
    if (pending.length) f.localStorage.setItem("thyreos-abv-anchor-pending", JSON.stringify(pending));
    else f.localStorage.removeItem("thyreos-abv-anchor-pending");
    f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({
      botId: "consumer-stamp",
      fingerprint: "11".repeat(32),
      wallet: c.wallet,
      tx: consumer,
      nonce: 0,
    }));
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.equal(f.submits, 1);
  });

  it("GATE-ABV-01: a consumer hash saved only on a reservation can reach never_lands", async () => {
    const { f, a, c } = await stuck(true, { confirmed: 1 });
    const consumer = installConsumer(f, c, 2);
    f.localStorage.removeItem("thyreos-abv-anchor-send:" + c.wallet + ":consumer-stamp:" + "11".repeat(32));
    f.localStorage.removeItem("thyreos-abv-anchor-marker");
    const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]")
      .filter((entry) => entry.tx !== consumer);
    if (pending.length) f.localStorage.setItem("thyreos-abv-anchor-pending", JSON.stringify(pending));
    else f.localStorage.removeItem("thyreos-abv-anchor-pending");
    f.localStorage.setItem("thyreos-abv-rewards-reservations", JSON.stringify({
      reservation: {
        key: "abv-consumer-record1",
        anchorTx: consumer,
        anchorCommitment: "11".repeat(32),
        anchorNonce: 0,
      },
    }));
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.equal(f.submits, 1);
  });

  it("never_lands: live response and a passed nonce offer a new send only after asking", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    installConsumer(f, c, 2);
    const before = c.saved();
    f.answer = false;
    c.reads = 0;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.ok(c.reads >= 2, "the transaction is read again after the nonce passed");
    assert.equal(f.submits, 1);
    assert.equal(c.saved(), before);
    assert.equal(a.progress(), "Anchor not repeated.", a.text());

    f.answer = true;
    await a.click();
    assert.equal(f.submits, 2, a.text());
    assert.equal(a.progress(), "Anchor included.", a.text());
  });

  it("never_lands: a transaction included on the second read is treated as confirmed", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    installConsumer(f, c, 2);
    c.reads = 0;
    c.landedOnRead = 2;
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [
      "This stamp was already anchored as transaction " + c.old + ". Anchor it again? This sends a new transaction. Cancel sends nothing.",
    ]);
    assert.equal(f.submits, 1);
  });

  it("unknown after 60 seconds: live response offers a new send with the warning that both could land", async () => {
    const { f, a, c } = await stuck(true, { confirmed: 0 });
    ageSavedAnchors(f, 0);
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(c.old)]);
    assert.equal(f.submits, 1);

    c.txFailure = "404";
    f.prompts.length = 0;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(c.old)]);
    assert.equal(f.submits, 1);

    f.answer = true;
    await a.click();
    assert.equal(f.submits, 2, a.text());
    assert.equal(a.progress(), "Anchor included.", a.text());
  });

  it("rewards on, rewarded stamp recovers from a transaction that never lands and updates saved records", async () => {
    const { f, a, c } = await stuck(true, { confirmed: 1, reportFails: true });
    installConsumer(f, c, 2);
    const key = "shared-stamp:" + "ab".repeat(32);
    const reservations = () => JSON.parse(f.localStorage.getItem("thyreos-abv-rewards-reservations") || "{}");
    assert.ok(Object.values(reservations()).some((r) => r.anchorTx === c.old), c.saved());

    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.equal(f.submits, 1);
    assert.equal(JSON.parse(f.localStorage.getItem("thyreos-abv-sent-stamps"))[key], c.old);

    let atSend = null;
    a.tab.confirm = (message) => {
      f.prompts.push(String(message));
      return true;
    };
    const previousIntercept = f.intercept;
    f.intercept = (href, init) => previousIntercept(href, init);
    const set = f.chain.txs.set.bind(f.chain.txs);
    f.chain.txs.set = (tx, record) => {
      atSend = {
        sent: JSON.parse(f.localStorage.getItem("thyreos-abv-sent-stamps") || "{}")[key],
        reservations: Object.values(reservations()).map((r) => r.anchorTx),
        marker: f.localStorage.getItem("thyreos-abv-anchor-marker"),
      };
      return set(tx, record);
    };
    await a.click();
    assert.equal(f.submits, 2, a.text());
    assert.equal(a.progress(), "Anchor included.", a.text());
    const next = a.el("receipt-tx").textContent;
    assert.notEqual(next, c.old);
    assert.ok(atSend);
    assert.equal(atSend.sent, next);
    assert.equal(atSend.reservations.includes(c.old), false);
    assert.equal(String(atSend.marker || "").includes(c.old), false);
    assert.equal(JSON.parse(f.localStorage.getItem("thyreos-abv-sent-stamps"))[key], next);
    assert.equal(JSON.parse(f.localStorage.getItem(c.key)).tx, next);
    assert.equal(c.saved().includes(c.old), false, c.saved());
  });

  for (const enabled of [false, true]) {
    it("read failure means no resend, including malformed nonces and a failure after confirmation (rewards " + (enabled ? "on" : "off") + ")", async () => {
      const { f, a, c } = await stuck(enabled, { confirmed: 1 });
      installConsumer(f, c, 2);
      // A rewards-on retry may save a new unused reservation before the chain
      // read. Recovery must still leave the earlier stamp records unchanged.
      const recoveryRecords = () => JSON.stringify(
        ["thyreos-abv-anchor-marker", "thyreos-abv-sent-stamps", c.key]
          .map((key) => f.localStorage.getItem(key)),
      );
      const before = recoveryRecords();
      f.answer = true;
      for (const failure of ["fail", "malformed"]) {
        c.txFailure = failure;
        await a.click();
        assert.deepEqual(f.prompts, [], failure);
        assert.equal(f.submits, 1);
        assert.equal(a.el("status").textContent, READ_FAILED, a.text());
      }
      c.txFailure = null;
      for (const bad of ["fail", { confirmed: "01", pending: 1 }, { confirmed: null, pending: 1 }, { pending: 1 }, { confirmed: -1, pending: 1 }]) {
        c.nonceBody = bad;
        await a.click();
        assert.deepEqual(f.prompts, [], JSON.stringify(bad));
        assert.equal(f.submits, 1);
        assert.equal(a.el("status").textContent, READ_FAILED, a.text());
      }
      c.nonceBody = undefined;

      // The user agrees, then the recheck inside the wallet lock fails.
      a.tab.confirm = (message) => {
        f.prompts.push(String(message));
        c.nonceBody = "fail";
        return true;
      };
      await a.click();
      assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
      assert.equal(f.submits, 1);
      assert.equal(a.el("status").textContent, READ_FAILED, a.text());
      assert.equal(a.el("anchor-question").open, false);
      assert.equal(recoveryRecords(), before);
      if (enabled) {
        const store = JSON.parse(f.localStorage.getItem("thyreos-abv-rewards-reservations") || "{}");
        for (const record of Object.values(store)) {
          assert.ok(record.anchorTx == null || record.anchorTx === c.old, JSON.stringify(record));
        }
      }
    });
  }

  it("rewards off: old records without a saved nonce get the unknown warning, and a transaction that lands while confirming is not repeated", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 0 });
    const record = JSON.parse(f.localStorage.getItem(c.key));
    delete record.nonce;
    f.localStorage.setItem(c.key, JSON.stringify(record));
    const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]");
    for (const entry of pending) delete entry.nonce;
    f.localStorage.setItem("thyreos-abv-anchor-pending", JSON.stringify(pending));
    const marker = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker") || "null");
    if (marker) {
      delete marker.nonce;
      f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify(marker));
    }

    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(c.old)]);
    assert.equal(f.submits, 1);

    a.tab.confirm = () => {
      c.landedOnRead = 1;
      return true;
    };
    await a.click();
    assert.equal(f.submits, 1, a.text());
    assert.match(a.el("status").textContent, /already anchored/);
  });
});
