import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  createThyreosClient,
  NetworkError,
} from "../shared/thyreos-client/client.mjs";
import * as thyreosClient from "../shared/thyreos-client/client.mjs";
import { checkTxRecovery } from "../shared/thyreos-client/txRecovery.mjs";
import { PINNED_CHAIN_ID, PINNED_NETWORK_ID } from "../shared/thyreos-client/version.mjs";
import {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
} from "./browser_app_harness.mjs";

const TX = "86d1215b5b7fedb4b87ff7334d10d8f1624488d9405c6e6ab7ffd52948b03d64";
const WALLET = "6269a60c8baea3db533a7e76d337041c971c57f63ec692e9211eb557499d725b";
const READ_FAILED = "This browser couldn't read a valid answer from the Thyreos testnet, so it can't tell whether this stamp was already anchored. This attempt sent nothing. Try again when the connection works.";

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
  };
}

function hangUntilAbort(init = {}) {
  return new Promise((_, reject) => {
    const signal = init.signal;
    if (!signal) return;
    const fail = () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

function stallBody(init = {}) {
  return {
    ok: true,
    status: 200,
    async text() {
      await hangUntilAbort(init);
      return "{}";
    },
  };
}

function within(promise, ms = 2000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Request did not time out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

afterEach(() => {
  mock.timers.reset();
});

describe("chain request timeouts", () => {
  it("uses a 15 second default that callers can override", () => {
    assert.equal(thyreosClient.DEFAULT_CHAIN_REQUEST_TIMEOUT_MS, 15000);
  });

  it("times out a chain read that never replies and aborts the fetch", async () => {
    let seenSignal = null;
    const client = createThyreosClient({
      apiBase: "https://example.test",
      requestTimeoutMs: 40,
      fetchImpl: (url, init) => {
        seenSignal = init?.signal || null;
        return hangUntilAbort(init);
      },
    });
    await assert.rejects(within(client.getNonce(WALLET)), (err) => {
      assert.equal(err instanceof NetworkError, true);
      assert.equal(err.timedOut, true);
      assert.equal(err.nodeConnectionFailed, true);
      return true;
    });
    assert.equal(seenSignal?.aborted, true);
  });

  it("times out a chain read that stalls mid-body", async () => {
    const client = createThyreosClient({
      apiBase: "https://example.test",
      requestTimeoutMs: 40,
      fetchImpl: (_url, init) => stallBody(init),
    });
    await assert.rejects(within(client.getTransaction(TX)), (err) => {
      assert.equal(err instanceof NetworkError, true);
      assert.equal(err.timedOut, true);
      return true;
    });
  });

  it("honors the 15 second default with fake timers", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const client = createThyreosClient({
      apiBase: "https://example.test",
      fetchImpl: (_url, init) => hangUntilAbort(init),
    });
    const pending = client.getHeight();
    mock.timers.tick(14999);
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false);
    mock.timers.tick(1);
    await assert.rejects(pending, (err) => err instanceof NetworkError && err.timedOut === true);
  });

  it("still returns a chain read that finishes before the timeout", async () => {
    const client = createThyreosClient({
      apiBase: "https://example.test",
      requestTimeoutMs: 200,
      fetchImpl: async () => jsonResponse({
        chainId: PINNED_CHAIN_ID,
        networkId: PINNED_NETWORK_ID,
        height: 9,
      }),
    });
    const height = await client.getHeight();
    assert.equal(height.height, 9);
  });

  it("treats a timed out transaction or nonce read as read_failed", async () => {
    const client = createThyreosClient({
      apiBase: "https://example.test",
      requestTimeoutMs: 40,
      fetchImpl: (_url, init) => hangUntilAbort(init),
    });
    const result = await within(checkTxRecovery(client, {
      wallet: WALLET,
      tx: TX,
      savedNonce: 0,
      waitedEnough: true,
    }));
    assert.equal(result.state, "read_failed");
  });
});

describe("browser recovery after a chain request timeout", { timeout: 15000 }, () => {
  it("offers no resend when a stamp recovery read times out", async () => {
    const previousTimeout = globalThis.THYREOS_CHAIN_REQUEST_TIMEOUT_MS;
    globalThis.THYREOS_CHAIN_REQUEST_TIMEOUT_MS = 40;
    const chain = createChainMock();
    const original = chain.fetchImpl;
    let hangReads = false;
    let submits = 0;
    const Base = chain.MockWebSocket;
    chain.MockWebSocket = class extends Base {
      send(text) {
        submits += 1;
        super.send(text);
      }
    };
    chain.fetchImpl = async (url, init = {}) => {
      const href = String(url);
      if (hangReads && /^\/api\/thyreos\/(tx|nonce)\//.test(href)) {
        return hangUntilAbort(init);
      }
      if (!hangReads && href.match(/^\/api\/thyreos\/tx\/([0-9a-fA-F]+)$/) && submits === 1) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return original(url, init);
    };

    const prompts = [];
    const sessionStorage = createMemoryStorage();
    const localStorage = createMemoryStorage();
    let app;
    try {
      app = await loadBrowserApp({ sessionStorage, localStorage, chain });
      const d = app.document;
      const originalConfirm = globalThis.confirm;
      globalThis.confirm = (message) => {
        prompts.push(String(message));
        return true;
      };
      try {
        await d.getElementById("create-wallet").click();
        await waitFor(() => d.getElementById("wallet-address").textContent);
        d.getElementById("bot-id").value = "timeout-stamp";
        d.getElementById("fingerprint").value = "cd".repeat(32);
        await d.getElementById("anchor").click();
        await waitFor(() => /couldn't confirm|Waiting for the transaction|not anchored|Try again/i.test(
          [d.getElementById("status").textContent, d.getElementById("anchor-progress").textContent].join("\n"),
        ) || d.getElementById("receipt-tx").textContent);
        assert.equal(submits, 1);

        hangReads = true;
        prompts.length = 0;
        await d.getElementById("anchor").click();
        await waitFor(() => d.getElementById("status").textContent === READ_FAILED, 4000);
        assert.deepEqual(prompts, []);
        assert.equal(submits, 1);
        assert.equal(d.getElementById("anchor-question").open, false);
      } finally {
        globalThis.confirm = originalConfirm;
      }
    } finally {
      if (app) await app.cleanup();
      if (previousTimeout === undefined) delete globalThis.THYREOS_CHAIN_REQUEST_TIMEOUT_MS;
      else globalThis.THYREOS_CHAIN_REQUEST_TIMEOUT_MS = previousTimeout;
    }
  });
});
