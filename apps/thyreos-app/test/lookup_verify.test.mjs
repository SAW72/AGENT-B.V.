import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { BLOCK_CONTEXT, PINNED_CHAIN_ID } from "../shared/thyreos-client/version.mjs";
import {
  attachThyreosSessionWebSocket,
  createThyreosRelayHandler,
  isThyreosSessionUpgrade,
} from "../shared/thyreos-client/relay.mjs";
import { createThyreosClient } from "../shared/thyreos-client/client.mjs";
import {
  buildAnchorMessage,
  buildTransferMessage,
  bytesToHex,
  computeAnchorTxId,
  computeTransferTxId,
  createThrowawayWallet,
  deriveThyreosAddress,
  hexToBytes,
  verifyBlockLine,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";
import {
  buildAgentBvStamp,
  encodeStampBody,
  stampCommitmentHex,
} from "../src/agentBvStamp.mjs";
import { verifyStampLookup } from "../src/stamp.mjs";

const textEncoder = new TextEncoder();

function u64le(value) {
  const out = new Uint8Array(8);
  let n = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function u32le(value) {
  const out = new Uint8Array(4);
  out[0] = value & 0xff;
  out[1] = (value >> 8) & 0xff;
  out[2] = (value >> 16) & 0xff;
  out[3] = (value >> 24) & 0xff;
  return out;
}

function u128le(value) {
  const out = new Uint8Array(16);
  let n = BigInt(value);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function signedBlockLine(wallet, height = 7) {
  const parent = "11".repeat(32);
  const timestampMs = 1_700_000_000_000;
  const bits = 1;
  const txRoot = "22".repeat(32);
  const stateRoot = "33".repeat(32);
  const producer = wallet.addressHex;
  const header = new Uint8Array(32 + 8 + 32 + 8 + 8 + 4 + 32 + 32 + 32);
  let offset = 0;
  header.set(hexToBytes(PINNED_CHAIN_ID), offset);
  offset += 32;
  header.set(u64le(height), offset);
  offset += 8;
  header.set(hexToBytes(parent), offset);
  offset += 32;
  header.set(u64le(timestampMs), offset);
  offset += 8;
  header.set(u64le(0), offset);
  offset += 8;
  header.set(u32le(bits), offset);
  offset += 4;
  header.set(hexToBytes(txRoot), offset);
  offset += 32;
  header.set(hexToBytes(stateRoot), offset);
  offset += 32;
  header.set(hexToBytes(producer), offset);
  const signature = ml_dsa87.sign(header, wallet.secretKey, {
    context: textEncoder.encode(BLOCK_CONTEXT),
  });
  return `BLOCK ${height} ${parent} ${timestampMs} 9 ${bits} ${txRoot} ${stateRoot} ${producer} 0 0 ${wallet.publicKeyHex} ${bytesToHex(signature)}`;
}

function frameReply(blockLine) {
  let total = 0;
  let header = "";
  for (let i = 0; i < 4; i += 1) {
    header = `FRAME 2 ${total}`;
    total = header.length + 1 + blockLine.length + 1;
  }
  header = `FRAME 2 ${total}`;
  return `${header}\n${blockLine}`;
}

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

function startNode({ blockLine }) {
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
        if (line.startsWith("BLOCKAT ")) {
          socket.write(`${frameReply(blockLine)}\n`);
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
          const to = parts[1];
          const amount = parts[2];
          const nonce = Number(parts[3]);
          const publicKey = parts[5];
          const sender = deriveThyreosAddress(hexToBytes(publicKey));
          if (amount === "0") {
            const message = buildAnchorMessage({
              chainIdHex: PINNED_CHAIN_ID,
              senderAddress: sender,
              commitment: to,
              nonce,
            });
            socket.write(`OK ${bytesToHex(computeAnchorTxId(message))}\n`);
          } else {
            const message = buildTransferMessage({
              chainIdHex: PINNED_CHAIN_ID,
              fromAddress: sender,
              toAddress: to,
              amount,
              nonce,
            });
            socket.write(`OK ${bytesToHex(computeTransferTxId(message))}\n`);
          }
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

function heightFetch(relayPort) {
  return async (url, init) => {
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
    return fetch(href.startsWith("http") ? href : `http://127.0.0.1:${relayPort}${href}`, init);
  };
}

function anchorPayload({ sender, commitment, amount = 0n, nonce = 0n, chainId = PINNED_CHAIN_ID }) {
  const bytes = new Uint8Array(120);
  bytes.set(hexToBytes(chainId), 0);
  bytes.set(hexToBytes(sender), 32);
  bytes.set(hexToBytes(commitment), 64);
  bytes.set(u128le(amount), 96);
  bytes.set(u64le(nonce), 112);
  return bytesToHex(bytes);
}

describe("offline lookup and shared client coverage", () => {
  it("verifies a signed BLOCK line and rejects a tampered line", () => {
    const wallet = createThrowawayWallet();
    try {
      const line = signedBlockLine(wallet, 7);
      assert.equal(verifyBlockLine(line, PINNED_CHAIN_ID), true);
      const tampered = line.replace("BLOCK 7", "BLOCK 8");
      assert.equal(verifyBlockLine(tampered, PINNED_CHAIN_ID), false);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("reads a block through getBlock and /api/thyreos/block/<height>", async () => {
    const wallet = createThrowawayWallet();
    const blockLine = signedBlockLine(wallet, 7);
    const node = await startNode({ blockLine });
    const connectTcp = connectTcpFactory(node.port);
    const relay = await startRelayServer({ connectTcp });
    try {
      const direct = await relay.handle(
        new Request(`http://127.0.0.1:${relay.port}/api/thyreos/block/7`),
        {},
      );
      assert.equal(direct.status, 200);
      const body = await direct.json();
      assert.equal(body.ok, true);
      assert.equal(body.height, 7);
      assert.equal(body.block, blockLine);
      assert.equal(verifyBlockLine(body.block, PINNED_CHAIN_ID), true);

      const client = createThyreosClient({
        apiBase: `http://127.0.0.1:${relay.port}`,
        relayBase: `http://127.0.0.1:${relay.port}`,
        fetchImpl: heightFetch(relay.port),
      });
      const block = await client.getBlock(7);
      assert.equal(block.block, blockLine);
    } finally {
      wipeWallet(wallet);
      relay.server.close();
      node.server.close();
    }
  });

  it("submits a transfer on the held session and checks the local tx id", async () => {
    const wallet = createThrowawayWallet();
    const recipient = createThrowawayWallet();
    const node = await startNode({ blockLine: signedBlockLine(wallet, 7) });
    const relay = await startRelayServer({ connectTcp: connectTcpFactory(node.port) });
    try {
      const client = createThyreosClient({
        apiBase: `http://127.0.0.1:${relay.port}`,
        relayBase: `http://127.0.0.1:${relay.port}`,
        fetchImpl: heightFetch(relay.port),
      });
      const submitted = await client.submitTransfer({
        wallet,
        toHex: recipient.addressHex,
        amount: "5",
        nonce: 0,
      });
      assert.equal(submitted.ok, true);
      assert.equal(submitted.tx, submitted.localTxId);
      assert.equal(submitted.amount, "5");
    } finally {
      wipeWallet(wallet);
      wipeWallet(recipient);
      relay.server.close();
      node.server.close();
    }
  });

  it("requires a zero-amount pinned-chain anchor whose sender and tx id match", () => {
    const wallet = createThrowawayWallet();
    try {
      const built = buildAgentBvStamp({
        botId: "lookup-bot",
        fingerprint: "11".repeat(32),
        sourceChainId: 84532,
        attestorHex: wallet.addressHex,
        issuedAt: 1_700_000_000,
        expiresAt: 1_700_086_400,
        sequence: 1,
        allowlistEpoch: 1,
        denied: 0,
      });
      const commitment = stampCommitmentHex(encodeStampBody(built.stamp));
      const message = buildAnchorMessage({
        chainIdHex: PINNED_CHAIN_ID,
        senderAddress: wallet.addressHex,
        commitment,
        nonce: 0,
      });
      const txId = bytesToHex(computeAnchorTxId(message));
      const preimage = {
        botId: "lookup-bot",
        fingerprint: "11".repeat(32),
        sourceChainId: 84532,
        attestorHex: wallet.addressHex,
        issuedAt: 1_700_000_000,
        expiresAt: 1_700_086_400,
        sequence: 1,
        allowlistEpoch: 1,
        denied: 0,
        thyreosChainId: PINNED_CHAIN_ID,
      };
      const good = verifyStampLookup({
        requestedHash: txId,
        tx: {
          tx: txId,
          included: true,
          payload: anchorPayload({ sender: wallet.addressHex, commitment }),
        },
        preimage,
      });
      assert.equal(good.match, true);

      const nonzero = verifyStampLookup({
        requestedHash: txId,
        tx: {
          tx: txId,
          included: true,
          payload: anchorPayload({ sender: wallet.addressHex, commitment, amount: 1n }),
        },
        preimage,
      });
      assert.equal(nonzero.match, false);
      assert.match(nonzero.error, /zero-amount/);

      const other = createThrowawayWallet();
      const wrongSender = verifyStampLookup({
        requestedHash: txId,
        tx: {
          tx: txId,
          included: true,
          payload: anchorPayload({ sender: other.addressHex, commitment }),
        },
        preimage,
      });
      wipeWallet(other);
      assert.equal(wrongSender.match, false);
      assert.match(wrongSender.error, /attestor/);

      const wrongChain = verifyStampLookup({
        requestedHash: txId,
        tx: {
          tx: txId,
          included: true,
          payload: anchorPayload({
            sender: wallet.addressHex,
            commitment,
            chainId: "11".repeat(32),
          }),
        },
        preimage,
      });
      assert.equal(wrongChain.match, false);
      assert.match(wrongChain.error, /chain id/);

      const wrongHash = verifyStampLookup({
        requestedHash: "ab".repeat(32),
        tx: {
          tx: "ab".repeat(32),
          included: true,
          payload: anchorPayload({ sender: wallet.addressHex, commitment }),
        },
        preimage,
      });
      assert.equal(wrongHash.match, false);
      assert.match(wrongHash.error, /transaction id/);
    } finally {
      wipeWallet(wallet);
    }
  });

  it("ABV-F1: lookup of a live unknown hash says not found now", () => {
    const hash = "ab".repeat(32);
    const missing = verifyStampLookup({
      requestedHash: hash,
      tx: {
        tx: hash,
        confirmations: 0,
        height: 7,
        included: false,
        label: "probabilistic pending",
      },
      preimage: { botId: "lookup-bot", fingerprint: "11".repeat(32) },
    });
    assert.equal(missing.match, false);
    assert.equal(
      missing.error,
      "Not found now: that transaction is not found on the testnet right now. An older hash can read this way after it leaves the index.",
    );
    assert.doesNotMatch(missing.error, /not included/);
  });
});
