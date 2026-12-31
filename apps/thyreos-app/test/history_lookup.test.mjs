import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  waitFor,
  loadBrowserApp,
  anchorStamp,
  clickHistoryAndLookup,
  readHistory,
  toLegacyHistory,
} from "./browser_app_harness.mjs";

describe("session history lookup", () => {
  it("anchors with rewards off, clicks the real history entry, and verifies the stamp", async () => {
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage });
    try {
      await anchorStamp(app, { botId: "history-bot", fingerprint: "22".repeat(32) });
      const history = readHistory(sessionStorage);
      assert.equal(history.length, 1);
      const result = await clickHistoryAndLookup(app);
      assert.match(result, /Verified match/);
    } finally {
      await app.cleanup();
    }
  });

  it("looks up a rewards-off stamp after reload and by Bot ID plus fingerprint", async () => {
    const sessionStorage = createMemoryStorage();
    const first = await loadBrowserApp({ rewardsEnabled: false, sessionStorage });
    try {
      await anchorStamp(first, { botId: "reload-bot", fingerprint: "33".repeat(32) });
    } finally {
      await first.cleanup();
    }

    const reloaded = await loadBrowserApp({ rewardsEnabled: false, sessionStorage, chain: first.chain });
    try {
      const clicked = await clickHistoryAndLookup(reloaded);
      assert.match(clicked, /Verified match/);

      reloaded.document.getElementById("lookup-json").value = "";
      reloaded.document.getElementById("lookup-bot").value = "reload-bot";
      reloaded.document.getElementById("lookup-fingerprint").value = "33".repeat(32);
      reloaded.document.getElementById("lookup-tx").value = readHistory(sessionStorage)[0].tx;
      await reloaded.document.getElementById("lookup").click();
      await waitFor(() => reloaded.document.getElementById("lookup-result").textContent);
      assert.match(reloaded.document.getElementById("lookup-result").textContent, /Verified match/);
    } finally {
      await reloaded.cleanup();
    }
  });

  it("anchors with rewards on and an optional ERC-8004 link, then verifies the anchored stamp", async () => {
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage });
    try {
      await app.document.getElementById("create-wallet").click();
      await waitFor(() => app.document.getElementById("wallet-address").textContent);
      await waitFor(() => app.document.getElementById("rewards-panel").hidden === false);
      await app.document.getElementById("rewards-sign-in").click();
      await waitFor(() => /Rewards session is active/.test(app.document.getElementById("status").textContent));
      app.document.getElementById("bot-id").value = "reward-bot";
      app.document.getElementById("fingerprint").value = "44".repeat(32);
      app.document.getElementById("erc8004-agent-id").value = "1";
      app.document.getElementById("erc8004-registry").value = "0x1111111111111111111111111111111111111111";
      await app.document.getElementById("anchor").click();
      await waitFor(() => app.document.getElementById("receipt-tx").textContent);
      const result = await clickHistoryAndLookup(app);
      assert.match(result, /Verified match/);
    } finally {
      await app.cleanup();
    }
  });

  it("recovers a legacy history entry after reload and keeps it when another stamp is saved", async () => {
    const sessionStorage = createMemoryStorage();
    const first = await loadBrowserApp({ rewardsEnabled: false, sessionStorage });
    let legacyTx = "";
    try {
      await anchorStamp(first, { botId: "legacy-bot", fingerprint: "55".repeat(32) });
      const legacy = toLegacyHistory(sessionStorage);
      legacyTx = legacy[0].tx;
      assert.equal(legacy[0].preimage.attestorHex, undefined);
      assert.equal(typeof legacy[0].preimage.thyreosChainId, "object");
    } finally {
      await first.cleanup();
    }

    const reloaded = await loadBrowserApp({ rewardsEnabled: false, sessionStorage, chain: first.chain });
    try {
      const recovered = await clickHistoryAndLookup(reloaded);
      assert.match(recovered, /Verified match/);

      await reloaded.document.getElementById("create-wallet").click();
      await waitFor(() => reloaded.document.getElementById("wallet-address").textContent);
      reloaded.document.getElementById("bot-id").value = "second-bot";
      reloaded.document.getElementById("fingerprint").value = "66".repeat(32);
      await reloaded.document.getElementById("anchor").click();
      await waitFor(() => readHistory(sessionStorage).some((entry) => entry.botId === "second-bot"));
      const kept = readHistory(sessionStorage).find((entry) => entry.tx === legacyTx);
      assert.equal(Boolean(kept), true);
      assert.equal(kept.preimage.attestorHex, undefined);
      assert.equal(typeof kept.preimage.thyreosChainId, "object");

      reloaded.document.getElementById("lookup-json").value = "";
      reloaded.document.getElementById("lookup-bot").value = "legacy-bot";
      reloaded.document.getElementById("lookup-fingerprint").value = "55".repeat(32);
      reloaded.document.getElementById("lookup-tx").value = legacyTx;
      await reloaded.document.getElementById("lookup").click();
      await waitFor(() => /Verified match|Mismatch|must be/.test(reloaded.document.getElementById("lookup-result").textContent));
      assert.match(reloaded.document.getElementById("lookup-result").textContent, /Verified match/);
    } finally {
      await reloaded.cleanup();
    }
  });
});

describe("corrupted history repair", () => {
  it("repairs a corrupted history entry only when the chain confirms the rebuilt stamp", async () => {
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage });
    try {
      await anchorStamp(app, { botId: "corrupt-bot", fingerprint: "55".repeat(32) });
      const history = readHistory(sessionStorage);
      const tx = history[0].tx;
      history[0].preimage = { ...history[0].preimage, botId: "corrupt-bot", issuedAt: history[0].preimage.issuedAt };
      history[0].preimage.sequence = Number(history[0].preimage.sequence || 0) + 99;
      sessionStorage.setItem("thyreos-abv-stamp-history", JSON.stringify(history));
      const reloaded = await loadBrowserApp({ rewardsEnabled: false, sessionStorage, chain: app.chain });
      try {
        const result = await clickHistoryAndLookup(reloaded);
        console.log("REPAIR", result);
        assert.equal(result, "This saved history entry couldn't be checked.");
        assert.doesNotMatch(result, /^Mismatch/);
      } finally { await reloaded.cleanup(); }
    } finally { await app.cleanup(); }
  });

  it("repairs a corrupted history preimage when the chain confirms the rebuilt stamp", async () => {
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage });
    try {
      await anchorStamp(app, { botId: "repair-bot", fingerprint: "66".repeat(32) });
      const history = readHistory(sessionStorage);
      history[0].preimage = { ...history[0].preimage, botId: "wrong-bot" };
      sessionStorage.setItem("thyreos-abv-stamp-history", JSON.stringify(history));
      const reloaded = await loadBrowserApp({ rewardsEnabled: false, sessionStorage, chain: app.chain });
      try {
        const result = await clickHistoryAndLookup(reloaded);
        console.log("REPAIR-OK", result);
        assert.match(result, /^Verified match/);
      } finally { await reloaded.cleanup(); }
    } finally { await app.cleanup(); }
  });

  it("does not turn a real mismatch into a match", async () => {
    const sessionStorage = createMemoryStorage();
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage });
    try {
      await anchorStamp(app, { botId: "real-one", fingerprint: "11".repeat(32) });
      await anchorStamp(app, { botId: "real-two", fingerprint: "22".repeat(32) });
      const history = readHistory(sessionStorage);
      const one = history.find((h) => h.botId === "real-one");
      const two = history.find((h) => h.botId === "real-two");
      const d = app.document;
      d.getElementById("lookup-tx").value = two.tx;
      d.getElementById("lookup-json").value = JSON.stringify(one.preimage);
      await d.getElementById("lookup").click();
      await waitFor(() => d.getElementById("lookup-result").textContent);
      assert.match(d.getElementById("lookup-result").textContent, /Mismatch/);
    } finally { await app.cleanup(); }
  });
});
