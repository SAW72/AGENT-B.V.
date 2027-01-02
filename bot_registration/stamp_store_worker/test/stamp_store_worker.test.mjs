/**
 * Offline tests for the GET-only Agent BV stamp-store Worker.
 * Synthetic records only. No keys are generated and no network is used.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildKvLayoutFromRecords, KV_LAYOUT_KEY } from "../../src/stampStore.mjs";
import { handleRequest } from "../src/handler.mjs";
import worker from "../worker.mjs";

const NOW = Math.floor(Date.now() / 1000);

function synthRecord({ botId, fpByte, addrByte, issuedAt = NOW - 3600, denied = 0, revoked, history = [] }) {
  const fp = fpByte.repeat(32);
  const addr = addrByte.repeat(32);
  const record = {
    botId,
    fingerprintHash: fp,
    botAddress: addr,
    identityPreimage: {
      botAddress: addr,
      profileId: botId,
      erc8004AgentId: "61",
      erc8004Registry: "0x" + "80".repeat(20),
      sourceChainId: 84532,
    },
    stamp: {
      thyreosChainId: "c3".repeat(32),
      sourceChainId: 84532,
      fingerprintHash: fp,
      botId,
      denied,
      issuedAt,
      expiresAt: issuedAt + 30 * 24 * 3600,
      sequence: 1,
      allowlistEpoch: 0,
      attestor: "ee".repeat(32),
    },
    bodyHex: "00",
    history,
  };
  if (denied) record.denied = 1;
  if (revoked) record.revoked = true;
  return record;
}

function makeKv(entries) {
  const data = new Map(entries.map((e) => [e.key, e.value]));
  return {
    data,
    async get(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async put() {
      throw new Error("worker must not write");
    },
  };
}

const active = synthRecord({ botId: "preview-qa-agent", fpByte: "a1", addrByte: "b1" });
const denied = synthRecord({ botId: "synth-denied", fpByte: "a2", addrByte: "b2", denied: 1 });
const revoked = synthRecord({ botId: "synth-revoked", fpByte: "a3", addrByte: "b3", revoked: true });
const expired = synthRecord({ botId: "synth-expired", fpByte: "a4", addrByte: "b4", issuedAt: NOW - 40 * 24 * 3600 });
const listed = synthRecord({ botId: "synth-denylisted", fpByte: "a5", addrByte: "b5" });
const built = buildKvLayoutFromRecords([active, denied, revoked, expired, listed], ["a5".repeat(32)]);
const generation = built.layout.generation;

function env(extra = {}) {
  return { AGENTBV_STAMP_STORE: makeKv(built.entries), ...extra };
}

function req(path, method = "GET", headers = {}) {
  return new Request(`https://stamp.test${path}`, { method, headers });
}

async function call(path, method = "GET", e = env(), headers = {}) {
  const res = await handleRequest(req(path, method, headers), e);
  const text = method === "HEAD" ? "" : await res.text();
  return { res, body: text ? JSON.parse(text) : null };
}

describe("attestor verify key endpoint", () => {
  it("returns 503 not_provisioned when ATTESTOR_VK_B64 is unset", async () => {
    const { res, body } = await call("/.well-known/agentbv-attestor.json");
    assert.equal(res.status, 503);
    assert.deepEqual(body, { error: "not_provisioned" });
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  });

  it("returns 503 when the key does not decode to exactly 2592 bytes", async () => {
    for (const bad of [
      Buffer.alloc(2591, 7).toString("base64"),
      Buffer.alloc(2593, 7).toString("base64"),
      Buffer.alloc(32, 7).toString("base64"),
      "not base64!!",
      "",
      Buffer.alloc(2592, 251).toString("base64url").replace(/^/, "") + "",
    ]) {
      const { res, body } = await call("/.well-known/agentbv-attestor.json", "GET", env({ ATTESTOR_VK_B64: bad }));
      assert.equal(res.status, 503, `expected 503 for ${bad.slice(0, 12)}`);
      assert.deepEqual(body, { error: "not_provisioned" });
    }
  });

  it("publishes a valid 2592-byte public key with version, key id, algorithm and encoding", async () => {
    const bytes = Buffer.alloc(2592);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31) % 256;
    const b64 = bytes.toString("base64");
    assert.equal(b64.length, 3456);
    const { res, body } = await call("/.well-known/agentbv-attestor.json", "GET", env({ ATTESTOR_VK_B64: b64 }));
    assert.equal(res.status, 200);
    assert.equal(body.version, 1);
    assert.equal(body.algorithm, "ML-DSA-87");
    assert.equal(body.encoding, "base64");
    assert.equal(body.publicKey, b64);
    assert.equal(body.keyId, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(res.headers.get("ETag"), '"' + createHash("sha256").update(JSON.stringify(body)).digest("hex") + '"');
  });
});

describe("GET routes", () => {
  it("exports version, records and denylist", async () => {
    const { res, body } = await call("/v2/export");
    assert.equal(res.status, 200);
    assert.equal(body.version, 2);
    assert.equal(body.records.length, 5);
    assert.deepEqual(body.denylist, ["a5".repeat(32)]);
    assert.equal(body.generation, generation);
    assert.equal(body.nextCursor, null);
    assert.equal(res.headers.get("Cache-Control"), "public, max-age=60, stale-while-revalidate=300");
    assert.equal(res.headers.get("ETag"), '"' + createHash("sha256").update(JSON.stringify(body)).digest("hex") + '"');
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(res.headers.get("Access-Control-Allow-Methods"), "GET, HEAD");
  });

  it("paginates the export and rejects a cursor from another generation", async () => {
    const first = await call("/v2/export?limit=2");
    assert.equal(first.res.status, 200);
    assert.equal(first.body.records.length, 2);
    assert.ok(first.body.nextCursor);
    const second = await call(`/v2/export?limit=2&cursor=${first.body.nextCursor}`);
    assert.equal(second.body.records.length, 2);
    const third = await call(`/v2/export?limit=2&cursor=${second.body.nextCursor}`);
    assert.equal(third.body.records.length, 1);
    assert.equal(third.body.nextCursor, null);
    const ids = [...first.body.records, ...second.body.records, ...third.body.records].map((r) => r.botId);
    assert.equal(new Set(ids).size, 5);
    const stale = Buffer.from(`2:${"0".repeat(16)}`).toString("base64url");
    const changed = await call(`/v2/export?limit=2&cursor=${stale}`);
    assert.equal(changed.res.status, 409);
  });

  it("rejects bad export query input", async () => {
    for (const q of ["?limit=0", "?limit=501", "?limit=abc", "?limit=-1", "?cursor=***", "?foo=1", "?limit=1&limit=2"]) {
      const { res } = await call(`/v2/export${q}`);
      assert.equal(res.status, 400, q);
    }
  });

  it("returns the envelope and active status by addr, bot and fp", async () => {
    for (const path of [`/v2/addr/${"b1".repeat(32)}`, "/v2/bot/preview-qa-agent", `/v2/fp/${"a1".repeat(32)}`]) {
      const { res, body } = await call(path);
      assert.equal(res.status, 200, path);
      assert.equal(body.envelope.generation, generation);
      assert.equal(body.envelope.record.botId, "preview-qa-agent");
      assert.equal(body.status.status, "active");
      assert.equal(body.status.active, true);
    }
    const addr = await call(`/v2/addr/${"b1".repeat(32)}`);
    assert.equal(addr.body.status.addressRole, "current");
  });

  it("reports denied, revoked, denylisted and expired status", async () => {
    const d = await call("/v2/bot/synth-denied");
    assert.equal(d.body.status.status, "denied");
    assert.equal(d.body.status.denied, true);
    const r = await call("/v2/bot/synth-revoked");
    assert.equal(r.body.status.status, "revoked");
    assert.equal(r.body.status.revoked, true);
    assert.equal(r.body.status.denied, true);
    const l = await call(`/v2/fp/${"a5".repeat(32)}`);
    assert.equal(l.body.status.denylisted, true);
    assert.equal(l.body.status.denied, true);
    assert.equal(l.body.status.status, "denied");
    const x = await call(`/v2/addr/${"b4".repeat(32)}`);
    assert.equal(x.body.status.expired, true);
    assert.equal(x.body.status.status, "expired");
    assert.equal(x.body.status.active, false);
  });

  it("returns the denylist", async () => {
    const { res, body } = await call("/v2/denylist");
    assert.equal(res.status, 200);
    assert.deepEqual(body.denylist, ["a5".repeat(32)]);
    assert.equal(body.denylistCount, 1);
  });

  it("returns 404 for unknown but well-formed ids and unknown paths", async () => {
    assert.equal((await call(`/v2/fp/${"ff".repeat(32)}`)).res.status, 404);
    assert.equal((await call("/v2/bot/nobody")).res.status, 404);
    assert.equal((await call("/v2/nope")).res.status, 404);
  });

  it("supports HEAD with no body and conditional ETag", async () => {
    const head = await handleRequest(req("/v2/export", "HEAD"), env());
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    const etag = head.headers.get("ETag");
    const again = await handleRequest(req("/v2/export", "GET", { "If-None-Match": etag }), env());
    assert.equal(again.status, 304);
  });

  it("serves an empty roster from a layout marker alone", async () => {
    const empty = buildKvLayoutFromRecords([], []);
    const { res, body } = await call("/v2/export", "GET", { AGENTBV_STAMP_STORE: makeKv(empty.entries) });
    assert.equal(res.status, 200);
    assert.deepEqual(body.records, []);
    assert.deepEqual(body.denylist, []);
  });
});

describe("method and input rejection", () => {
  it("returns 405 for POST, PUT, DELETE and PATCH on every route", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      for (const path of ["/v2/export", "/v2/denylist", "/v2/bot/preview-qa-agent", "/.well-known/agentbv-attestor.json"]) {
        const res = await handleRequest(req(path, method), env());
        assert.equal(res.status, 405, `${method} ${path}`);
        assert.equal(res.headers.get("Allow"), "GET, HEAD");
      }
    }
  });

  it("rejects malformed ids", async () => {
    for (const path of [
      "/v2/addr/1234",
      `/v2/addr/${"B1".repeat(32)}`,
      `/v2/fp/${"zz".repeat(32)}`,
      `/v2/fp/${"a1".repeat(33)}`,
      "/v2/bot/%E0%A4%A",
      "/v2/bot/bad%20id",
      `/v2/bot/${"x".repeat(129)}`,
      "/v2/bot/a/b",
    ]) {
      const { res } = await call(path);
      assert.ok(res.status === 400 || res.status === 404, `${path} -> ${res.status}`);
      if (!path.endsWith("/a/b")) assert.equal(res.status, 400, path);
    }
  });

  it("fails closed when the store is missing, unbound or inconsistent", async () => {
    assert.equal((await call("/v2/export", "GET", {})).res.status, 503);
    assert.equal((await call("/v2/export", "GET", { AGENTBV_STAMP_STORE: makeKv([]) })).res.status, 503);
    const kv = makeKv(built.entries);
    kv.data.delete(`fp:${"a1".repeat(32)}`);
    const missing = await call("/v2/export", "GET", { AGENTBV_STAMP_STORE: kv });
    assert.equal(missing.res.status, 503);
    const kv2 = makeKv(built.entries);
    const marker = JSON.parse(kv2.data.get(KV_LAYOUT_KEY));
    marker.generation = "00".repeat(32);
    kv2.data.set(KV_LAYOUT_KEY, JSON.stringify(marker));
    assert.equal((await call("/v2/denylist", "GET", { AGENTBV_STAMP_STORE: kv2 })).res.status, 503);
  });

  it("never exposes config values in responses", async () => {
    const { res } = await call("/v2/export", "GET", env({ ATTESTOR_VK_B64: "SECRET-MARKER", SOME_SECRET: "SECRET-MARKER" }));
    const text = JSON.stringify([...res.headers.entries()]);
    assert.ok(!text.includes("SECRET-MARKER"));
  });

  it("default export delegates to the handler", async () => {
    const res = await worker.fetch(req("/.well-known/agentbv-attestor.json"), env());
    assert.equal(res.status, 503);
  });
});

const recordPaths = [
  "/v2/bot/preview-qa-agent",
  "/v2/addr/" + "b1".repeat(32),
  "/v2/fp/" + "a1".repeat(32),
];
const allCacheablePaths = [...recordPaths, "/v2/export", "/v2/denylist", "/.well-known/agentbv-attestor.json"];
const testVk = Buffer.alloc(2592, 7).toString("base64");

function singleEnv(record) {
  const layout = buildKvLayoutFromRecords([record], []);
  return { AGENTBV_STAMP_STORE: makeKv(layout.entries), ATTESTOR_VK_B64: testVk };
}

describe("content-derived ETags", () => {
  const changes = {
    revoke: (r) => {
      r.revoked = true;
    },
    deny: (r) => {
      r.denied = 1;
      r.stamp.denied = 1;
    },
    renew: (r) => {
      r.stamp.issuedAt = NOW - 60;
      r.stamp.expiresAt = NOW - 60 + 30 * 24 * 3600;
      r.stamp.sequence = 2;
    },
  };

  for (const [name, change] of Object.entries(changes)) {
    it(name + " changes both per-record and export ETags", async () => {
      const before = singleEnv(structuredClone(active));
      const updated = structuredClone(active);
      change(updated);
      const after = singleEnv(updated);
      for (const p of [...recordPaths, "/v2/export"]) {
        const first = await call(p, "GET", before);
        const next = await call(p, "GET", after, { "If-None-Match": first.res.headers.get("ETag") });
        assert.equal(first.res.status, 200);
        assert.equal(next.res.status, 200, p);
        assert.equal(first.body.generation, next.body.generation);
        assert.notEqual(next.res.headers.get("ETag"), first.res.headers.get("ETag"), p);
      }
    });
  }

  it("keeps the same strong ETag for an unchanged body and returns 304", async () => {
    const e = singleEnv(structuredClone(active));
    for (const p of allCacheablePaths) {
      const first = await handleRequest(req(p), e);
      const bytes = Buffer.from(await first.arrayBuffer());
      const etag = first.headers.get("ETag");
      assert.equal(first.status, 200, p);
      assert.equal(etag, '"' + createHash("sha256").update(bytes).digest("hex") + '"', p);
      assert.match(etag, /^"[0-9a-f]{64}"$/);
      const second = await handleRequest(req(p), e);
      assert.equal(second.headers.get("ETag"), etag, p);
      const head = await handleRequest(req(p, "HEAD"), e);
      assert.equal(head.headers.get("ETag"), etag, p);
      const cached = await handleRequest(req(p, "GET", { "If-None-Match": '"other", ' + etag }), e);
      assert.equal(cached.status, 304, p);
      assert.equal(cached.headers.get("ETag"), etag, p);
      assert.equal(await cached.text(), "", p);
      const mismatch = await handleRequest(req(p, "GET", { "If-None-Match": '"other"' }), e);
      assert.equal(mismatch.status, 200, p);
    }
  });
});

describe("upload script namespace pin", () => {
  const scriptPath = fileURLToPath(new URL("../../scripts/upload-stamp-store-kv.mjs", import.meta.url));
  const pinned = "24dee59c82ed4f14bf2d8ea101cc9fc8";

  function withBulk(fn) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "abv-upload-pin-"));
    try {
      const bulk = path.join(dir, "bulk.json");
      writeFileSync(bulk, JSON.stringify(built.entries.map((e) => ({ key: e.key, value: e.value }))));
      return fn(bulk, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function runUpload(args, dir) {
    return spawnSync(
      process.execPath,
      ["--import", new URL("../../test/register-noble.mjs", import.meta.url).href, scriptPath, ...args],
      { encoding: "utf8", env: { PATH: dir, HOME: dir } },
    );
  }

  it("accepts the pinned testnet KV namespace in a dry run", () => {
    withBulk((bulk, dir) => {
      const res = runUpload(["--bulk", bulk, "--namespace-id", pinned], dir);
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.namespaceId, pinned);
      assert.equal(out.dryRun, true);
    });
  });

  it("refuses every other KV namespace id", () => {
    withBulk((bulk, dir) => {
      for (const other of ["00000000000000000000000000000000", "719d655008f248b8b96c78725bf30a6c", "not-an-id"]) {
        for (const extra of [[], ["--upload", "--operator-confirm", "upload-" + other]]) {
          const res = runUpload(["--bulk", bulk, "--namespace-id", other, ...extra], dir);
          assert.equal(res.status, 1, other);
          assert.match(res.stderr, /namespace_refused/);
          assert.ok(res.stderr.includes(pinned));
          assert.equal(res.stdout, "");
        }
      }
    });
  });
});
