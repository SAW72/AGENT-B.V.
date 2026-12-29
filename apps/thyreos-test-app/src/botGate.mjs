/**
 * Agent BV registered-bot gate.
 * The Thyreos ML-DSA-87 stamp is authoritative. A Base Sepolia ERC-8004
 * entry is returned only as linked metadata from a verified stamp.
 */

import {
  PINNED_CHAIN_ID,
  TESTNET_HTTP_BASE,
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SIGNATURE_LEN,
} from "../shared/thyreos-client/version.mjs";
import {
  bytesToHex,
  deriveThyreosAddress,
  extractCommitmentFromTxPayload,
  hexToBytes,
  verifyWithContext,
} from "../shared/thyreos-client/wallet.mjs";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { encodeStampBody } from "./agentBvStamp.mjs";
import { assertVerifyOnly, computeBotIdentityFingerprint } from "./botIdentity.mjs";
import { signedStampMessage, STAMP_CONTEXT } from "./botBatchIssuer.mjs";

export const BOT_AUTH_DOMAIN = "abv/bot-auth/v1";
export const DEFAULT_PROOF_SKEW_SECONDS = 300;
export const ECDSA_SIG_LEN = 65;
export const SPHINCS_SIG_LEN = 49856;
export const HUMAN_TESTER_POLICY =
  "Unauthenticated human testers may use /, /api/thyreos/*, and /api/faucet/* with throwaway wallets. Those routes do not grant registered-bot status.";
export const REGISTERED_BOT_POLICY =
  "Registered bots must pass POST /api/agentbv/gate/verify with an ML-DSA-87 proof and a live Thyreos stamp. Base Sepolia ERC-8004 is a linked test copy only.";

const PINNED_TX_PREFIX = `${TESTNET_HTTP_BASE}/v1/tx/`;
const textEncoder = new TextEncoder();

function fail(code, reason) {
  return { ok: false, code, reason: reason || code };
}

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function asBytes(value, length, code) {
  if (value instanceof Uint8Array) {
    if (length != null && value.length !== length) {
      const err = new Error(code);
      err.code = code;
      throw err;
    }
    return value;
  }
  if (typeof value === "string") {
    const bytes = hexToBytes(value);
    if (length != null && bytes.length !== length) {
      const err = new Error(code);
      err.code = code;
      throw err;
    }
    return bytes;
  }
  const err = new Error(code);
  err.code = code;
  throw err;
}

function signatureLength(value) {
  if (value instanceof Uint8Array) return value.length;
  if (typeof value === "string") {
    const hex = normalizeHex(value);
    if (hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) return -1;
    return hex.length / 2;
  }
  return -1;
}

function refuseAlgorithm(signature) {
  const length = signatureLength(signature);
  if (length === ECDSA_SIG_LEN || length === SPHINCS_SIG_LEN) {
    return fail("algorithm_refused", "ECDSA and SPHINCS+ signatures are refused. Use ML-DSA-87.");
  }
  return null;
}

export function describeActorPolicy() {
  return {
    humanTesters: HUMAN_TESTER_POLICY,
    registeredBots: REGISTERED_BOT_POLICY,
  };
}

export function buildBotAuthMessage({
  action,
  nonce,
  timestamp,
  botAddressHex,
  thyreosChainId = PINNED_CHAIN_ID,
} = {}) {
  if (typeof action !== "string" || !action) {
    throw Object.assign(new Error("Bot auth action is required."), { code: "bad_bot_proof" });
  }
  const chain = hexToBytes(normalizeHex(thyreosChainId));
  if (chain.length !== 32) {
    throw Object.assign(new Error("Thyreos chain id must be 32 bytes."), { code: "bad_thyreos_chain" });
  }
  if (bytesToHex(chain) !== PINNED_CHAIN_ID) {
    throw Object.assign(new Error("Bot auth is pinned to the Thyreos testnet chain id."), {
      code: "chain_mismatch",
    });
  }
  const address = hexToBytes(normalizeHex(botAddressHex));
  if (address.length !== 32) {
    throw Object.assign(new Error("Bot address must be 32 bytes."), { code: "bad_bot_address" });
  }
  const nonceBytes =
    nonce instanceof Uint8Array
      ? nonce
      : typeof nonce === "string"
        ? hexToBytes(nonce)
        : null;
  if (!nonceBytes || nonceBytes.length < 8 || nonceBytes.length > 64) {
    throw Object.assign(new Error("Bot auth nonce must be 8 to 64 bytes."), { code: "bad_bot_proof" });
  }
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || ts < 0) {
    throw Object.assign(new Error("Bot auth timestamp must be an integer."), { code: "bad_bot_proof" });
  }
  const actionBytes = textEncoder.encode(action);
  const domain = textEncoder.encode(BOT_AUTH_DOMAIN);
  const out = new Uint8Array(domain.length + 1 + actionBytes.length + 1 + nonceBytes.length + 8 + 32 + 32);
  let offset = 0;
  out.set(domain, offset);
  offset += domain.length;
  out[offset] = 0;
  offset += 1;
  out.set(actionBytes, offset);
  offset += actionBytes.length;
  out[offset] = 0;
  offset += 1;
  out.set(nonceBytes, offset);
  offset += nonceBytes.length;
  let n = BigInt(ts);
  for (let i = 0; i < 8; i += 1) {
    out[offset + i] = Number(n & 0xffn);
    n >>= 8n;
  }
  offset += 8;
  out.set(address, offset);
  offset += 32;
  out.set(chain, offset);
  return out;
}

export function createBotAuthProof({ botWallet, action, nonce, timestamp } = {}) {
  if (!botWallet?.secretKey || !botWallet?.publicKey) {
    throw Object.assign(new Error("botWallet must hold in-memory ML-DSA-87 keys."), { code: "bad_wallet" });
  }
  const botAddressHex = botWallet.addressHex || bytesToHex(deriveThyreosAddress(botWallet.publicKey));
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const message = buildBotAuthMessage({
    action,
    nonce,
    timestamp: ts,
    botAddressHex,
  });
  const signature = ml_dsa87.sign(message, botWallet.secretKey, {
    context: textEncoder.encode(BOT_AUTH_DOMAIN),
  });
  const ok = verifyWithContext(botWallet.publicKey, message, signature, BOT_AUTH_DOMAIN);
  if (!ok) {
    throw Object.assign(new Error("Bot auth signature failed self-verify."), { code: "self_verify_failed" });
  }
  return {
    action,
    nonce: nonce instanceof Uint8Array ? bytesToHex(nonce) : normalizeHex(nonce),
    timestamp: ts,
    botAddressHex,
    signatureHex: bytesToHex(signature),
  };
}

function stampFromRecord(record) {
  const stamp = record.stamp || {};
  return {
    thyreosChainId: stamp.thyreosChainId,
    sourceChainId: stamp.sourceChainId,
    fingerprintHash: stamp.fingerprintHash || record.fingerprintHash,
    botId: stamp.botId || record.botId,
    scoringMode: stamp.scoringMode ?? 1,
    attestationGrade: stamp.attestationGrade ?? 1,
    denied: stamp.denied,
    issuedAt: stamp.issuedAt,
    expiresAt: stamp.expiresAt,
    sequence: stamp.sequence,
    allowlistEpoch: stamp.allowlistEpoch,
    attestor: stamp.attestor,
    erc8004: stamp.erc8004 || null,
  };
}

function denylistHas(denylist, fingerprintHex) {
  if (!denylist) return false;
  const target = normalizeHex(fingerprintHex);
  const items = Array.isArray(denylist) ? denylist : [];
  return items.some((item) => normalizeHex(item) === target);
}

async function maybe(value) {
  return value && typeof value.then === "function" ? value : value;
}

export async function verifyRegisteredBot({
  botPublicKeyHex,
  botProof,
  now = Math.floor(Date.now() / 1000),
  store,
  trustedAttestorVkHex,
  denylist = [],
  verifyOnChain = false,
  fetchImpl = globalThis.fetch,
  proofSkewSeconds = DEFAULT_PROOF_SKEW_SECONDS,
} = {}) {
  try {
    assertVerifyOnly({
      botPublicKeyHex,
      botProof,
      store,
      trustedAttestorVkHex,
      denylist,
    });
  } catch (err) {
    return fail(err.code || "signing_key_refused", err.message);
  }

  const botSig = botProof?.signatureHex ?? botProof?.signature;
  const refusedBot = refuseAlgorithm(botSig);
  if (refusedBot) return refusedBot;

  let botPublicKey;
  try {
    botPublicKey = asBytes(botPublicKeyHex, ML_DSA_87_PUBLIC_KEY_LEN, "bad_verifying_key");
  } catch {
    return fail("bad_verifying_key", "Bot verifying key must be 2592-byte ML-DSA-87.");
  }

  let botAddress;
  try {
    botAddress = deriveThyreosAddress(botPublicKey);
  } catch {
    return fail("bad_verifying_key", "Bot verifying key must be 2592-byte ML-DSA-87.");
  }
  const botAddressHex = bytesToHex(botAddress);

  if (!store || (typeof store.loadStampByBotAddress !== "function" && typeof store.loadStamp !== "function")) {
    return fail("stamp_not_found", "Stamp store is missing.");
  }

  let loaded = null;
  if (typeof store.loadStampByBotAddress === "function") {
    loaded = await maybe(store.loadStampByBotAddress(botAddressHex));
  }
  if (!loaded && botProof?.fingerprintHash && typeof store.loadStamp === "function") {
    loaded = await maybe(store.loadStamp(botProof.fingerprintHash));
  }
  if (!loaded || !loaded.record) {
    return fail("stamp_not_found", "No Thyreos stamp is stored for this bot.");
  }
  const record = loaded.record;
  try {
    assertVerifyOnly(record);
  } catch (err) {
    return fail(err.code || "signing_key_refused", err.message);
  }

  let body;
  try {
    body = encodeStampBody(stampFromRecord(record));
  } catch (err) {
    return fail(err.code || "tampered_body", "Stored stamp fields do not re-encode.");
  }
  const bodyHex = bytesToHex(body);
  if (normalizeHex(record.bodyHex) !== bodyHex) {
    return fail("tampered_body", "Re-encoded stamp body does not match record.bodyHex.");
  }
  const independent = await maybe(store.loadStamp(record.fingerprintHash));
  if (!independent || bytesToHex(independent.body) !== bodyHex) {
    return fail("tampered_body", "Independent store load does not match the re-encoded body.");
  }

  const stamp = stampFromRecord(record);
  if (normalizeHex(stamp.thyreosChainId) !== PINNED_CHAIN_ID) {
    return fail("chain_mismatch", "Stamp Thyreos chain id is not the pinned testnet.");
  }
  const sourceChainId = Number(stamp.sourceChainId);
  if (sourceChainId === 1 || sourceChainId === 8453) {
    return fail("mainnet_refused", "Mainnet source chains 1 and 8453 are refused.");
  }

  let attestorVk;
  try {
    attestorVk = asBytes(trustedAttestorVkHex, ML_DSA_87_PUBLIC_KEY_LEN, "bad_verifying_key");
  } catch {
    return fail("bad_verifying_key", "Trusted attestor verifying key must be 2592-byte ML-DSA-87.");
  }
  const trustedAttestor = bytesToHex(deriveThyreosAddress(attestorVk));
  if (normalizeHex(stamp.attestor) !== trustedAttestor) {
    return fail("attestor_mismatch", "Stamp attestor is not the trusted testnet attestor.");
  }

  const attestorSig = record.signatureHex;
  const refusedAttestor = refuseAlgorithm(attestorSig);
  if (refusedAttestor) return refusedAttestor;
  let signatureBytes;
  try {
    signatureBytes = asBytes(attestorSig, ML_DSA_87_SIGNATURE_LEN, "bad_signature");
  } catch {
    return fail("bad_signature", "Attestor signature must be 4627-byte ML-DSA-87.");
  }
  const stampMessage = signedStampMessage(body);
  if (!verifyWithContext(attestorVk, stampMessage, signatureBytes, STAMP_CONTEXT)) {
    return fail("bad_signature", "Attestor ML-DSA-87 signature did not verify.");
  }

  const nowN = Number(now);
  if (!(Number(stamp.issuedAt) <= nowN && nowN < Number(stamp.expiresAt))) {
    return fail("expired", "Stamp is outside its validity window.");
  }
  if (Number(stamp.denied) !== 0) {
    return fail("denied", "Stamp is denied.");
  }
  if (denylistHas(denylist, record.fingerprintHash)) {
    return fail("denied", "Fingerprint is on the denylist.");
  }
  if (record.priorSequence != null && !(Number(stamp.sequence) > Number(record.priorSequence))) {
    return fail("sequence_regressed", "Stamp sequence must be greater than priorSequence.");
  }

  let recomputed;
  try {
    recomputed = computeBotIdentityFingerprint(record.identityPreimage);
  } catch (err) {
    return fail(err.code || "bot_key_mismatch", "Identity preimage could not be recomputed.");
  }
  if (recomputed.fingerprintHex !== normalizeHex(stamp.fingerprintHash)) {
    return fail("bot_key_mismatch", "Recomputed identity fingerprint does not match the stamp.");
  }
  if (normalizeHex(record.identityPreimage?.botAddress) !== botAddressHex) {
    return fail("bot_key_mismatch", "Stamp identity is bound to a different bot address.");
  }
  if (record.identityPreimage?.profileId !== stamp.botId) {
    return fail("bot_key_mismatch", "Stamp bot id does not match the identity preimage.");
  }

  const proofTs = Number(botProof?.timestamp);
  const skew = Number(proofSkewSeconds);
  if (!Number.isInteger(proofTs) || Math.abs(nowN - proofTs) > skew) {
    return fail("proof_expired", "Bot proof timestamp is outside the allowed skew.");
  }
  let proofMessage;
  try {
    proofMessage = buildBotAuthMessage({
      action: botProof.action,
      nonce: botProof.nonce,
      timestamp: proofTs,
      botAddressHex,
      thyreosChainId: PINNED_CHAIN_ID,
    });
  } catch (err) {
    return fail(err.code || "bad_bot_proof", err.message);
  }
  let botSignature;
  try {
    botSignature = asBytes(botSig, ML_DSA_87_SIGNATURE_LEN, "bad_bot_signature");
  } catch {
    return fail("bad_bot_signature", "Bot proof signature must be 4627-byte ML-DSA-87.");
  }
  if (!verifyWithContext(botPublicKey, proofMessage, botSignature, BOT_AUTH_DOMAIN)) {
    return fail("bad_bot_signature", "Bot proof-of-possession signature did not verify.");
  }

  if (verifyOnChain) {
    const txHash = normalizeHex(record.txHash);
    if (txHash.length !== 64) {
      return fail("tx_not_anchored", "Stamp record is missing a Thyreos tx hash.");
    }
    if (typeof fetchImpl !== "function") {
      return fail("tx_not_anchored", "A fetch implementation is required for on-chain verify.");
    }
    const url = `${PINNED_TX_PREFIX}${txHash}`;
    let tx;
    try {
      const response = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" } });
      const text = await response.text();
      tx = text ? JSON.parse(text) : {};
      if (!response.ok) {
        return fail("tx_not_anchored", "Thyreos transaction lookup failed.");
      }
    } catch {
      return fail("tx_not_anchored", "Thyreos transaction lookup failed.");
    }
    if (tx.included !== true) {
      return fail("tx_not_anchored", "Thyreos transaction is not included.");
    }
    let commitmentHex = null;
    try {
      if (typeof tx.payload === "string") {
        commitmentHex = bytesToHex(extractCommitmentFromTxPayload(tx.payload));
      } else if (typeof tx.commitment === "string") {
        commitmentHex = normalizeHex(tx.commitment);
      }
    } catch {
      return fail("commitment_mismatch", "Could not read the on-chain commitment.");
    }
    if (commitmentHex !== normalizeHex(record.commitmentHex)) {
      return fail("commitment_mismatch", "On-chain commitment does not match the stored stamp.");
    }
  }

  const erc8004 = stamp.erc8004
    ? {
        agentId: stamp.erc8004.agentId,
        registry: normalizeHex(stamp.erc8004.registry),
        sourceChainId,
        trustedAlone: false,
      }
    : null;

  return {
    ok: true,
    actorType: "registered_bot",
    botId: stamp.botId,
    botAddress: botAddressHex,
    fingerprintHash: normalizeHex(record.fingerprintHash),
    txHash: record.txHash,
    commitmentHex: record.commitmentHex,
    erc8004,
    issuedAt: stamp.issuedAt,
    expiresAt: stamp.expiresAt,
    sequence: stamp.sequence,
  };
}

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "X-AgentBV-Actor-Policy": "registered-bot-required",
      ...extraHeaders,
    },
  });
}

async function readJson(request) {
  const text = await request.text();
  if (!text) return {};
  const body = JSON.parse(text);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = new Error("Request body must be a JSON object.");
    err.status = 400;
    throw err;
  }
  return body;
}

export async function resolveGateStore(env = {}) {
  if (env.AGENTBV_STAMP_STORE) {
    const { createKvStampStore } = await import("./stampStore.mjs");
    return createKvStampStore(env.AGENTBV_STAMP_STORE);
  }
  if (env.AGENTBV_STAMP_STORE_JSON) {
    const { createSnapshotStampStore } = await import("./stampStore.mjs");
    return createSnapshotStampStore(env.AGENTBV_STAMP_STORE_JSON);
  }
  return null;
}

export async function handleAgentBvGateVerify(request, env = {}, { fetchImpl } = {}) {
  const trusted = String(env.TRUSTED_ATTESTOR_VK_HEX || "").trim();
  const store = await resolveGateStore(env);
  if (!trusted || !store) {
    return jsonResponse(503, {
      ok: false,
      code: "gate_unconfigured",
      error: "Registered-bot gate is not configured.",
    });
  }
  let denylist = [];
  if (env.AGENTBV_DENYLIST_JSON) {
    try {
      denylist = JSON.parse(env.AGENTBV_DENYLIST_JSON);
    } catch {
      return jsonResponse(503, {
        ok: false,
        code: "gate_unconfigured",
        error: "Denylist JSON is invalid.",
      });
    }
  }
  let body;
  try {
    body = await readJson(request);
  } catch (err) {
    return jsonResponse(400, { ok: false, code: "bad_request", error: err.message || "Bad request." });
  }
  try {
    assertVerifyOnly(body);
  } catch (err) {
    return jsonResponse(400, {
      ok: false,
      code: err.code || "signing_key_refused",
      error: "Secret key fields are refused.",
    });
  }
  const result = await verifyRegisteredBot({
    botPublicKeyHex: body.botPublicKeyHex,
    botProof: body.botProof,
    now: Math.floor(Date.now() / 1000),
    store,
    trustedAttestorVkHex: trusted,
    denylist,
    verifyOnChain: body.verifyOnChain === true,
    fetchImpl: fetchImpl || globalThis.fetch,
  });
  if (result.ok) {
    return jsonResponse(200, result);
  }
  const status = result.code === "signing_key_refused" || result.code === "bad_request" ? 400 : 403;
  return jsonResponse(status, result);
}
