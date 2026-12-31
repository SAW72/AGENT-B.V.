import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  createMemoryStorage,
  createChainMock,
  waitFor,
  loadBrowserApp,
  readHistory,
} from "./browser_app_harness.mjs";
import { handleRewardsRequest } from "../src/rewardsRelay.mjs";

const OFFLINE = "Can't reach the rewards service right now. Try again in a minute.";

describe("browser app recovery from rewards timeouts", () => {
  for (const mode of ["never", "stall"]) {
    for (const stage of ["reserve", "report"]) {
      it("anchors once when " + stage + " meets a server that " + (mode === "never" ? "never replies" : "stalls mid-body"), async () => {
        const sockets = new Set();
        const responses = [];
        let service = true;
        const server = http.createServer((req, res) => {
          req.resume();
          responses.push({ res, mode });
          if (mode === "stall") {
            res.writeHead(200, { "content-type": "application/json" });
            res.write('{"actionId":');
          }
        });
        server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const env = {
          REWARDS_ENABLED: "true",
          REWARDS_API_BASE: "http://127.0.0.1:" + server.address().port,
          REWARDS_ALLOW_LOCALHOST_HTTP: "true",
          REWARDS_APP_SECRET: "local-test-secret",
        };

        const realFetch = globalThis.fetch;
        const chain = createChainMock({ rewardsEnabled: true });
        const original = chain.fetchImpl;
        let faults = true;
        const target = stage === "reserve"
          ? "/api/rewards/actions"
          : "/api/rewards/actions/act_000001/submission";
        chain.fetchImpl = async (url, init = {}) => {
          if (faults && String(url) === target && service) {
            return handleRewardsRequest(
              new Request("http://localhost" + url, { ...init, signal: undefined }),
              env,
              realFetch,
              { timeoutMs: 100 },
            );
          }
          return original(url, init);
        };
        const sessionStorage = createMemoryStorage();
        const app = await loadBrowserApp({ rewardsEnabled: true, sessionStorage, chain });
        const d = app.document;
        try {
          await d.getElementById("create-wallet").click();
          await waitFor(() => d.getElementById("wallet-address").textContent);
          await waitFor(() => !d.getElementById("rewards-panel").hidden);
          await d.getElementById("rewards-sign-in").click();
          await waitFor(() => /Rewards session is active/.test(d.getElementById("status").textContent));
          d.getElementById("bot-id").value = "timeout-bot";
          d.getElementById("fingerprint").value = "77".repeat(32);
          await d.getElementById("anchor").click();
          await waitFor(() => d.getElementById("receipt-tx").textContent);
          assert.equal(chain.txs.size, 1);
          assert.equal(readHistory(sessionStorage).length, 1);
          assert.equal(d.getElementById("anchor-progress").textContent, "Anchor included.");
          assert.equal(d.getElementById("anchor").disabled, false);
          const message = d.getElementById("rewards-state").textContent;
          // Lost replies now have their own texts.
          if (stage === "reserve") assert.equal(message, "This stamp was saved without a reward. Anchor a different stamp to earn a reward.");
          else assert.equal(message, "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.");

          // A late successful response must not turn the stamp into a rewarded one.
          const reserved = chain.getReserved();
          for (const { res } of responses) {
            if (!res.destroyed) {
              try {
                if (!res.headersSent) res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify(reserved || { actionId: "late", status: "pending" }));
              } catch {}
            }
          }
          await new Promise((r) => setTimeout(r, 50));
          assert.equal(d.getElementById("rewards-state").textContent, message);
          assert.equal(chain.txs.size, 1);
          faults = false;
        } finally {
          service = false;
          for (const s of sockets) s.destroy();
          await new Promise((r) => server.close(r));
          await app.cleanup();
        }
      });
    }
  }
});
