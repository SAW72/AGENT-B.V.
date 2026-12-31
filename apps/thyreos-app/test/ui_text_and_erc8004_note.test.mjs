import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
} from "./browser_app_harness.mjs";
import { UNLOCK_FAILURE_LIMIT, UNLOCK_LOCKOUT_MESSAGE } from "../src/rewardsClient.mjs";

const PASSWORD = "correct-horse-battery";

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function fireInput(element) {
  for (const handler of element.listeners?.input || []) handler({ type: "input", target: element });
}

async function signIn(app) {
  const d = app.document;
  await d.getElementById("rewards-sign-in").click();
  await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));
}

describe("small text changes", () => {
  it("shows Signing in... while sign-in waits and replaces it on success", async () => {
    const chain = createChainMock({ rewardsEnabled: true });
    const gate = deferred();
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (String(url) === "/api/rewards/challenges") await gate.promise;
      return original(url, init);
    };
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      await waitFor(() => d.getElementById("rewards-panel").hidden === false);
      const pending = d.getElementById("rewards-sign-in").click();
      await waitFor(() => d.getElementById("status").textContent === "Signing in...");
      assert.equal(d.getElementById("status").textContent, "Signing in...");
      gate.resolve();
      await pending;
      await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));
      assert.doesNotMatch(d.getElementById("status").textContent, /Signing in/);
    } finally {
      gate.resolve();
      await app.cleanup();
    }
  });

  it("clears Signing in... when sign-in fails", async () => {
    const chain = createChainMock({ rewardsEnabled: true });
    const original = chain.fetchImpl;
    chain.fetchImpl = async (url, init = {}) => {
      if (String(url) === "/api/rewards/challenges") throw new TypeError("network down");
      return original(url, init);
    };
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage(), chain });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      await waitFor(() => d.getElementById("rewards-panel").hidden === false);
      await d.getElementById("rewards-sign-in").click();
      await waitFor(() => d.getElementById("error").hidden === false);
      assert.equal(d.getElementById("status").textContent, "");
      assert.equal(d.getElementById("rewards-sign-in").disabled, false);
    } finally {
      await app.cleanup();
    }
  });

  it("clears an earlier error once the wallet saves", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = "short";
      await d.getElementById("save-wallet").click();
      await waitFor(() => d.getElementById("error").hidden === false);
      assert.match(d.getElementById("error").textContent, /at least 12 characters/);
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      assert.equal(d.getElementById("error").hidden, true);
      assert.equal(d.getElementById("error").textContent, "");
    } finally {
      await app.cleanup();
    }
  });

  it("says the wallet is locked right away on the fifth wrong password, and still refuses the correct one during the lock", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("save-wallet").click();
      await waitFor(() => /Wallet saved encrypted/.test(d.getElementById("status").textContent));
      assert.equal(UNLOCK_FAILURE_LIMIT, 5);
      for (let i = 1; i <= UNLOCK_FAILURE_LIMIT; i += 1) {
        d.getElementById("wallet-password").value = "wrong-password-" + i;
        await d.getElementById("unlock-wallet").click();
        await waitFor(() => d.getElementById("error").hidden === false && d.getElementById("error").textContent);
        if (i < UNLOCK_FAILURE_LIMIT) {
          assert.match(d.getElementById("error").textContent, /did not unlock/, "attempt " + i);
        } else {
          assert.equal(d.getElementById("error").textContent, UNLOCK_LOCKOUT_MESSAGE, "fifth wrong password");
        }
      }
      d.getElementById("wallet-password").value = PASSWORD;
      await d.getElementById("unlock-wallet").click();
      await waitFor(() => d.getElementById("error").textContent === UNLOCK_LOCKOUT_MESSAGE);
      assert.equal(d.getElementById("error").textContent, UNLOCK_LOCKOUT_MESSAGE);
      assert.equal(d.getElementById("wallet-address").textContent.length > 0, true);
    } finally {
      await app.cleanup();
    }
  });
});

describe("ERC-8004 notice for rewarded stamps", () => {
  const note = (d) => d.getElementById("erc8004-rewards-note");

  it("shows only when signed in to rewards and an ERC-8004 field is filled, and updates live", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      assert.equal(note(d).textContent, "Rewarded stamps don't include this link yet.");
      assert.equal(note(d).hidden, true);
      d.getElementById("erc8004-agent-id").value = "1";
      fireInput(d.getElementById("erc8004-agent-id"));
      assert.equal(note(d).hidden, true, "not signed in");

      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      await waitFor(() => d.getElementById("rewards-panel").hidden === false);
      await signIn(app);
      assert.equal(note(d).hidden, false, "signed in with agent id filled");

      d.getElementById("erc8004-agent-id").value = "";
      fireInput(d.getElementById("erc8004-agent-id"));
      assert.equal(note(d).hidden, true, "field cleared");

      d.getElementById("erc8004-registry").value = "0x1111111111111111111111111111111111111111";
      fireInput(d.getElementById("erc8004-registry"));
      assert.equal(note(d).hidden, false, "registry filled");
    } finally {
      await app.cleanup();
    }
  });

  it("stays hidden with rewards off even when the field is filled", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      d.getElementById("erc8004-agent-id").value = "1";
      fireInput(d.getElementById("erc8004-agent-id"));
      assert.equal(note(d).hidden, true);
    } finally {
      await app.cleanup();
    }
  });

  it("SL-2: a repeat faucet click says the address already got its drip and does not offer a retry", async () => {
    const chain = createChainMock();
    const app = await loadBrowserApp({ rewardsEnabled: false, sessionStorage: createMemoryStorage(), chain });
    const d = app.document;
    const drip = "This address already received a drip. One drip is allowed every 24 hours.";
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      await d.getElementById("faucet").click();
      await waitFor(() => /Test tokens arrived/.test(d.getElementById("status").textContent), 5000);
      const funded = d.getElementById("balance").textContent;
      const original = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url) === "/api/faucet/drip") {
          return new Response(JSON.stringify({ ok: false, error: "rate", message: drip }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return original(url, init);
      };
      try {
        await d.getElementById("faucet").click();
        await waitFor(() => d.getElementById("error").hidden === false);
        assert.equal(d.getElementById("error").textContent, drip);
        assert.equal(d.getElementById("status").textContent, drip);
        assert.doesNotMatch(d.getElementById("status").textContent, /retry/i);
        assert.equal(d.getElementById("balance").textContent, funded);
      } finally {
        globalThis.fetch = original;
      }
    } finally {
      await app.cleanup();
    }
  });

  it("hides when the signed-in wallet is replaced, which ends the rewards session", async () => {
    const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage: createMemoryStorage() });
    const d = app.document;
    try {
      await d.getElementById("create-wallet").click();
      await waitFor(() => d.getElementById("wallet-address").textContent);
      await waitFor(() => d.getElementById("rewards-panel").hidden === false);
      await signIn(app);
      d.getElementById("erc8004-agent-id").value = "7";
      fireInput(d.getElementById("erc8004-agent-id"));
      assert.equal(note(d).hidden, false);
      await d.getElementById("create-wallet").click();
      await waitFor(() => note(d).hidden === true, 3000);
      assert.equal(note(d).hidden, true);
    } finally {
      await app.cleanup();
    }
  });
});
