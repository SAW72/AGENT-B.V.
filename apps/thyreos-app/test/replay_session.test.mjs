import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import { PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import {
  attachThyreosSessionWebSocket,
  createThyreosRelayHandler,
  isThyreosSessionUpgrade,
} from "../shared/thyreos-client/relay.mjs";
import { createThyreosClient } from "../shared/thyreos-client/client.mjs";
import {
  buildAnchorMessage,
  bytesToHex,
  computeAnchorTxId,
  createThrowawayWallet,
  deriveThyreosAddress,
  hexToBytes,
  signHandshake,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";

function connectTcpFactory(port) {
  return (address) => {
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
    void address;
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
        if (line.startsWith("SUBMIT ")) {
          const parts = line.trim().split(/\s+/);
          const commitment = parts[1];
          const nonce = Number(parts[3]);
          const publicKey = parts[5];
          const sender = deriveThyreosAddress(hexToBytes(publicKey));
          const message = buildAnchorMessage({
            chainIdHex: PINNED_CHAIN_ID,
            senderAddress: sender,
            commitment,
            nonce,
          });
          socket.write(`OK ${bytesToHex(computeAnchorTxId(message))}\n`);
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

function acceptKey(key) {
  return createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
}

function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const second = buffer[offset + 1];
    const masked = Boolean(second & 0x80);
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    }
    const maskLen = masked ? 4 : 0;
    if (offset + header + maskLen + length > buffer.length) break;
    let payload = buffer.subarray(offset + header + maskLen, offset + header + maskLen + length);
    if (masked) {
      const mask = buffer.subarray(offset + header, offset + header + 4);
      payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
    }
    if (opcode === 1) messages.push(payload.toString("utf8"));
    offset += header + maskLen + length;
  }
  return { messages, rest: buffer.subarray(offset) };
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
  server.on("upgrade", (req, socket) => {
    const url = `http://127.0.0.1${req.url}`;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    const request = new Request(url, { method: "GET", headers });
    if (!isThyreosSessionUpgrade(request)) {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
        "\r\n",
    );
    const listeners = { message: [], close: [], error: [] };
    const ws = {
      accept() {},
      send(text) {
        if (!socket.writableEnded) socket.write(encodeTextFrame(String(text)));
      },
      close() {
        if (!socket.writableEnded) socket.end();
      },
      addEventListener(type, fn) {
        listeners[type].push(fn);
      },
    };
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const decoded = decodeFrames(pending);
      pending = decoded.rest;
      for (const message of decoded.messages) {
        for (const fn of listeners.message) fn({ data: message });
      }
    });
    socket.on("close", () => {
      for (const fn of listeners.close) fn({});
    });
    attachThyreosSessionWebSocket(ws, { connectTcp });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, handle });
    });
  });
}

describe("connection-bound challenge replay regression", () => {
  it("refuses the split-connection challenge and anchor routes and accepts a held session", async () => {
    const node = await startConnectionBoundNode();
    const connectTcp = connectTcpFactory(node.port);
    const relay = await startRelayServer({ connectTcp });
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
      const oldStyle = await fetch(`http://127.0.0.1:${relay.port}/api/thyreos/anchor`, {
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
      const oldBody = await oldStyle.json();
      assert.equal(oldStyle.status, 400);
      assert.equal(oldBody.ok, false);
      assert.equal(oldBody.code, "session_required");

      const client = createThyreosClient({
        apiBase: `http://127.0.0.1:${relay.port}`,
        relayBase: `http://127.0.0.1:${relay.port}`,
        fetchImpl: async (url, init) => {
          const href = String(url);
          if (href.endsWith("/v1/height")) {
            return {
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({
                  chainId: PINNED_CHAIN_ID,
                  networkId: 19741,
                  height: 7,
                });
              },
            };
          }
          return fetch(url, init);
        },
      });
      const submitted = await client.submitZeroAmountAnchor({
        wallet,
        commitmentHex: "55".repeat(32),
        nonce: 0,
      });
      assert.equal(submitted.ok, true);
      assert.equal(submitted.tx.length, 64);
    } finally {
      wipeWallet(wallet);
      relay.server.close();
      node.server.close();
    }
  });
});
