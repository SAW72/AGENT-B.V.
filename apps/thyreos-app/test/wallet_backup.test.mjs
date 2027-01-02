import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
} from "./browser_app_harness.mjs";
import {
  REWARDS_WALLET_STORE_KEY,
  decryptEncryptedWalletRecord,
  encryptedWalletBackupJson,
  parseEncryptedWalletBackup,
  saveEncryptedWallet,
} from "../src/rewardsClient.mjs";
import { createThrowawayWallet, wipeWallet } from "../shared/thyreos-client/wallet.mjs";

const PASSWORD = "sixteen-char-pw!";

function bindFetch(app) {
  globalThis.fetch = (...args) => app.chain.fetchImpl(...args);
}

function backupFile(text) {
  return {
    files: [
      {
        async text() {
          return text;
        },
      },
    ],
  };
}

describe("unsaved wallet warning and encrypted backup", () => {
  it("warns before unload for an unsaved funded wallet and stays quiet when saved or unfunded", async () => {
    const funded = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
    });
    try {
      const empty = await funded.fireBeforeUnload();
      assert.equal(empty.defaultPrevented, false);
      await funded.document.getElementById("create-wallet").click();
      await waitFor(() => funded.document.getElementById("wallet-address").textContent);
      await waitFor(() => /1000 test tokens/.test(funded.document.getElementById("balance").textContent));
      assert.equal(funded.document.getElementById("wallet-unsaved-status").hidden, false);
      const unsavedFunded = await funded.fireBeforeUnload();
      assert.equal(unsavedFunded.defaultPrevented, true);
      assert.equal(unsavedFunded.returnValue, "");
      funded.document.getElementById("wallet-password").value = PASSWORD;
      await funded.document.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(funded.document.getElementById("status").textContent));
      assert.equal(funded.document.getElementById("wallet-unsaved-status").hidden, true);
      const saved = await funded.fireBeforeUnload();
      assert.equal(saved.defaultPrevented, false);
    } finally {
      await funded.cleanup();
    }

    const chain = createChainMock();
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (/\/api\/thyreos\/balance\//.test(String(url))) {
        return {
          ok: true,
          status: 200,
          headers: { get() { return "application/json"; } },
          async text() { return JSON.stringify({ amount: "0", height: 7 }); },
          async json() { return { amount: "0", height: 7 }; },
        };
      }
      return original(url, init);
    };
    const unfunded = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
      chain,
    });
    bindFetch(unfunded);
    try {
      await unfunded.document.getElementById("create-wallet").click();
      await waitFor(() => unfunded.document.getElementById("wallet-address").textContent);
      await waitFor(() => /0 test tokens/.test(unfunded.document.getElementById("balance").textContent));
      assert.equal(unfunded.document.getElementById("wallet-unsaved-status").hidden, false);
      const idle = await unfunded.fireBeforeUnload();
      assert.equal(idle.defaultPrevented, false);
    } finally {
      await unfunded.cleanup();
    }
  });

  it("warns before unload while an unsaved wallet has a faucet drip in flight", async () => {
    const chain = createChainMock();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (String(url) === "/api/faucet/drip") await gate;
      if (/\/api\/thyreos\/balance\//.test(String(url))) {
        return {
          ok: true,
          status: 200,
          headers: { get() { return "application/json"; } },
          async text() { return JSON.stringify({ amount: "0", height: 7 }); },
          async json() { return { amount: "0", height: 7 }; },
        };
      }
      return original(url, init);
    };
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
      chain,
    });
    bindFetch(app);
    try {
      await app.document.getElementById("create-wallet").click();
      await waitFor(() => app.document.getElementById("wallet-address").textContent);
      await waitFor(() => /0 test tokens/.test(app.document.getElementById("balance").textContent));
      const pending = app.document.getElementById("faucet").click();
      await waitFor(() => app.document.getElementById("create-wallet").disabled === true);
      const event = await app.fireBeforeUnload();
      assert.equal(event.defaultPrevented, true);
      release();
      await pending;
    } finally {
      release();
      await app.cleanup();
    }
  });

  it("exports the encrypted saved record and imports it without overwriting localStorage", async () => {
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    const downloads = [];
    const originalCreate = d.createElement.bind(d);
    d.createElement = (tag) => {
      const node = originalCreate(tag);
      if (String(tag).toLowerCase() === "a") {
        const originalClick = node.click.bind(node);
        node.click = async () => {
          downloads.push({ href: node.href, download: node.download });
          return originalClick();
        };
      }
      return node;
    };
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      const firstAddress = d.getElementById("wallet-address").textContent;
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      const saved = localStorage.getItem(REWARDS_WALLET_STORE_KEY);
      await d.getElementById("export-wallet").click();
      await waitFor(() => /Encrypted wallet backup downloaded/.test(d.getElementById("status").textContent));
      assert.equal(downloads.length, 1);
      assert.equal(downloads[0].download, "thyreos-wallet-backup.json");
      const exported = encryptedWalletBackupJson(localStorage);
      const parsed = parseEncryptedWalletBackup(exported);
      assert.equal(parsed.ciphertext, JSON.parse(saved).ciphertext);
      assert.equal(Object.prototype.hasOwnProperty.call(parsed, "secretKey"), false);
      assert.equal(exported.includes("secretKey"), false);
      assert.equal(d.getElementById("wallet-address").textContent.includes("secret"), false);

      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent !== firstAddress);
      const secondAddress = d.getElementById("wallet-address").textContent;
      d.getElementById("import-wallet-file").files = backupFile(exported).files;
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("import-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent === firstAddress);
      assert.equal(d.getElementById("wallet-address").textContent, firstAddress);
      assert.notEqual(secondAddress, firstAddress);
      assert.equal(localStorage.getItem(REWARDS_WALLET_STORE_KEY), saved);
      assert.equal(d.getElementById("wallet-unsaved-status").hidden, true);
    } finally {
      await app.cleanup();
    }
  });

  it("rejects invalid or corrupt backup files and leaves the current wallet unchanged", async () => {
    const localStorage = createMemoryStorage();
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    try {
      await saveEncryptedWallet(wallet, PASSWORD, storage);
      const good = encryptedWalletBackupJson(storage);
      assert.throws(() => parseEncryptedWalletBackup("{not-json"), (err) => err.code === "bad_backup");
      assert.throws(
        () => parseEncryptedWalletBackup(JSON.stringify({ v: 1, salt: "aa", secretKey: "nope" })),
        (err) => err.code === "bad_backup",
      );
      const unlocked = await decryptEncryptedWalletRecord(parseEncryptedWalletBackup(good), PASSWORD, storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(wallet);
    }

    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      const address = d.getElementById("wallet-address").textContent;
      d.getElementById("import-wallet-file").files = backupFile("{not-json").files;
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("import-wallet").click();
      await waitFor(() => d.getElementById("error").hidden === false);
      assert.match(d.getElementById("error").textContent, /not valid JSON/);
      assert.equal(d.getElementById("wallet-address").textContent, address);
      assert.equal(localStorage.getItem(REWARDS_WALLET_STORE_KEY), null);

      d.getElementById("import-wallet-file").files = backupFile(JSON.stringify({
        v: 1,
        salt: "YQ==",
        iv: "YQ==",
        ciphertext: "YQ==",
        iterations: 600000,
        secretKey: "plaintext",
      })).files;
      await d.getElementById("import-wallet").click();
      await waitFor(() => /plaintext secret key/.test(d.getElementById("error").textContent));
      assert.equal(d.getElementById("wallet-address").textContent, address);
    } finally {
      await app.cleanup();
    }
  });
});
