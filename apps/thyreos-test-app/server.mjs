/**
 * Loopback-only helper for the Agent BV Thyreos testnet app.
 * Browsers cannot open the TCP node, so this process proxies fixed testnet targets.
 * It never accepts a host or URL from the client.
 */

import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  TESTNET_HTTP_BASE,
  TESTNET_TCP_HOST,
  TESTNET_TCP_PORT,
} from "./shared/thyreos-client/version.mjs";

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(APP_ROOT, "public");
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4179;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function assertLoopbackHost(host) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to start: HOST must be 127.0.0.1 or ::1, got ${JSON.stringify(host)}.`,
    );
  }
  return host;
}

function isHex(value, length) {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
}

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Request body must be JSON."), { status: 400 });
  }
}

function defaultConnectTcp({ host, port, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }, () => resolve(socket));
    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error("TCP connection to the Thyreos testnet node timed out."));
    });
    socket.on("error", reject);
  });
}

function attachLineReader(socket) {
  let buffer = "";
  const pending = [];
  const onData = (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx < 0) break;
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      const waiter = pending.shift();
      if (waiter) waiter.resolve(line);
    }
  };
  const onClose = () => {
    while (pending.length) {
      pending.shift().reject(new Error("Thyreos node closed the TCP connection."));
    }
  };
  socket.on("data", onData);
  socket.on("close", onClose);
  socket.on("error", onClose);
  return {
    readLine() {
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    async command(line) {
      socket.write(`${line}\n`);
      return this.readLine();
    },
    detach() {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onClose);
    },
  };
}

async function withNode(connectTcp, fn) {
  const socket = await connectTcp({
    host: TESTNET_TCP_HOST,
    port: TESTNET_TCP_PORT,
  });
  const reader = attachLineReader(socket);
  try {
    const chainLine = await reader.command("CHAIN");
    const chainParts = String(chainLine).trim().split(/\s+/);
    if (chainParts[0] !== "CHAIN" || chainParts[1] !== PINNED_CHAIN_ID) {
      throw Object.assign(new Error("Thyreos node chain id does not match the pinned testnet."), {
        code: "chain_mismatch",
      });
    }
    return await fn(reader, chainParts[1]);
  } finally {
    reader.detach();
    socket.end();
    socket.destroy();
  }
}

async function proxyHttp(fetchImpl, url) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": "thyreos-test-app/1.0.0" },
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error("Upstream Thyreos API returned non-JSON."), { status: 502 });
  }
  return { status: response.status, body };
}

function safePublicPath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const relative = decoded === "/" ? "/index.html" : decoded;
  const resolved = path.normalize(path.join(PUBLIC_DIR, relative));
  if (!resolved.startsWith(PUBLIC_DIR)) return null;
  return resolved;
}

function serveStatic(req, res) {
  const filePath = safePublicPath(req.url || "/");
  if (!filePath) {
    sendJson(res, 400, { error: "Bad path." });
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: "Not found." });
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(data);
  });
}

export function createAppServer({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  fetchImpl = globalThis.fetch,
  connectTcp = defaultConnectTcp,
} = {}) {
  assertLoopbackHost(host);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${host}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          testnet: true,
          networkId: PINNED_NETWORK_ID,
          chainId: PINNED_CHAIN_ID,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/faucet/drip") {
        const body = await readJsonBody(req);
        const address = normalizeHex(body.address);
        if (!isHex(address, 64)) {
          sendJson(res, 400, { ok: false, error: "Address must be 64 hex characters." });
          return;
        }
        const upstream = await fetchImpl(FAUCET_DRIP_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": "thyreos-test-app/1.0.0",
          },
          body: JSON.stringify({ address }),
        });
        const text = await upstream.text();
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          sendJson(res, 502, { ok: false, error: "Faucet returned a non-JSON response." });
          return;
        }
        sendJson(res, upstream.status, parsed);
        return;
      }

      if (req.method === "GET" && pathname === "/api/thyreos/height") {
        const { status, body } = await proxyHttp(fetchImpl, `${TESTNET_HTTP_BASE}/v1/height`);
        sendJson(res, status, body);
        return;
      }

      const balanceMatch = pathname.match(/^\/api\/thyreos\/balance\/([^/]+)$/);
      if (req.method === "GET" && balanceMatch) {
        const address = normalizeHex(balanceMatch[1]);
        if (!isHex(address, 64)) {
          sendJson(res, 400, { error: "Address must be 64 hex characters." });
          return;
        }
        const { status, body } = await proxyHttp(
          fetchImpl,
          `${TESTNET_HTTP_BASE}/v1/balance/${address}`,
        );
        sendJson(res, status, body);
        return;
      }

      const nonceMatch = pathname.match(/^\/api\/thyreos\/nonce\/([^/]+)$/);
      if (req.method === "GET" && nonceMatch) {
        const address = normalizeHex(nonceMatch[1]);
        if (!isHex(address, 64)) {
          sendJson(res, 400, { error: "Address must be 64 hex characters." });
          return;
        }
        const { status, body } = await proxyHttp(
          fetchImpl,
          `${TESTNET_HTTP_BASE}/v1/nonce/${address}`,
        );
        sendJson(res, status, body);
        return;
      }

      const txMatch = pathname.match(/^\/api\/thyreos\/tx\/([^/]+)$/);
      if (req.method === "GET" && txMatch) {
        const tx = normalizeHex(txMatch[1]);
        if (!isHex(tx, 64)) {
          sendJson(res, 400, { error: "Transaction hash must be 64 hex characters." });
          return;
        }
        const { status, body } = await proxyHttp(fetchImpl, `${TESTNET_HTTP_BASE}/v1/tx/${tx}`);
        sendJson(res, status, body);
        return;
      }

      const finalityMatch = pathname.match(/^\/api\/thyreos\/finality\/([^/]+)$/);
      if (req.method === "GET" && finalityMatch) {
        const tx = normalizeHex(finalityMatch[1]);
        if (!isHex(tx, 64)) {
          sendJson(res, 400, { error: "Transaction hash must be 64 hex characters." });
          return;
        }
        const { status, body } = await proxyHttp(
          fetchImpl,
          `${TESTNET_HTTP_BASE}/v1/finality/${tx}`,
        );
        sendJson(res, status, body);
        return;
      }

      if (req.method === "GET" && pathname === "/api/thyreos/challenge") {
        const result = await withNode(connectTcp, async (reader, chainId) => {
          const line = await reader.command("CHALLENGE");
          const parts = String(line).trim().split(/\s+/);
          if (parts[0] !== "CHALLENGE" || !isHex(parts[1] || "", 64)) {
            throw new Error(`Unexpected challenge response: ${line}`);
          }
          return { challenge: parts[1], chainId };
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/thyreos/anchor") {
        const body = await readJsonBody(req);
        const publicKey = normalizeHex(body.publicKey);
        const handshakeSignature = normalizeHex(body.handshakeSignature);
        const challengeNonce = normalizeHex(body.challengeNonce);
        const commitment = normalizeHex(body.commitment);
        const anchorSignature = normalizeHex(body.anchorSignature);
        const nonce = body.nonce;
        if (!isHex(publicKey, 5184)) {
          sendJson(res, 400, { ok: false, error: "publicKey must be 5184 hex characters." });
          return;
        }
        if (!isHex(handshakeSignature, 9254)) {
          sendJson(res, 400, { ok: false, error: "handshakeSignature must be 9254 hex characters." });
          return;
        }
        if (!isHex(challengeNonce, 64)) {
          sendJson(res, 400, { ok: false, error: "challengeNonce must be 64 hex characters." });
          return;
        }
        if (!isHex(commitment, 64)) {
          sendJson(res, 400, { ok: false, error: "commitment must be 64 hex characters." });
          return;
        }
        if (!isHex(anchorSignature, 9254)) {
          sendJson(res, 400, { ok: false, error: "anchorSignature must be 9254 hex characters." });
          return;
        }
        if (!Number.isInteger(nonce) || nonce < 0) {
          sendJson(res, 400, { ok: false, error: "nonce must be an integer greater than or equal to 0." });
          return;
        }

        try {
          const result = await withNode(connectTcp, async (reader) => {
            const authLine = await reader.command(
              `AUTH ${publicKey} ${handshakeSignature} ${challengeNonce}`,
            );
            const authParts = String(authLine).trim().split(/\s+/);
            if (authParts[0] !== "ADMIT" || !authParts[1] || !authParts[2]) {
              return { ok: false, error: authLine || "AUTH was rejected." };
            }
            const sessionId = authParts[1];
            const token = authParts[2];
            const submitLine = await reader.command(
              `SUBMIT ${commitment} 0 ${nonce} ${anchorSignature} ${publicKey} ${sessionId} ${token}`,
            );
            const submitParts = String(submitLine).trim().split(/\s+/);
            if (submitParts[0] !== "OK" || !isHex(submitParts[1] || "", 64)) {
              return { ok: false, error: submitLine || "SUBMIT was rejected." };
            }
            return { ok: true, tx: submitParts[1] };
          });
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 502, { ok: false, error: err.message || "Anchor submit failed." });
        }
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        serveStatic(req, res);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed." });
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, { ok: false, error: err.message || "Server error." });
    }
  });

  server.thyreosHost = host;
  server.thyreosPort = port;
  return server;
}

function isDirectRun() {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  const host = assertLoopbackHost(process.env.HOST || DEFAULT_HOST);
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const server = createAppServer({ host, port });
  server.listen(port, host, () => {
    process.stdout.write(`Thyreos test app listening on http://${host}:${port}\n`);
  });
}
