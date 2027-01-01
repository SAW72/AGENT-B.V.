import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  waitFor,
  loadBrowserApp,
} from "./browser_app_harness.mjs";

const PASSWORD = "sixteen-char-pw!";

describe("wallet password field clearing", () => {
  it("keeps autocomplete=new-password and clears the password after save success and failure", async () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    assert.match(html, /<input id="wallet-password" type="password" autocomplete="new-password"/);
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = "short";
      await d.getElementById("save-wallet").click();
      await waitFor(() => d.getElementById("error").hidden === false);
      assert.equal(d.getElementById("wallet-password").value, "");
      assert.equal(d.getElementById("status").textContent.includes("short"), false);
      assert.equal(d.getElementById("error").textContent.includes("short"), false);

      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-password").value, "");
      assert.equal(d.getElementById("status").textContent.includes(PASSWORD), false);
      assert.equal(String(localStorage.getItem("thyreos-abv-rewards-wallet") || "").includes(PASSWORD), false);
    } finally {
      await app.cleanup();
    }
  });

  it("clears the password after unlock success, wrong password, lockout, and cancelled overwrite", async () => {
    const localStorage = createMemoryStorage();
    const app = await loadBrowserApp({
      rewardsEnabled: false,
      sessionStorage: createMemoryStorage(),
      localStorage,
    });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));

      d.getElementById("wallet-password").value = "wrong-password-xx";
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => /did not unlock/.test(d.getElementById("error").textContent));
      assert.equal(d.getElementById("wallet-password").value, "");
      assert.equal(d.getElementById("error").textContent.includes("wrong-password-xx"), false);

      for (let i = 0; i < 4; i += 1) {
        d.getElementById("wallet-password").value = "wrong-password-xx";
        await d.getElementById("unlock-wallet").click();
        await waitFor(() => d.getElementById("error").hidden === false);
      }
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => /Too many unlock attempts/.test(d.getElementById("error").textContent));
      assert.equal(d.getElementById("wallet-password").value, "");

      const stored = localStorage.getItem("thyreos-abv-rewards-unlock-throttle");
      localStorage.setItem(
        "thyreos-abv-rewards-unlock-throttle",
        JSON.stringify({ ...JSON.parse(stored), lockedUntil: Date.now() - 1 }),
      );
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => /Saved wallet unlocked/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-password").value, "");
      assert.equal(d.getElementById("status").textContent.includes(PASSWORD), false);

      d.getElementById("wallet-password").value = PASSWORD;
      globalThis.confirm = () => false;
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Save cancelled/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("wallet-password").value, "");
    } finally {
      await app.cleanup();
    }
  });
});
