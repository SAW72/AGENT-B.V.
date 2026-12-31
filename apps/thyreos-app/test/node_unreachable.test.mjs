import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import { createThyreosClient } from "../shared/thyreos-client/client.mjs";
import { createThrowawayWallet } from "../shared/thyreos-client/wallet.mjs";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

describe("node connection failure wording", () => {
  it("marks a relay result that reports the node failed", async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "result", ok: false, error: "connect ECONNREFUSED", code: "node_unreachable" }));
    });
    const port = await listen(server);
    try {
      const client = createThyreosClient({ relayBase: "http://127.0.0.1:" + port });
      const wallet = createThrowawayWallet();
      await assert.rejects(
        () => client.submitZeroAmountAnchor({ wallet, commitmentHex: "11".repeat(32) }),
        (err) => {
          assert.equal(err.message, "Session did not start with a challenge.");
          assert.equal(err.connectionFailed, true);
          return true;
        },
      );
    } finally {
      wss.close();
      server.close();
    }
  });

  it("does not mark a bad challenge as a connection failure", async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "hello", chainId: "00".repeat(32) }));
    });
    const port = await listen(server);
    try {
      const client = createThyreosClient({ relayBase: "http://127.0.0.1:" + port });
      const wallet = createThrowawayWallet();
      await assert.rejects(
        () => client.submitZeroAmountAnchor({ wallet, commitmentHex: "11".repeat(32) }),
        (err) => {
          assert.equal(err.message, "Session did not start with a challenge.");
          assert.notEqual(err.connectionFailed, true);
          return true;
        },
      );
    } finally {
      wss.close();
      server.close();
    }
  });

  it("closed local port does not claim a bad challenge", async () => {
    const client = createThyreosClient({ relayBase: "http://127.0.0.1:1" });
    const wallet = createThrowawayWallet();
    await assert.rejects(
      () => client.submitZeroAmountAnchor({ wallet, commitmentHex: "11".repeat(32) }),
      (err) => {
        assert.notEqual(err.message, "Session did not start with a challenge.");
        return true;
      },
    );
  });
  for (const [code, message] of [
    ["session_limit", "Too many open sessions. Try again later."],
    ["bad_request", "The relay refused this request."],
  ]) {
    it("keeps the relay message for " + code + " and does not call it a node connection failure", async () => {
      const server = http.createServer();
      const wss = new WebSocketServer({ server });
      wss.on("connection", (ws) => {
        ws.send(JSON.stringify({ type: "result", ok: false, error: message, code }));
      });
      const port = await listen(server);
      try {
        const client = createThyreosClient({ relayBase: "http://127.0.0.1:" + port });
        await assert.rejects(
          () => client.submitZeroAmountAnchor({ wallet: createThrowawayWallet(), commitmentHex: "11".repeat(32) }),
          (err) => {
            assert.equal(err.message, message);
            assert.notEqual(err.connectionFailed, true);
            assert.notEqual(err.nodeConnectionFailed, true);
            assert.equal(err.sendState, "not_sent");
            return true;
          },
        );
      } finally {
        wss.close();
        server.close();
      }
    });
  }

});
