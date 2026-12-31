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
    if (href.includes("/api/thyreos/nonce/")) {
      return response({ confirmed: f.submits, pending: f.submits });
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
                if (f.drop === "after_unknown") return end();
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

    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion]);
    assert.equal(f.submits - 1, 0);

    f.prompts.length = 0;
    f.answer = true;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion]);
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
