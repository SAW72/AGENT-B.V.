import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createThrowawayWallet, wipeWallet } from "../shared/thyreos-client/wallet.mjs";
import {
  LEGACY_PBKDF2_ITERATIONS,
  MIN_NEW_WALLET_PASSWORD_LENGTH,
  PBKDF2_ITERATIONS,
  REWARDS_UNLOCK_THROTTLE_KEY,
  REWARDS_WALLET_STORE_KEY,
  UNLOCK_LOCKOUT_MESSAGE,
  saveEncryptedWallet,
  unlockEncryptedWallet,
  decryptEncryptedWalletRecord,
  encryptedWalletBackupJson,
  parseEncryptedWalletBackup,
} from "../src/rewardsClient.mjs";
import {
  createMemoryStorage as createBrowserMemoryStorage,
  loadBrowserApp,
  waitFor,
} from "./browser_app_harness.mjs";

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
  };
}

function b64encode(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
  return btoa(text);
}

async function createLegacyV1Record(wallet, password) {
  const textEncoder = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", textEncoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 210000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const packed = new Uint8Array(wallet.secretKey.length + wallet.publicKey.length);
  packed.set(wallet.secretKey, 0);
  packed.set(wallet.publicKey, wallet.secretKey.length);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, packed));
  packed.fill(0);
  return {
    v: 1,
    salt: b64encode(salt),
    iv: b64encode(iv),
    ciphertext: b64encode(ciphertext),
    addressHex: wallet.addressHex,
    publicKeyHex: wallet.publicKeyHex,
  };
}

describe("Agent BV saved wallet security", () => {
  it("requires 16 characters to save and does not overwrite an existing wallet", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    try {
      assert.equal(MIN_NEW_WALLET_PASSWORD_LENGTH, 16);
      await saveEncryptedWallet(wallet, "sixteen-char-pw!", storage);
      const before = storage.getItem(REWARDS_WALLET_STORE_KEY);
      await assert.rejects(
        () => saveEncryptedWallet(wallet, "fifteen-chars!!", storage),
        (err) => err.code === "short_password",
      );
      assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), before);
      await assert.rejects(
        () => saveEncryptedWallet(wallet, "sixteen-char-pw2", storage),
        (err) => err.code === "saved_wallet_exists",
      );
      assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), before);
      await saveEncryptedWallet(wallet, "sixteen-char-pw2", storage, { overwrite: true });
      const saved = JSON.parse(storage.getItem(REWARDS_WALLET_STORE_KEY));
      assert.equal(saved.iterations, 600000);
      assert.equal(PBKDF2_ITERATIONS, 600000);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw2", storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("refuses saveEncryptedWallet overwrite by default and keeps the previous ciphertext", async () => {
    const storage = createMemoryStorage();
    const first = createThrowawayWallet();
    const second = createThrowawayWallet();
    try {
      await saveEncryptedWallet(first, "sixteen-char-pw!", storage);
      const before = storage.getItem(REWARDS_WALLET_STORE_KEY);
      await assert.rejects(
        () => saveEncryptedWallet(second, "sixteen-char-pw2", storage),
        (err) => err.code === "saved_wallet_exists",
      );
      assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), before);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw!", storage);
      assert.equal(unlocked.addressHex, first.addressHex);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(first);
      wipeWallet(second);
    }
  });

  it("lets saveEncryptedWallet replace a saved wallet when overwrite is true", async () => {
    const storage = createMemoryStorage();
    const first = createThrowawayWallet();
    const second = createThrowawayWallet();
    try {
      await saveEncryptedWallet(first, "sixteen-char-pw!", storage);
      const before = storage.getItem(REWARDS_WALLET_STORE_KEY);
      await saveEncryptedWallet(second, "sixteen-char-pw2", storage, { overwrite: true });
      const after = storage.getItem(REWARDS_WALLET_STORE_KEY);
      assert.notEqual(after, before);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw2", storage);
      assert.equal(unlocked.addressHex, second.addressHex);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(first);
      wipeWallet(second);
    }
  });

  it("refuses a different wallet B without overwrite and leaves the unlock throttle unchanged", async () => {
    const storage = createMemoryStorage();
    const first = createThrowawayWallet();
    const second = createThrowawayWallet();
    try {
      await saveEncryptedWallet(first, "sixteen-char-pw!", storage);
      const throttle = JSON.stringify({ failures: 2, lockedUntil: 0, lockoutCount: 0 });
      storage.setItem(REWARDS_UNLOCK_THROTTLE_KEY, throttle);
      const before = storage.getItem(REWARDS_WALLET_STORE_KEY);
      await assert.rejects(
        () => saveEncryptedWallet(second, "sixteen-char-pw2", storage),
        (err) => err.code === "saved_wallet_exists",
      );
      assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), before);
      assert.equal(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY), throttle);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw!", storage);
      assert.equal(unlocked.addressHex, first.addressHex);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(first);
      wipeWallet(second);
    }
  });

  it("names the saved public address in the onSaveWallet overwrite confirmation", async () => {
    const localStorage = createBrowserMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createBrowserMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      const firstAddress = d.getElementById("wallet-address").textContent;
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent !== firstAddress);
      let prompt = "";
      globalThis.confirm = (text) => {
        prompt = String(text || "");
        return false;
      };
      d.getElementById("wallet-password").value = "sixteen-char-pw2";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Save cancelled/.test(d.getElementById("status").textContent));
      assert.match(prompt, new RegExp(firstAddress));
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw!", localStorage);
      assert.equal(unlocked.addressHex, firstAddress);
      wipeWallet(unlocked);
    } finally {
      await app.cleanup();
    }
  });

  it("cancels onSaveWallet overwrite when confirm returns false and keeps the old wallet", async () => {
    const localStorage = createBrowserMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createBrowserMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      const before = localStorage.getItem(REWARDS_WALLET_STORE_KEY);
      const firstAddress = d.getElementById("wallet-address").textContent;
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent !== firstAddress);
      globalThis.confirm = () => false;
      d.getElementById("wallet-password").value = "sixteen-char-pw2";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Save cancelled/.test(d.getElementById("status").textContent));
      assert.equal(localStorage.getItem(REWARDS_WALLET_STORE_KEY), before);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw!", localStorage);
      assert.equal(unlocked.addressHex, firstAddress);
      wipeWallet(unlocked);
    } finally {
      await app.cleanup();
    }
  });

  it("overwrites the saved wallet from onSaveWallet only when confirm returns true", async () => {
    const localStorage = createBrowserMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createBrowserMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = "sixteen-char-pw!";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      const before = localStorage.getItem(REWARDS_WALLET_STORE_KEY);
      const firstAddress = d.getElementById("wallet-address").textContent;
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent !== firstAddress);
      const secondAddress = d.getElementById("wallet-address").textContent;
      globalThis.confirm = () => true;
      d.getElementById("wallet-password").value = "sixteen-char-pw2";
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      assert.notEqual(localStorage.getItem(REWARDS_WALLET_STORE_KEY), before);
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw2", localStorage);
      assert.equal(unlocked.addressHex, secondAddress);
      wipeWallet(unlocked);
    } finally {
      await app.cleanup();
    }
  });

  it("locks out after 5 failed unlocks, refuses the correct password during lockout, and unlocks after expiry", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const password = "sixteen-char-pw!";
    try {
      await saveEncryptedWallet(wallet, password, storage);
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(
          () => unlockEncryptedWallet("wrong-password", storage),
          (err) => /did not unlock/.test(err.message),
        );
      }
      assert.equal(Boolean(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY)), true);
      await assert.rejects(
        () => unlockEncryptedWallet(password, storage),
        (err) => err.code === "unlock_throttled" && err.message === UNLOCK_LOCKOUT_MESSAGE,
      );
      const throttle = JSON.parse(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY));
      assert.equal(throttle.lockoutMs, 30000);
      storage.setItem(
        REWARDS_UNLOCK_THROTTLE_KEY,
        JSON.stringify({
          failures: throttle.failures,
          lockedUntil: Date.now() - 1,
          lockoutCount: throttle.lockoutCount,
          lockoutMs: throttle.lockoutMs,
        }),
      );
      const unlocked = await unlockEncryptedWallet(password, storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      assert.equal(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY), null);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("locks out backup import after 5 failed passwords and shares the unlock throttle", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const password = "sixteen-char-pw!";
    try {
      await saveEncryptedWallet(wallet, password, storage);
      const record = parseEncryptedWalletBackup(encryptedWalletBackupJson(storage));
      await assert.rejects(
        () => decryptEncryptedWalletRecord("{not-json", password, storage),
        (err) => err.code === "bad_backup",
      );
      assert.equal(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY), null);
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(
          () => decryptEncryptedWalletRecord(record, "wrong-password", storage),
          (err) => err.code === "unlock_failed" || err.code === "unlock_throttled",
        );
      }
      assert.equal(Boolean(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY)), true);
      await assert.rejects(
        () => decryptEncryptedWalletRecord(record, password, storage),
        (err) => err.code === "unlock_throttled" && err.message === UNLOCK_LOCKOUT_MESSAGE,
      );
      await assert.rejects(
        () => unlockEncryptedWallet(password, storage),
        (err) => err.code === "unlock_throttled" && err.message === UNLOCK_LOCKOUT_MESSAGE,
      );
      const throttle = JSON.parse(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY));
      storage.setItem(
        REWARDS_UNLOCK_THROTTLE_KEY,
        JSON.stringify({
          failures: throttle.failures,
          lockedUntil: Date.now() - 1,
          lockoutCount: throttle.lockoutCount,
          lockoutMs: throttle.lockoutMs,
        }),
      );
      const unlocked = await decryptEncryptedWalletRecord(record, password, storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      assert.equal(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY), null);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("unlocks a legacy v1 record with no iterations field and a short password", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    try {
      const record = await createLegacyV1Record(wallet, "short");
      assert.deepEqual(Object.keys(record).sort(), ["addressHex", "ciphertext", "iv", "publicKeyHex", "salt", "v"]);
      storage.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify(record));
      const unlocked = await unlockEncryptedWallet("short", storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      wipeWallet(unlocked);
      assert.equal(LEGACY_PBKDF2_ITERATIONS, 210000);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("unlocks a 210000 iteration record and rejects unsupported iteration counts before deriving", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    try {
      const record = await createLegacyV1Record(wallet, "short");
      storage.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify({ ...record, iterations: 210000 }));
      const unlocked = await unlockEncryptedWallet("short", storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      wipeWallet(unlocked);

      storage.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify({ ...record, iterations: 100000 }));
      await assert.rejects(
        () => unlockEncryptedWallet("short", storage),
        (err) => err.code === "bad_iterations",
      );
      storage.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify({ ...record, iterations: "210000" }));
      await assert.rejects(
        () => unlockEncryptedWallet("short", storage),
        (err) => err.code === "bad_iterations",
      );
    } finally {
      wipeWallet(wallet);
    }
  });

  it("warns about weak passwords and does not set an HTML minlength on the password field", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const input = html.match(/<input id="wallet-password"[^>]*>/);
    assert.equal(Boolean(input), true);
    assert.equal(/minlength=/.test(input[0]), false);
    assert.match(html, /A weak password can be guessed\. Do not reuse a password\./);
    assert.match(html, /at least 16 characters/);
    assert.match(html, /copied by any script or profile reader on this origin/);
    assert.match(html, /Client-side lockout does not stop offline password guessing/);
    const warningAt = html.indexOf("A weak password can be guessed.");
    const inputAt = html.indexOf('id="wallet-password"');
    assert.equal(warningAt > inputAt, true);
  });

  it("rejects weak new passwords and keeps the previous ciphertext", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    try {
      await saveEncryptedWallet(wallet, "sixteen-char-pw!", storage);
      const before = storage.getItem(REWARDS_WALLET_STORE_KEY);
      await assert.rejects(
        () => saveEncryptedWallet(wallet, "               x", storage, { overwrite: true }),
        (err) => err.code === "weak_password",
      );
      await assert.rejects(
        () => saveEncryptedWallet(wallet, "aaaaaaaaaaaaaaaa", storage, { overwrite: true }),
        (err) => err.code === "weak_password",
      );
      assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), before);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("doubles the unlock lockout after a later run of failures and caps at 15 minutes", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const password = "sixteen-char-pw!";
    try {
      await saveEncryptedWallet(wallet, password, storage);
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(() => unlockEncryptedWallet("wrong-password-xx", storage));
      }
      const first = JSON.parse(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY));
      assert.equal(first.lockoutMs, 30000);
      storage.setItem(
        REWARDS_UNLOCK_THROTTLE_KEY,
        JSON.stringify({ ...first, lockedUntil: Date.now() - 1 }),
      );
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(() => unlockEncryptedWallet("wrong-password-xx", storage));
      }
      const second = JSON.parse(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY));
      assert.equal(second.lockoutMs, 60000);
      storage.setItem(
        REWARDS_UNLOCK_THROTTLE_KEY,
        JSON.stringify({
          failures: 4,
          lockedUntil: 0,
          lockoutCount: 10,
          lockoutMs: 60000,
        }),
      );
      await assert.rejects(() => unlockEncryptedWallet("wrong-password-xx", storage));
      const capped = JSON.parse(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY));
      assert.equal(capped.lockoutMs, 15 * 60 * 1000);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("fails closed when the unlock throttle record is corrupt JSON", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const password = "sixteen-char-pw!";
    try {
      await saveEncryptedWallet(wallet, password, storage);
      storage.setItem(REWARDS_UNLOCK_THROTTLE_KEY, "{not-json");
      await assert.rejects(
        () => unlockEncryptedWallet(password, storage),
        (err) => err.code === "unlock_throttled",
      );
      const throttle = JSON.parse(storage.getItem(REWARDS_UNLOCK_THROTTLE_KEY));
      assert.equal(Number(throttle.lockedUntil) > Date.now(), true);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("upgrades a legacy weak-KDF record after unlock when the password meets the new minimum", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const password = "sixteen-char-pw!";
    try {
      const record = await createLegacyV1Record(wallet, password);
      storage.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify({ ...record, iterations: 210000 }));
      const unlocked = await unlockEncryptedWallet(password, storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      assert.equal(unlocked.upgradedKdf, true);
      const saved = JSON.parse(storage.getItem(REWARDS_WALLET_STORE_KEY));
      assert.equal(saved.iterations, 600000);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("keeps a newer saved wallet when a legacy KDF upgrade races with another save", async () => {
    const inner = createMemoryStorage();
    const walletA = createThrowawayWallet();
    const walletB = createThrowawayWallet();
    const passwordA = "sixteen-char-pw!";
    const passwordB = "sixteen-char-pw2";
    try {
      const recordA = await createLegacyV1Record(walletA, passwordA);
      inner.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify({ ...recordA, iterations: 210000 }));
      const tempB = createMemoryStorage();
      await saveEncryptedWallet(walletB, passwordB, tempB);
      const recordB = tempB.getItem(REWARDS_WALLET_STORE_KEY);

      let walletReads = 0;
      const storage = {
        getItem(key) {
          if (key === REWARDS_WALLET_STORE_KEY) {
            walletReads += 1;
            if (walletReads === 2) inner.setItem(REWARDS_WALLET_STORE_KEY, recordB);
          }
          return inner.getItem(key);
        },
        setItem(key, value) {
          inner.setItem(key, value);
        },
        removeItem(key) {
          inner.removeItem(key);
        },
      };

      const unlockedA = await unlockEncryptedWallet(passwordA, storage);
      assert.equal(unlockedA.addressHex, walletA.addressHex);
      assert.equal(unlockedA.upgradedKdf, false);
      assert.equal(inner.getItem(REWARDS_WALLET_STORE_KEY), recordB);
      const savedB = JSON.parse(inner.getItem(REWARDS_WALLET_STORE_KEY));
      assert.equal(savedB.addressHex, walletB.addressHex);
      assert.equal(savedB.iterations, 600000);
      const unlockedB = await unlockEncryptedWallet(passwordB, inner);
      assert.equal(unlockedB.addressHex, walletB.addressHex);
      wipeWallet(unlockedA);
      wipeWallet(unlockedB);
    } finally {
      wipeWallet(walletA);
      wipeWallet(walletB);
    }
  });

  it("warns on a legacy weak-KDF unlock when the password is too short to upgrade", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    try {
      const record = await createLegacyV1Record(wallet, "short");
      storage.setItem(REWARDS_WALLET_STORE_KEY, JSON.stringify(record));
      const unlocked = await unlockEncryptedWallet("short", storage);
      assert.equal(unlocked.legacyKdf, true);
      assert.equal(unlocked.upgradedKdf, false);
      const saved = JSON.parse(storage.getItem(REWARDS_WALLET_STORE_KEY));
      assert.equal(saved.iterations, undefined);
      wipeWallet(unlocked);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("keeps the real secret key when the wallet is wiped during PBKDF2 save", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const originalSecret = new Uint8Array(wallet.secretKey);
    const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
    crypto.subtle.deriveKey = async (...args) => {
      wallet.secretKey.fill(0);
      return originalDeriveKey(...args);
    };
    try {
      await saveEncryptedWallet(wallet, "sixteen-char-pw!", storage);
      crypto.subtle.deriveKey = originalDeriveKey;
      const unlocked = await unlockEncryptedWallet("sixteen-char-pw!", storage);
      assert.equal(unlocked.addressHex, wallet.addressHex);
      assert.deepEqual(unlocked.secretKey, originalSecret);
      wipeWallet(unlocked);
    } finally {
      crypto.subtle.deriveKey = originalDeriveKey;
      originalSecret.fill(0);
      wipeWallet(wallet);
    }
  });

  it("rejects a wiped or mismatched wallet key before writing a saved record", async () => {
    const storage = createMemoryStorage();
    const wallet = createThrowawayWallet();
    const other = createThrowawayWallet();
    try {
      wallet.secretKey.fill(0);
      await assert.rejects(
        () => saveEncryptedWallet(wallet, "sixteen-char-pw!", storage),
        (err) => err.code === "bad_wallet_key",
      );
      assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), null);

      const live = createThrowawayWallet();
      try {
        live.publicKey = other.publicKey;
        live.publicKeyHex = other.publicKeyHex;
        live.address = other.address;
        live.addressHex = other.addressHex;
        await assert.rejects(
          () => saveEncryptedWallet(live, "sixteen-char-pw!", storage),
          (err) => err.code === "bad_wallet_key",
        );
        assert.equal(storage.getItem(REWARDS_WALLET_STORE_KEY), null);
      } finally {
        wipeWallet(live);
      }
    } finally {
      wipeWallet(wallet);
      wipeWallet(other);
    }
  });
});
