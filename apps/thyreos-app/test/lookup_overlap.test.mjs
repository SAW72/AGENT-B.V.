import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  waitFor,
  loadBrowserApp,
  anchorStamp,
  readHistory,
} from "./browser_app_harness.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Hold the chain reply for one transaction until the test releases it.
function holdTransaction(chain, txHash, { fail = false } = {}) {
  const gate = deferred();
  const original = globalThis.fetch;
  let started = false;
  globalThis.fetch = async (url, init = {}) => {
    const m = String(url).match(/^\/api\/thyreos\/tx\/([0-9a-fA-F]+)$/);
    if (m && m[1].toLowerCase() === txHash.toLowerCase()) {
      started = true;
      await gate.promise;
      if (fail) throw new TypeError("network down");
    }
    return original(url, init);
  };
  return { release: gate.resolve, started: () => started };
}

function fireInput(element) {
  for (const handler of element.listeners?.input || []) handler({ type: "input", target: element });
}

async function anchorTwo(app) {
  await anchorStamp(app, { botId: "overlap-bot-one", fingerprint: "55".repeat(32) });
  const d = app.document;
  d.getElementById("bot-id").value = "overlap-bot-two";
  d.getElementById("fingerprint").value = "66".repeat(32);
  await d.getElementById("anchor").click();
  await waitFor(() => readHistory(app.sessionStorage).length === 2);
  const history = readHistory(app.sessionStorage);
  // Newest first or oldest first: find by bot id.
  const one = history.find((h) => h.botId === "overlap-bot-one");
  const two = history.find((h) => h.botId === "overlap-bot-two");
  assert.ok(one && two && one.tx !== two.tx);
  return { one, two };
}

function fillLookup(d, tx, item) {
  d.getElementById("lookup-tx").value = tx;
  d.getElementById("lookup-json").value = JSON.stringify(item.preimage, null, 2);
  d.getElementById("lookup-bot").value = "";
  d.getElementById("lookup-fingerprint").value = "";
}

const result = (d) => d.getElementById("lookup-result");
const settle = () => new Promise((r) => setTimeout(r, 150));

describe("overlapping history lookups", () => {
  it("a slow first lookup that matches cannot overwrite the newer lookup's Mismatch", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      const { one, two } = await anchorTwo(app);
      const held = holdTransaction(app.chain, one.tx);
      fillLookup(d, one.tx, one);
      const first = d.getElementById("lookup").click();
      await waitFor(() => held.started());
      // Newer lookup: stamp two's transaction with stamp one's preimage, which does not match.
      fillLookup(d, two.tx, one);
      await d.getElementById("lookup").click();
      await waitFor(() => result(d).textContent);
      const newer = result(d).textContent;
      assert.match(newer, /Mismatch/);
      held.release();
      await first;
      await settle();
      assert.equal(d.getElementById("lookup-tx").value, two.tx);
      assert.equal(result(d).textContent, newer, "late result of the older lookup replaced the newer result");
      assert.doesNotMatch(result(d).textContent, /Verified match/);
    } finally {
      await app.cleanup();
    }
  });

  it("a late error from an older lookup does not replace the newer result", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      const { one, two } = await anchorTwo(app);
      const held = holdTransaction(app.chain, one.tx, { fail: true });
      fillLookup(d, one.tx, one);
      const first = d.getElementById("lookup").click();
      await waitFor(() => held.started());
      fillLookup(d, two.tx, two);
      await d.getElementById("lookup").click();
      await waitFor(() => result(d).textContent);
      assert.match(result(d).textContent, /Verified match/);
      const statusBefore = d.getElementById("status").textContent;
      held.release();
      await first;
      await settle();
      assert.match(result(d).textContent, /Verified match/, "late error of the older lookup replaced the newer result");
      assert.equal(d.getElementById("status").textContent, statusBefore);
    } finally {
      await app.cleanup();
    }
  });

  it("changing the transaction field during a lookup discards that lookup's result", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      const { one, two } = await anchorTwo(app);
      fillLookup(d, one.tx, one);
      await d.getElementById("lookup").click();
      await waitFor(() => result(d).textContent);
      assert.match(result(d).textContent, /Verified match/);

      const held = holdTransaction(app.chain, one.tx);
      fillLookup(d, one.tx, one);
      const pending = d.getElementById("lookup").click();
      await waitFor(() => held.started());
      d.getElementById("lookup-tx").value = two.tx;
      fireInput(d.getElementById("lookup-tx"));
      held.release();
      await pending;
      await settle();
      assert.equal(result(d).hidden, true, "result of a lookup stayed visible after the transaction field changed");
      assert.equal(result(d).textContent, "");
    } finally {
      await app.cleanup();
    }
  });
});
