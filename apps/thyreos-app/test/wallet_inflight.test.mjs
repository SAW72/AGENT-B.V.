import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
} from "./browser_app_harness.mjs";
import { REWARDS_WALLET_STORE_KEY, unlockEncryptedWallet } from "../src/rewardsClient.mjs";
import { wipeWallet } from "../shared/thyreos-client/wallet.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function bindFetch(app) {
  globalThis.fetch = (...args) => app.chain.fetchImpl(...args);
}

describe("wallet replacement blocked while faucet or anchor is in flight", () => {
  it("blocks create and unlock while a faucet drip is in flight and does not wipe the wallet", async () => {
    const chain = createChainMock();
    const gate = deferred();
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (String(url) === "/api/faucet/drip") await gate.promise;
      return original(url, init);
    };
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
      chain,
    });
    bindFetch(app);
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      const address = d.getElementById("wallet-address").textContent;
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      const saved = localStorage.getItem(REWARDS_WALLET_STORE_KEY);

      const pending = d.getElementById("faucet").click();
      await waitFor(() => d.getElementById("create-wallet").disabled === true);
      assert.equal(d.getElementById("unlock-wallet").disabled, true);
      assert.equal(d.getElementById("save-wallet").disabled, true);
      assert.equal(d.getElementById("faucet").disabled, true);

      await d.getElementById("create-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, address);

      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, address);
      assert.equal(localStorage.getItem(REWARDS_WALLET_STORE_KEY), saved);

      gate.resolve();
      await pending;
      await waitFor(() => /Test tokens arrived/.test(d.getElementById("status").textContent), 5000);
      assert.equal(d.getElementById("wallet-address").textContent, address);
      assert.equal(d.getElementById("create-wallet").disabled, false);
      assert.equal(d.getElementById("unlock-wallet").disabled, false);
      assert.equal(d.getElementById("save-wallet").disabled, false);
      assert.equal(d.getElementById("faucet").disabled, false);
    } finally {
      gate.resolve();
      await app.cleanup();
    }
  });

  it("blocks create and unlock while an anchor is in flight and keeps the signing wallet pinned", async () => {
    const chain = createChainMock();
    const gate = deferred();
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (String(url) === "/api/thyreos/height") await gate.promise;
      return original(url, init);
    };
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
      chain,
    });
    bindFetch(app);
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      const address = d.getElementById("wallet-address").textContent;
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      await d.getElementById("faucet").click();
      await waitFor(() => /Test tokens arrived/.test(d.getElementById("status").textContent), 5000);
      d.getElementById("bot-id").value = "inflight-bot";
      d.getElementById("fingerprint").value = "ab".repeat(32);

      const pending = d.getElementById("anchor").click();
      await waitFor(() => d.getElementById("create-wallet").disabled === true);
      assert.equal(d.getElementById("unlock-wallet").disabled, true);
      assert.equal(d.getElementById("save-wallet").disabled, true);

      await d.getElementById("create-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, address);

      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, address);

      gate.resolve();
      await pending;
      await waitFor(() => d.getElementById("receipt-tx").textContent);
      assert.equal(d.getElementById("wallet-address").textContent, address);
      assert.equal(d.getElementById("create-wallet").disabled, false);
      assert.equal(d.getElementById("unlock-wallet").disabled, false);
      assert.equal(d.getElementById("save-wallet").disabled, false);
    } finally {
      gate.resolve();
      await app.cleanup();
    }
  });

  it("blocks create, unlock, import, and replace while onSaveWallet is in flight", async () => {
    const chain = createChainMock();
    const gate = { promise: null, resolve: null };
    gate.promise = new Promise((resolve) => {
      gate.resolve = resolve;
    });
    const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
      chain,
    });
    bindFetch(app);
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      const savedAddress = d.getElementById("wallet-address").textContent;
      const savedRecord = localStorage.getItem(REWARDS_WALLET_STORE_KEY);

      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent !== savedAddress);
      const liveAddress = d.getElementById("wallet-address").textContent;
      assert.equal(d.getElementById("wallet-unsaved-status").hidden, false);

      crypto.subtle.deriveKey = async (...args) => {
        await gate.promise;
        return originalDeriveKey(...args);
      };
      d.getElementById("wallet-password").value = "sixteen-char-pw2";
      globalThis.confirm = () => true;
      const pending = d.getElementById("save-wallet").click();
      await waitFor(() => d.getElementById("create-wallet").disabled === true);
      assert.equal(d.getElementById("unlock-wallet").disabled, true);
      assert.equal(d.getElementById("import-wallet").disabled, true);
      assert.equal(d.getElementById("save-wallet").disabled, true);
      assert.equal(d.getElementById("faucet").disabled, true);

      await d.getElementById("create-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, liveAddress);

      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, liveAddress);

      d.getElementById("import-wallet-file").files = [
        {
          async text() {
            return "{}";
          },
        },
      ];
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("import-wallet").click();
      await waitFor(() => /Wait for the current wallet, faucet, or anchor operation/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, liveAddress);
      assert.equal(localStorage.getItem(REWARDS_WALLET_STORE_KEY), savedRecord);

      gate.resolve();
      await pending;
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      crypto.subtle.deriveKey = originalDeriveKey;
      assert.equal(d.getElementById("wallet-address").textContent, liveAddress);
      assert.equal(d.getElementById("wallet-unsaved-status").hidden, true);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw2", localStorage);
      assert.equal(unlocked.addressHex, liveAddress);
      wipeWallet(unlocked);
      assert.equal(d.getElementById("create-wallet").disabled, false);
      assert.equal(d.getElementById("unlock-wallet").disabled, false);
      assert.equal(d.getElementById("import-wallet").disabled, false);
    } finally {
      gate.resolve();
      crypto.subtle.deriveKey = originalDeriveKey;
      await app.cleanup();
    }
  });

  it("re-enables wallet controls after a faucet error", async () => {
    const chain = createChainMock();
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (String(url) === "/api/faucet/drip") {
        return {
          ok: false,
          status: 502,
          headers: { get() { return "application/json"; } },
          async text() { return JSON.stringify({ ok: false, error: "faucet down" }); },
          async json() { return { ok: false, error: "faucet down" }; },
        };
      }
      return original(url, init);
    };
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      chain,
    });
    bindFetch(app);
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      await d.getElementById("faucet").click();
      await waitFor(() => d.getElementById("error").hidden === false);
      assert.equal(d.getElementById("create-wallet").disabled, false);
      assert.equal(d.getElementById("save-wallet").disabled, false);
      assert.equal(d.getElementById("faucet").disabled, false);
    } finally {
      await app.cleanup();
    }
  });
});
