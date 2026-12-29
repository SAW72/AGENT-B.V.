import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  TRANSFER_CONTEXT,
} from "../src/constants.mjs";
import {
  computeStampCommitmentHex,
  generateTestnetKeypair,
  hexToBytes,
  verifyMlDsa87,
} from "../src/crypto.mjs";
import {
  createDisabledLiveBroadcaster,
  createTestnetSigner,
} from "../src/signer.mjs";
import { createThyreosChainClient } from "../src/chainClient.mjs";
import { createFileStorage } from "../src/storage.mjs";

test("abv/stamp/v1 commitment refuses mainnet source chains and encodes deterministically", () => {
  const wallet = generateTestnetKeypair();
  const baseStamp = {
    botId: "bot-1",
    fingerprint: "11".repeat(32),
    sourceChainId: 84532,
    attestorHex: wallet.address,
    issuedAt: 1798578000,
    expiresAt: 1798664400,
    sequence: 1,
    allowlistEpoch: 1,
    denied: 0,
    thyreosChainId: PINNED_CHAIN_ID,
  };
  const c1 = computeStampCommitmentHex(baseStamp);
  const c2 = computeStampCommitmentHex(baseStamp);
  assert.equal(c1.length, 64);
  assert.equal(c1, c2);

  assert.throws(() => computeStampCommitmentHex({ ...baseStamp, sourceChainId: 1 }), /mainnet_refused/);
  assert.throws(() => computeStampCommitmentHex({ ...baseStamp, sourceChainId: 8453 }), /mainnet_refused/);
});

test("TestnetTransferSigner signs 120-byte transfer, verifies with l1f/tx/v1, refuses non-pinned chain, hides secretKey", () => {
  const kp = generateTestnetKeypair();
  const dest = generateTestnetKeypair();
  const signer = createTestnetSigner({
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
  });

  assert.equal(signer.address, kp.address);
  assert.equal(JSON.stringify(signer).includes(Buffer.from(kp.secretKey).toString("hex").slice(0, 32)), false);

  const signed = signer.signTransfer({
    to: dest.address,
    amount: 2000n,
    nonce: 7,
  });
  assert.equal(signed.payloadHex.length, 240);
  assert.equal(signed.tx.length, 64);
  assert.equal(signed.amount, "2000");
  assert.equal(
    verifyMlDsa87(kp.publicKey, hexToBytes(signed.payloadHex), hexToBytes(signed.signatureHex), TRANSFER_CONTEXT),
    true,
  );

  // Refuses wrong chainId / networkId / zero amount
  assert.throws(
    () => signer.signTransfer({ to: dest.address, amount: 10n, nonce: 0, chainId: "aa".repeat(32) }),
    /wrong_network|Refusing/,
  );
  assert.throws(
    () => signer.signTransfer({ to: dest.address, amount: 10n, nonce: 0, networkId: 1 }),
    /wrong_network|Refusing/,
  );
  assert.throws(
    () => signer.signTransfer({ to: dest.address, amount: 0n, nonce: 0 }),
    /positive u128/,
  );
});

test("createDisabledLiveBroadcaster fails closed with live_payout_disabled", async () => {
  const b = createDisabledLiveBroadcaster();
  assert.equal(b.liveEnabled, false);
  await assert.rejects(() => b.submitTransfer({}), (err) => err.code === "live_payout_disabled");
});

test("ThyreosChainClient enforces allowlist, pins chainId/networkId, and times out cleanly", async () => {
  assert.throws(
    () => createThyreosChainClient({ baseUrl: "https://evil.example.com" }),
    /Only the pinned Thyreos testnet/,
  );

  const mismatchClient = createThyreosChainClient({
    fetchImpl: async () =>
      new Response(JSON.stringify({ chainId: "00".repeat(32), networkId: 19741, height: 10 }), {
        status: 200,
      }),
  });
  await assert.rejects(() => mismatchClient.getHeight(), (err) => err.code === "chain_unavailable");

  const hangClient = createThyreosChainClient({
    timeoutMs: 40,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      }),
  });
  await assert.rejects(() => hangClient.getHeight(), (err) => err.code === "chain_unavailable");
});

test("FileStorage persists across restarts and fails closed if state file disappears after initialization", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thyreos-rewards-store-"));
  try {
    const s1 = await createFileStorage(tmpDir);
    await s1.put("k", { ok: true, count: 42 });

    const s2 = await createFileStorage(tmpDir);
    assert.deepEqual(await s2.get("k"), { ok: true, count: 42 });

    // Simulate missing state file while .initialized marker exists
    fs.unlinkSync(path.join(tmpDir, "ledger.json"));
    const s3 = await createFileStorage(tmpDir);
    assert.equal(s3.isCorrupted(), true);
    await assert.rejects(() => s3.get("k"), (err) => err.code === "storage_corrupted");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
