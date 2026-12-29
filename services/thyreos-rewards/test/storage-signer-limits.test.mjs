import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { RewardsService } from "../src/ledger.mjs";
import { createTestnetSigner, createTestnetSignerFromSeed } from "../src/signer.mjs";
import { bytesToHex, deriveThyreosAddress } from "../src/crypto.mjs";
import { MemoryStorage } from "../src/storage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

test("ledger source does not hardcode the hyphenated product name", () => {
  const source = fs.readFileSync(path.join(here, "../src/ledger.mjs"), "utf8");
  const hyphenated = ["Agent", "BV"].join("-");
  assert.equal(source.includes(hyphenated), false);
});

test("payout signer is derived from a 32-byte seed and can pin the expected address", () => {
  const seed = new Uint8Array(32).fill(9);
  const seedHex = bytesToHex(seed);
  assert.equal(seedHex.length, 64);
  assert.ok(seedHex.length < 5 * 1024);

  const derived = ml_dsa87.keygen(seed);
  assert.equal(bytesToHex(derived.publicKey).length, 5184);
  assert.equal(bytesToHex(derived.secretKey).length, 9792);
  assert.ok(bytesToHex(derived.publicKey).length > 5 * 1024);
  assert.ok(bytesToHex(derived.secretKey).length > 5 * 1024);

  const fromSeed = createTestnetSignerFromSeed({ seed: seedHex });
  const direct = createTestnetSigner({
    publicKey: derived.publicKey,
    secretKey: derived.secretKey,
  });
  assert.equal(fromSeed.address, direct.address);
  assert.equal(fromSeed.address, deriveThyreosAddress(derived.publicKey));
  assert.equal(fromSeed.publicKeyHex, bytesToHex(derived.publicKey));

  const again = createTestnetSignerFromSeed({ seed });
  assert.equal(again.address, fromSeed.address);

  const pinned = createTestnetSignerFromSeed({
    seed: seedHex,
    expectedAddress: fromSeed.address,
  });
  assert.equal(pinned.address, fromSeed.address);

  assert.throws(
    () => createTestnetSignerFromSeed({ seed: seedHex, expectedAddress: "11".repeat(32) }),
    (err) => err.code === "signer_address_mismatch",
  );
  assert.throws(
    () => createTestnetSignerFromSeed({ seed: "abcd" }),
    (err) => err.code === "invalid_signer_seed",
  );
});

test("ledger records are stored under separate keys and legacy blob is migrated", async () => {
  const storage = new MemoryStorage();
  const legacy = {
    version: 2,
    paused: true,
    pauseReason: "initial_closed_state",
    season: { id: "season_01", status: "closed", openedAt: null, closedAt: null },
    pool: {
      reserveAddress: null,
      payoutWalletAddress: null,
      reserveBalance: "0",
      payoutWalletBalance: "0",
      lastRefreshedAt: null,
      maxFeePerPayout: "0",
      seasonFunding: "0",
    },
    apps: {
      "agent-bv": { enabled: true, verifiedNote: "Verified Agent BV Thyreos anchor app" },
      pos: { enabled: false, verifiedNote: null },
      migration: { enabled: false, verifiedNote: null },
    },
    builders: {
      bld_000001: { builderId: "bld_000001", wallets: [] },
    },
    walletToBuilder: {},
    agents: {
      agt_000001: {
        agentId: "agt_000001",
        builderId: "bld_000001",
        agentAddress: "22".repeat(32),
        publicKeyHex: "ab".repeat(2592),
        createdAt: "2026-12-29T00:00:00.000Z",
      },
    },
    challenges: {},
    sessions: {},
    actions: {},
    rewards: {},
    txToAction: {},
    underlyingKeys: {},
    attestations: {},
    denylist: {},
    payoutBatches: {},
    signerNextNonce: 0,
    usedNonces: {},
    idempotency: {},
    auditLog: [],
    seq: { builder: 1, agent: 1, challenge: 0, action: 0, reward: 0, task: 0, batch: 0 },
  };
  await storage.put("rewards_ledger_state_v1", legacy);

  const service = new RewardsService({ storage, chainClient: {}, now: () => Date.parse("2026-12-29T12:00:00.000Z") });
  await service.enqueue(async () => {
    const state = await service._loadState();
    assert.equal(state.builders.bld_000001.builderId, "bld_000001");
    await service._saveState(state);
  });

  const keys = Object.keys(await storage.list(""));
  assert.equal(keys.includes("rewards_ledger_state_v1"), false);
  assert.equal(keys.includes("rewards:v2:meta"), true);
  assert.equal(keys.includes("rewards:v2:builders:bld_000001"), true);
  assert.equal(keys.includes("rewards:v2:agents:agt_000001"), true);
  const meta = await storage.get("rewards:v2:meta");
  assert.equal(meta.builders, undefined);
  assert.equal(meta.storageLayout, "split-v1");
  const agent = await storage.get("rewards:v2:agents:agt_000001");
  assert.equal(agent.publicKeyHex, undefined);
  assert.equal(agent.agentAddress, "22".repeat(32));

  const reloaded = new RewardsService({ storage, chainClient: {} });
  const state = await reloaded.enqueue(() => reloaded._loadState());
  assert.equal(state.builders.bld_000001.builderId, "bld_000001");
  assert.equal(state.agents.agt_000001.publicKeyHex, undefined);
});

test("expired challenges, sessions, and nonces are pruned; idempotency stays during an open season", async () => {
  const storage = new MemoryStorage();
  let now = Date.parse("2026-12-29T12:00:00.000Z");
  const service = new RewardsService({ storage, chainClient: {}, now: () => now });
  await service.enqueue(async () => {
    const state = await service._loadState();
    state.season.status = "open";
    state.season.openedAt = "2026-12-01T00:00:00.000Z";
    state.challenges.ch_live = {
      challengeId: "ch_live",
      expiresAtMs: now + 60_000,
      used: false,
      targetPublicKey: "cd".repeat(2592),
    };
    state.challenges.ch_old = {
      challengeId: "ch_old",
      expiresAtMs: now - 1,
      used: false,
      targetPublicKey: "ef".repeat(2592),
    };
    state.sessions.sess_live = { token: "sess_live", expiresAtMs: now + 60_000 };
    state.sessions.sess_old = { token: "sess_old", expiresAtMs: now - 1 };
    state.usedNonces.fresh = now - 60_000;
    state.usedNonces.stale = now - 11 * 60_000;
    state.idempotency["agent-bv:b:key"] = {
      method: "POST",
      path: "/v1/actions",
      createdAt: "2026-12-02T00:00:00.000Z",
      status: 201,
      body: { ok: true },
    };
    await service._saveState(state);
  });

  const listed = await storage.list("rewards:v2:");
  assert.equal(listed["rewards:v2:challenges:ch_old"], undefined);
  assert.ok(listed["rewards:v2:challenges:ch_live"]);
  assert.equal(listed["rewards:v2:challenges:ch_live"].targetPublicKey, undefined);
  assert.equal(listed["rewards:v2:sessions:sess_old"], undefined);
  assert.ok(listed["rewards:v2:sessions:sess_live"]);
  assert.equal(listed["rewards:v2:usedNonces:stale"], undefined);
  assert.ok(listed["rewards:v2:usedNonces:fresh"]);
  assert.ok(listed["rewards:v2:idempotency:agent-bv%3Ab%3Akey"]);

  await service.enqueue(async () => {
    const state = await service._loadState();
    state.season.status = "closed";
    state.season.closedAt = "2026-12-29T12:30:00.000Z";
    now = Date.parse("2026-12-29T13:00:00.000Z");
    await service._saveState(state);
  });
  const afterClose = await storage.list("rewards:v2:");
  assert.equal(afterClose["rewards:v2:idempotency:agent-bv%3Ab%3Akey"], undefined);
  assert.equal(afterClose["rewards:v2:challenges:ch_live"], undefined);
  assert.equal(afterClose["rewards:v2:sessions:sess_live"], undefined);
});

test("a failed atomic commit does not leave a partial ledger write", async () => {
  const storage = new MemoryStorage();
  const original = storage.commit.bind(storage);
  let fail = false;
  storage.commit = async (change) => {
    if (fail) throw new Error("simulated commit failure");
    return original(change);
  };
  const service = new RewardsService({ storage, chainClient: {} });
  await service.enqueue(async () => {
    const state = await service._loadState();
    state.builders.bld_000001 = { builderId: "bld_000001" };
    await service._saveState(state);
  });
  fail = true;
  await assert.rejects(() =>
    service.enqueue(async () => {
      const state = await service._loadState();
      state.builders.bld_000002 = { builderId: "bld_000002" };
      await service._saveState(state);
    }),
  );
  const listed = await storage.list("rewards:v2:");
  assert.ok(listed["rewards:v2:builders:bld_000001"]);
  assert.equal(listed["rewards:v2:builders:bld_000002"], undefined);
  assert.equal(service._state, null);
});
