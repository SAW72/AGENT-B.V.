/**
 * Agent BV registered-bot gate.
 * The Thyreos ML-DSA-87 stamp is authoritative. A Base Sepolia ERC-8004
 * entry is returned only as linked metadata from a verified stamp.
 * Anchor proofs bind action, commitment, submit nonce, and a single-use proof nonce.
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
import { BASE_SEPOLIA_CHAIN_ID, decodeStampBody, encodeStampBody } from "./stampCodec.mjs";
import { assertVerifyOnly, computeBotIdentityFingerprint } from "./botIdentity.mjs";
import { signedStampMessage, STAMP_CONTEXT } from "./botBatchIssuer.mjs";
import { consumeReplayProof, DEFAULT_PROOF_SKEW_SECONDS } from "./replayStore.mjs";
import { botIdOf, recordFingerprints, recordIsDenied, unionDenylist } from "./stampStore.mjs";

export const BOT_AUTH_DOMAIN = "abv/bot-auth/v1";
export { DEFAULT_PROOF_SKEW_SECONDS };
export const ECDSA_SIG_LEN = 65;
export const SPHINCS_SIG_LEN = 49856;
export const HUMAN_TESTER_POLICY =
  "Human testers use /api/thyreos/session. When REQUIRE_HUMAN_CHECK is true, that route requires Cloudflare Turnstile. Those routes do not grant registered-bot status.";
export const REGISTERED_BOT_POLICY =
  "Registered bots must pass /api/agentbv/bot/session or POST /api/agentbv/gate/verify with an ML-DSA-87 proof and a live Thyreos stamp. Base Sepolia ERC-8004 is a linked test copy only.";
export const ALLOWED_SOURCE_CHAIN_ID = BASE_SEPOLIA_CHAIN_ID;

const PINNED_TX_PREFIX = `${TESTNET_HTTP_BASE}/v1/tx/`;
const textEncoder = new TextEncoder();
const ZERO_COMMITMENT = "00".repeat(32);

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

function proofNonceOf(botProof) {
  if (botProof?.proofNonce != null && botProof.proofNonce !== "") return botProof.proofNonce;
  if (botProof?.action === "anchor") return null;
  return botProof?.nonce;
}

function submitNonceOf(botProof) {
  if (botProof?.submitNonce != null && botProof.submitNonce !== "") return botProof.submitNonce;
  if (botProof?.action === "anchor") return botProof?.nonce;
  return 0;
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
  proofNonce,
  timestamp,
  botAddressHex,
  thyreosChainId = PINNED_CHAIN_ID,
  commitment,
  submitNonce,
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
  const nonceValue = proofNonce ?? nonce;
  const nonceBytes =
    nonceValue instanceof Uint8Array
      ? nonceValue
      : typeof nonceValue === "string"
        ? hexToBytes(nonceValue)
        : null;
  if (!nonceBytes || nonceBytes.length < 8 || nonceBytes.length > 64) {
    throw Object.assign(new Error("Bot auth proof nonce must be 8 to 64 bytes."), { code: "bad_bot_proof" });
  }
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || ts < 0) {
    throw Object.assign(new Error("Bot auth timestamp must be an integer."), { code: "bad_bot_proof" });
  }
  const commitHex = commitment == null || commitment === "" ? ZERO_COMMITMENT : normalizeHex(commitment);
  const commitBytes = hexToBytes(commitHex);
  if (commitBytes.length !== 32) {
    throw Object.assign(new Error("Bot auth commitment must be 32 bytes."), { code: "bad_bot_proof" });
  }
  const submit = submitNonce == null || submitNonce === "" ? 0 : Number(submitNonce);
  if (!Number.isSafeInteger(submit) || submit < 0) {
    throw Object.assign(new Error("Bot auth submit nonce must be a non-negative integer."), {
      code: "bad_bot_proof",
    });
  }
  const actionBytes = textEncoder.encode(action);
  const domain = textEncoder.encode(BOT_AUTH_DOMAIN);
  const out = new Uint8Array(
    domain.length + 1 + actionBytes.length + 1 + nonceBytes.length + 8 + 32 + 32 + 32 + 8,
  );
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
  offset += 32;
  out.set(commitBytes, offset);
  offset += 32;
  let submitN = BigInt(submit);
  for (let i = 0; i < 8; i += 1) {
    out[offset + i] = Number(submitN & 0xffn);
    submitN >>= 8n;
  }
  return out;
}

export function createBotAuthProof({
  botWallet,
  action,
  nonce,
  proofNonce,
  commitment,
  submitNonce,
  timestamp,
} = {}) {
  if (!botWallet?.secretKey || !botWallet?.publicKey) {
    throw Object.assign(new Error("botWallet must hold in-memory ML-DSA-87 keys."), { code: "bad_wallet" });
  }
  const botAddressHex = botWallet.addressHex || bytesToHex(deriveThyreosAddress(botWallet.publicKey));
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const resolvedProofNonce = proofNonce ?? (action === "anchor" ? null : nonce);
  const resolvedSubmitNonce = submitNonce ?? (action === "anchor" ? nonce : 0);
  const resolvedCommitment = commitment ?? (action === "anchor" ? null : ZERO_COMMITMENT);
  if (action === "anchor" && (!resolvedCommitment || resolvedProofNonce == null)) {
    throw Object.assign(new Error("Anchor proofs require commitment and proofNonce."), {
      code: "bad_bot_proof",
    });
  }
  const message = buildBotAuthMessage({
    action,
    proofNonce: resolvedProofNonce,
    timestamp: ts,
    botAddressHex,
    commitment: resolvedCommitment,
    submitNonce: resolvedSubmitNonce,
  });
  const signature = ml_dsa87.sign(message, botWallet.secretKey, {
    context: textEncoder.encode(BOT_AUTH_DOMAIN),
  });
  const ok = verifyWithContext(botWallet.publicKey, message, signature, BOT_AUTH_DOMAIN);
  if (!ok) {
    throw Object.assign(new Error("Bot auth signature failed self-verify."), { code: "self_verify_failed" });
  }
  const proof = {
    action,
    nonce:
      action === "anchor"
        ? Number(resolvedSubmitNonce)
        : resolvedProofNonce instanceof Uint8Array
          ? bytesToHex(resolvedProofNonce)
          : normalizeHex(resolvedProofNonce),
    timestamp: ts,
    botAddressHex,
    signatureHex: bytesToHex(signature),
  };
  if (action === "anchor") {
    proof.commitment = normalizeHex(resolvedCommitment);
    proof.proofNonce =
      resolvedProofNonce instanceof Uint8Array
        ? bytesToHex(resolvedProofNonce)
        : normalizeHex(resolvedProofNonce);
  }
  return proof;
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
  if (!Array.isArray(denylist)) {
    const err = new Error("Denylist must be an array of fingerprints.");
    err.code = "gate_unconfigured";
    throw err;
  }
  const target = normalizeHex(fingerprintHex);
  if (!target) return false;
  return denylist.some((item) => normalizeHex(item) === target);
}

async function loadCombinedDenylist(store, denylist) {
  let stored = [];
  if (store && typeof store.loadDenylist === "function") {
    try {
      stored = await store.loadDenylist();
    } catch (err) {
      const wrapped = new Error(err?.message || "Stored denylist is unreadable.");
      wrapped.code = "gate_unconfigured";
      throw wrapped;
    }
  } else if (store && typeof store.snapshot === "function") {
    try {
      const snapshot = await store.snapshot();
      if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, "denylist")) {
        stored = snapshot.denylist;
      }
    } catch (err) {
      const wrapped = new Error(err?.message || "Stored denylist is unreadable.");
      wrapped.code = "gate_unconfigured";
      throw wrapped;
    }
  }
  if (stored != null && !Array.isArray(stored)) {
    const err = new Error("Stored denylist is corrupt.");
    err.code = "gate_unconfigured";
    throw err;
  }
  if (!Array.isArray(denylist)) {
    const err = new Error("Denylist must be an array of fingerprints.");
    err.code = "gate_unconfigured";
    throw err;
  }
  try {
    return unionDenylist(stored || [], denylist);
  } catch (err) {
    const wrapped = new Error(err?.message || "Denylist is unreadable.");
    wrapped.code = "gate_unconfigured";
    throw wrapped;
  }
}

function gateFingerprints(record, decodedStamp) {
  const fingerprints = recordFingerprints(record);
  if (decodedStamp?.fingerprintHash) {
    fingerprints.add(bytesToHex(decodedStamp.fingerprintHash));
  }
  if (decodedStamp?.fingerprint) {
    fingerprints.add(
      decodedStamp.fingerprint instanceof Uint8Array
        ? bytesToHex(decodedStamp.fingerprint)
        : normalizeHex(decodedStamp.fingerprint),
    );
  }
  return fingerprints;
}

async function maybe(value) {
  return value && typeof value.then === "function" ? value : value;
}

function replayStoreUsable(replayStore) {
  return Boolean(replayStore && typeof replayStore.consume === "function");
}

function sourceChainFailure(sourceChainId) {
  const chainId = Number(sourceChainId);
  if (chainId === 1 || chainId === 8453) {
    return fail("mainnet_refused", "Mainnet source chains 1 and 8453 are refused.");
  }
  if (chainId !== ALLOWED_SOURCE_CHAIN_ID) {
    return fail("wrong_chain", "Source chain must be Base Sepolia 84532.");
  }
  return null;
}

async function assertCurrentIdentity(store, record) {
  const currentFingerprint = normalizeHex(record.fingerprintHash);
  if (typeof store.loadStampByBotId === "function" && botIdOf(record)) {
    const current = await maybe(store.loadStampByBotId(botIdOf(record)));
    if (current?.record && normalizeHex(current.record.fingerprintHash) !== currentFingerprint) {
      return fail("stamp_not_found", "Stored stamp is not the current identity for this bot.");
    }
  }
  if (typeof store.loadStamp === "function") {
    const currentByFingerprint = await maybe(store.loadStamp(record.fingerprintHash));
    if (!currentByFingerprint?.record) {
      return fail("stamp_not_found", "Stored stamp is not the current identity for this bot.");
    }
  }
  return null;
}

async function validateStoredStamp({
  record,
  store,
  trustedAttestorVkHex,
  denylist = [],
  now,
  expectedBotAddressHex = null,
} = {}) {
  try {
    assertVerifyOnly(record);
  } catch (err) {
    return fail(err.code || "signing_key_refused", err.message);
  }

  const currentAddress = normalizeHex(record.botAddress || record.identityPreimage?.botAddress);
  if (!currentAddress) {
    return fail("stamp_not_found", "No Thyreos stamp is stored for this bot.");
  }
  if (expectedBotAddressHex && currentAddress !== expectedBotAddressHex) {
    return fail("stamp_not_found", "No Thyreos stamp is stored for this bot.");
  }

  try {
    const currentFailure = await assertCurrentIdentity(store, record);
    if (currentFailure) return currentFailure;
  } catch (err) {
    return fail(err.code === "gate_unconfigured" ? err.code : "gate_unconfigured", err.message || "Stamp store is unreadable.");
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
  if (typeof store.loadStamp === "function") {
    const independent = await maybe(store.loadStamp(record.fingerprintHash));
    if (!independent || bytesToHex(independent.body) !== bodyHex) {
      return fail("tampered_body", "Independent store load does not match the re-encoded body.");
    }
  }

  const stamp = stampFromRecord(record);
  if (normalizeHex(stamp.thyreosChainId) !== PINNED_CHAIN_ID) {
    return fail("chain_mismatch", "Stamp Thyreos chain id is not the pinned testnet.");
  }
  const sourceChainId = Number(stamp.sourceChainId);
  const chainFailure = sourceChainFailure(sourceChainId);
  if (chainFailure) return chainFailure;
  const preimageChain = Number(record.identityPreimage?.sourceChainId ?? sourceChainId);
  const preimageChainFailure = sourceChainFailure(preimageChain);
  if (preimageChainFailure) return preimageChainFailure;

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
  if (recordIsDenied(record) || Number(stamp.denied) !== 0) {
    return fail("denied", "Stamp is denied.");
  }

  let combinedDenylist;
  try {
    combinedDenylist = await loadCombinedDenylist(store, denylist);
  } catch (err) {
    return fail(err.code || "gate_unconfigured", err.message || "Denylist is unreadable.");
  }
  let decodedStamp = null;
  try {
    decodedStamp = decodeStampBody(body);
  } catch (err) {
    return fail(err.code || "tampered_body", "Stored stamp body could not be decoded.");
  }
  try {
    for (const fingerprint of gateFingerprints(record, decodedStamp)) {
      if (denylistHas(combinedDenylist, fingerprint)) {
        return fail("denied", "Fingerprint is on the denylist.");
      }
    }
  } catch (err) {
    return fail(err.code || "gate_unconfigured", err.message || "Denylist is unreadable.");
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
  if (expectedBotAddressHex && normalizeHex(record.identityPreimage?.botAddress) !== expectedBotAddressHex) {
    return fail("bot_key_mismatch", "Stamp identity is bound to a different bot address.");
  }
  if (normalizeHex(record.identityPreimage?.botAddress) !== currentAddress) {
    return fail("bot_key_mismatch", "Stamp identity is bound to a different bot address.");
  }
  if (record.identityPreimage?.profileId !== stamp.botId) {
    return fail("bot_key_mismatch", "Stamp bot id does not match the identity preimage.");
  }

  return {
    ok: true,
    record,
    stamp,
    body,
    decodedStamp,
    sourceChainId,
    botAddressHex: currentAddress,
    combinedDenylist,
    nowN,
  };
}

function stampSuccessFields(validated) {
  const { record, stamp, sourceChainId, botAddressHex } = validated;
  const erc8004 = stamp.erc8004
    ? {
        agentId: stamp.erc8004.agentId,
        registry: normalizeHex(stamp.erc8004.registry),
        sourceChainId,
        trustedAlone: false,
      }
    : null;
  return {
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

export function isRegisteredBotSessionResult(result) {
  return Boolean(
    result &&
      result.ok === true &&
      result.actorType === "registered_bot" &&
      result.kind !== "status" &&
      result.sessionEligible !== false,
  );
}

async function loadStatusRecord(store, { profileId, botAddressHex, fingerprintHash }) {
  const matches = [];
  if (fingerprintHash) {
    if (typeof store.loadStamp !== "function") {
      return { failure: fail("stamp_not_found", "Stamp store cannot load by fingerprint.") };
    }
    matches.push(await maybe(store.loadStamp(fingerprintHash)));
  }
  if (botAddressHex) {
    if (typeof store.loadStampByBotAddress !== "function") {
      return { failure: fail("stamp_not_found", "Stamp store cannot load by bot address.") };
    }
    matches.push(await maybe(store.loadStampByBotAddress(botAddressHex)));
  }
  if (profileId) {
    if (typeof store.loadStampByBotId !== "function") {
      return { failure: fail("stamp_not_found", "Stamp store cannot load by profile id.") };
    }
    matches.push(await maybe(store.loadStampByBotId(profileId)));
  }
  const records = matches.map((item) => item?.record).filter(Boolean);
  if (records.length === 0 || records.length !== matches.length) {
    return { failure: fail("stamp_not_found", "No Thyreos stamp is stored for this bot.") };
  }
  const fingerprint = normalizeHex(records[0].fingerprintHash);
  if (records.some((record) => normalizeHex(record.fingerprintHash) !== fingerprint)) {
    return { failure: fail("stamp_not_found", "Stored stamp is not the current identity for this bot.") };
  }
  if (botAddressHex) {
    const currentAddress = normalizeHex(records[0].botAddress || records[0].identityPreimage?.botAddress);
    if (currentAddress !== botAddressHex) {
      return { failure: fail("stamp_not_found", "No Thyreos stamp is stored for this bot.") };
    }
  }
  if (profileId && botIdOf(records[0]) !== profileId) {
    return { failure: fail("stamp_not_found", "No Thyreos stamp is stored for this bot.") };
  }
  return { record: records[0] };
}

export async function checkRegisteredBotStatus({
  profileId,
  botAddress,
  botAddressHex,
  fingerprintHash,
  store,
  trustedAttestorVkHex,
  denylist = [],
  now = Math.floor(Date.now() / 1000),
} = {}) {
  try {
    assertVerifyOnly({
      profileId,
      botAddress,
      botAddressHex,
      fingerprintHash,
      store,
      trustedAttestorVkHex,
      denylist,
    });
  } catch (err) {
    return fail(err.code || "signing_key_refused", err.message);
  }

  if (
    botAddressHex != null &&
    botAddressHex !== "" &&
    botAddress != null &&
    botAddress !== "" &&
    normalizeHex(botAddressHex) !== normalizeHex(botAddress)
  ) {
    return fail("bad_request", "botAddressHex and botAddress conflict.");
  }
  const resolvedAddress = botAddressHex || botAddress || null;
  if (!profileId && !resolvedAddress && !fingerprintHash) {
    return fail("bad_request", "A profileId, bot Thyreos address, or current fingerprintHash is required.");
  }
  if (!store || (typeof store.loadStamp !== "function" && typeof store.loadStampByBotId !== "function" && typeof store.loadStampByBotAddress !== "function")) {
    return fail("stamp_not_found", "Stamp store is missing.");
  }

  let loaded;
  try {
    loaded = await loadStatusRecord(store, {
      profileId: profileId || null,
      botAddressHex: resolvedAddress ? normalizeHex(resolvedAddress) : null,
      fingerprintHash: fingerprintHash ? normalizeHex(fingerprintHash) : null,
    });
  } catch (err) {
    return fail(err.code === "gate_unconfigured" ? err.code : "gate_unconfigured", err.message || "Stamp store is unreadable.");
  }
  if (loaded.failure) return loaded.failure;

  const validated = await validateStoredStamp({
    record: loaded.record,
    store,
    trustedAttestorVkHex,
    denylist,
    now,
  });
  if (!validated.ok) return validated;

  return {
    ok: true,
    kind: "status",
    sessionEligible: false,
    actorType: "registered_bot_status",
    ...stampSuccessFields(validated),
  };
}

export async function verifyRegisteredBot({
  botPublicKeyHex,
  botProof,
  now = Math.floor(Date.now() / 1000),
  store,
  replayStore,
  trustedAttestorVkHex,
  denylist = [],
  verifyOnChain = false,
  fetchImpl = globalThis.fetch,
  proofSkewSeconds = DEFAULT_PROOF_SKEW_SECONDS,
  expectedAction,
  expectedCommitment,
  expectedNonce,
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

  if (expectedAction && botProof?.action !== expectedAction) {
    return fail("bad_bot_proof", "Bot proof action does not match the expected action.");
  }
  if (expectedCommitment != null && expectedCommitment !== "") {
    if (normalizeHex(botProof?.commitment) !== normalizeHex(expectedCommitment)) {
      return fail("bad_bot_proof", "Bot proof commitment does not match the bound commitment.");
    }
  }
  if (expectedNonce != null && expectedNonce !== "") {
    if (Number(botProof?.nonce) !== Number(expectedNonce)) {
      return fail("bad_bot_proof", "Bot proof nonce does not match the bound submit nonce.");
    }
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
  try {
    if (typeof store.loadStampByBotAddress === "function") {
      loaded = await maybe(store.loadStampByBotAddress(botAddressHex));
    }
    if (!loaded && botProof?.fingerprintHash && typeof store.loadStamp === "function") {
      loaded = await maybe(store.loadStamp(botProof.fingerprintHash));
    }
  } catch (err) {
    return fail(err.code === "gate_unconfigured" ? err.code : "gate_unconfigured", err.message || "Stamp store is unreadable.");
  }
  if (!loaded || !loaded.record) {
    return fail("stamp_not_found", "No Thyreos stamp is stored for this bot.");
  }
  const record = loaded.record;
  const currentFingerprint = normalizeHex(record.fingerprintHash);
  if (botProof?.fingerprintHash && normalizeHex(botProof.fingerprintHash) !== currentFingerprint) {
    return fail("stamp_not_found", "No Thyreos stamp is stored for this bot.");
  }

  const validated = await validateStoredStamp({
    record,
    store,
    trustedAttestorVkHex,
    denylist,
    now,
    expectedBotAddressHex: botAddressHex,
  });
  if (!validated.ok) return validated;
  if (botProof?.fingerprintHash && denylistHas(validated.combinedDenylist, botProof.fingerprintHash)) {
    return fail("denied", "Fingerprint is on the denylist.");
  }

  const nowN = validated.nowN;
  const proofTs = Number(botProof?.timestamp);
  const skew = Number(proofSkewSeconds);
  if (!Number.isInteger(proofTs) || Math.abs(nowN - proofTs) > skew) {
    return fail("proof_expired", "Bot proof timestamp is outside the allowed skew.");
  }
  const proofNonce = proofNonceOf(botProof);
  let proofMessage;
  try {
    proofMessage = buildBotAuthMessage({
      action: botProof.action,
      proofNonce,
      timestamp: proofTs,
      botAddressHex,
      thyreosChainId: PINNED_CHAIN_ID,
      commitment: botProof.commitment,
      submitNonce: submitNonceOf(botProof),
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

  if (!replayStoreUsable(replayStore)) {
    return fail("replay_store_required", "A usable replay store is required.");
  }
  const consumed = await consumeReplayProof(replayStore, {
    botAddressHex,
    proofNonce,
    proofSkewSeconds: skew,
  });
  if (!consumed.ok) {
    return fail(consumed.code || "proof_replayed", consumed.reason);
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

  return {
    ok: true,
    actorType: "registered_bot",
    sessionEligible: true,
    botPublicKeyHex: bytesToHex(botPublicKey),
    ...stampSuccessFields(validated),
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
  if (env.AGENTBV_STAMP_STORE_JSON != null && env.AGENTBV_STAMP_STORE_JSON !== "") {
    const { createSnapshotStampStore } = await import("./stampStore.mjs");
    return createSnapshotStampStore(env.AGENTBV_STAMP_STORE_JSON);
  }
  return null;
}

export async function handleAgentBvGateVerify(request, env = {}, { fetchImpl, replayStore } = {}) {
  const trusted = String(env.TRUSTED_ATTESTOR_VK_HEX || "").trim();
  let store;
  try {
    store = await resolveGateStore(env);
  } catch {
    return jsonResponse(503, {
      ok: false,
      code: "gate_unconfigured",
      error: "Registered-bot gate store is unreadable.",
    });
  }
  if (!trusted || !store) {
    return jsonResponse(503, {
      ok: false,
      code: "gate_unconfigured",
      error: "Registered-bot gate is not configured.",
    });
  }
  if (!replayStoreUsable(replayStore)) {
    return jsonResponse(503, {
      ok: false,
      code: "gate_unconfigured",
      error: "Registered-bot replay guard is not configured.",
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
    if (!Array.isArray(denylist)) {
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
    replayStore,
    trustedAttestorVkHex: trusted,
    denylist,
    verifyOnChain: body.verifyOnChain === true,
    fetchImpl: fetchImpl || globalThis.fetch,
    expectedAction: body.botProof?.action,
    expectedCommitment: body.botProof?.commitment,
    expectedNonce: body.botProof?.action === "anchor" ? body.botProof?.nonce : undefined,
  });
  if (result.ok) {
    return jsonResponse(200, result);
  }
  const status = result.code === "signing_key_refused" || result.code === "bad_request" ? 400 : 403;
  return jsonResponse(status, result);
}
