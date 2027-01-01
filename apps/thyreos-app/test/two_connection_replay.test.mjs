import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import { createThyreosRelayHandler } from "../shared/thyreos-client/relay.mjs";
import {
  createThrowawayWallet,
  signHandshake,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";

function connectTcpFactory(port) {
  return () => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const opened = new Promise((resolve, reject) => {
      socket.once("connect", () => resolve({ remoteAddress: `127.0.0.1:${port}` }));
      socket.once("error", reject);
    });
    const readable = new ReadableStream({
      start(controller) {
        socket.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk)));
        socket.on("end", () => {
          try {
            controller.close();
          } catch {
            // Stream may already be closed.
          }
        });
        socket.on("error", (err) => controller.error(err));
      },
      cancel() {
        socket.destroy();
      },
    });
    const writable = new WritableStream({
      write(chunk) {
        return new Promise((resolve, reject) => {
          socket.write(Buffer.from(chunk), (err) => (err ? reject(err) : resolve()));
        });
      },
      close() {
        socket.end();
      },
      abort() {
        socket.destroy();
      },
    });
    return {
      readable,
      writable,
      opened,
      close: async () => {
        socket.end();
      },
    };
  };
}

function startConnectionBoundNode() {
  const server = net.createServer((socket) => {
    let buffer = "";
    let challenge = null;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        if (line === "CHAIN") {
          socket.write(`CHAIN ${PINNED_CHAIN_ID}\n`);
          continue;
        }
        if (line === "CHALLENGE") {
          challenge = randomBytes(32).toString("hex");
          socket.write(`CHALLENGE ${challenge}\n`);
          continue;
        }
        if (line.startsWith("AUTH ")) {
          const nonce = line.trim().split(/\s+/).at(-1);
          if (!challenge || nonce !== challenge) {
            socket.write("REJECT replay\n");
            continue;
          }
          challenge = null;
          socket.write("ADMIT sess1 tok1\n");
          continue;
        }
        socket.write("ERR unknown\n");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function startRelayServer({ connectTcp }) {
  const handle = createThyreosRelayHandler({ connectTcp });
  const server = http.createServer(async (req, res) => {
    const url = `http://127.0.0.1${req.url}`;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request(url, {
      method: req.method,
      headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const response = await handle(request, {});
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

describe("old two-connection relay flow against a connection-bound node", () => {
  it("refuses GET challenge and POST anchor without opening a node connection", async () => {
    let tcpCalls = 0;
    const handle = createThyreosRelayHandler({
      connectTcp: async () => {
        tcpCalls += 1;
        throw new Error("tcp should not run for disabled challenge or anchor routes");
      },
    });
    const wallet = createThrowawayWallet();
    try {
      const challengeResp = await handle(
        new Request("https://relay.test/api/thyreos/challenge"),
        {},
      );
      const challengeBody = await challengeResp.json();
      assert.equal(challengeResp.status, 400);
      assert.equal(challengeBody.ok, false);
      assert.equal(challengeBody.code, "session_required");
      assert.equal(challengeBody.challenge, undefined);
      assert.equal(tcpCalls, 0);

      const handshake = signHandshake({
        wallet,
        chainIdHex: PINNED_CHAIN_ID,
        challengeNonce: "44".repeat(32),
      });
      const anchorResp = await handle(
        new Request("https://relay.test/api/thyreos/anchor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            publicKey: wallet.publicKeyHex,
            handshakeSignature: handshake.signatureHex,
            challengeNonce: "44".repeat(32),
            commitment: "55".repeat(32),
            anchorSignature: "33".repeat(4627),
            nonce: 0,
          }),
        }),
        {},
      );
      const anchorBody = await anchorResp.json();
      assert.equal(anchorResp.status, 400);
      assert.equal(anchorBody.ok, false);
      assert.equal(anchorBody.code, "session_required");
      assert.equal(tcpCalls, 0);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("still refuses the split-connection HTTP flow when a node is listening", async () => {
    const node = await startConnectionBoundNode();
    let tcpCalls = 0;
    const innerConnect = connectTcpFactory(node.port);
    const relay = await startRelayServer({
      connectTcp: (...args) => {
        tcpCalls += 1;
        return innerConnect(...args);
      },
    });
    const wallet = createThrowawayWallet();
    try {
      const challengeResp = await fetch(`http://127.0.0.1:${relay.port}/api/thyreos/challenge`);
      const challengeBody = await challengeResp.json();
      assert.equal(challengeResp.status, 400);
      assert.equal(challengeBody.ok, false);
      assert.equal(challengeBody.code, "session_required");
      assert.equal(challengeBody.challenge, undefined);
      const handshake = signHandshake({
        wallet,
        chainIdHex: PINNED_CHAIN_ID,
        challengeNonce: "44".repeat(32),
      });
      const anchorResp = await fetch(`http://127.0.0.1:${relay.port}/api/thyreos/anchor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKeyHex,
          handshakeSignature: handshake.signatureHex,
          challengeNonce: "44".repeat(32),
          commitment: "55".repeat(32),
          anchorSignature: "33".repeat(4627),
          nonce: 0,
        }),
      });
      const anchorBody = await anchorResp.json();
      assert.equal(anchorResp.status, 400);
      assert.equal(anchorBody.ok, false);
      assert.equal(anchorBody.code, "session_required");
      assert.equal(tcpCalls, 0);
    } finally {
      wipeWallet(wallet);
      relay.server.close();
      node.server.close();
    }
  });
});
