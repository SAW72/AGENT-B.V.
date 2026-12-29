/**
 * Idempotent Agent BV batch stamp issuer.
 * Attestor signing stays in the injected signStamp callback.
 * The durable store receives verifying material only.
 */

import {
  PINNED_CHAIN_ID,
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SIGNATURE_LEN,
} from "../shared/thyreos-client/version.mjs";
import {
  bytesToHex,
  deriveThyreosAddress,
  hexToBytes,
  verifyWithContext,
} from "../shared/thyreos-client/wallet.mjs";
import {
  BASE_SEPOLIA_CHAIN_ID,
  buildAgentBvStamp,
  encodeStampBody,
  stampCommitmentHex,
} from "./agentBvStamp.mjs";
import {
  BASE_SEPOLIA_ERC8004_REGISTRY,
  STAMP_RENEWAL_WINDOW_SECONDS,
  STAMP_TTL_SECONDS,
  assertVerifyOnly,
  computeBotIdentityFingerprint,
} from "./botIdentity.mjs";

export const STAMP_CONTEXT = "abv/stamp/v1";
const REGISTRY_WITH_PREFIX = `0x${BASE_SEPOLIA_ERC8004_REGISTRY}`;
const textEncoder = new TextEncoder();

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function normalizeHex(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
}

function registryMatches(to) {
  return normalizeHex(to) === BASE_SEPOLIA_ERC8004_REGISTRY;
}

export function signedStampMessage(body) {
  const domain = textEncoder.encode(STAMP_CONTEXT);
  const algo = textEncoder.encode("ML-DSA-87");
  const out = new Uint8Array(domain.length + 1 + algo.length + 1 + body.length);
  out.set(domain, 0);
  out[domain.length] = 0;
  out.set(algo, domain.length + 1);
  out[domain.length + 1 + algo.length] = 0;
  out.set(body, domain.length + 1 + algo.length + 1);
  return out;
}

function lookupAgentId(profileId, baseAgentIds) {
  if (Array.isArray(baseAgentIds)) {
    const row = baseAgentIds.find((item) => item && item.profileId === profileId);
    return row ? row.agentId : undefined;
  }
  if (baseAgentIds && typeof baseAgentIds === "object") {
    return baseAgentIds[profileId];
  }
  return undefined;
}

function resolveAgentId(registration, baseAgentIds, allowProvisionalForTest) {
  const profileId = registration.profileId;
  const minted = lookupAgentId(profileId, baseAgentIds);
  if (minted !== undefined && minted !== null && minted !== "") {
    return minted;
  }
  const provisional = registration?.dryRun?.call?.provisionalAgentId;
  if (provisional !== undefined && provisional !== null && provisional !== "") {
    if (!allowProvisionalForTest) {
      throw fail(
        "provisional_agent_id_refused",
        "Refusing dryRun.call.provisionalAgentId. Pass a minted Base Sepolia agent id.",
      );
    }
    return provisional;
  }
  throw fail("missing_agent_id", `Missing Base Sepolia ERC-8004 agent id for ${profileId}.`);
}

function lookupVerifyingKey(profileId, botVerifyingKeys) {
  if (!botVerifyingKeys || typeof botVerifyingKeys !== "object") {
    throw fail("missing_bot_key", "botVerifyingKeys map is required.");
  }
  assertVerifyOnly(botVerifyingKeys);
  const value = botVerifyingKeys[profileId];
  if (!value) throw fail("missing_bot_key", `Missing ML-DSA-87 verifying key for ${profileId}.`);
  const hex = normalizeHex(typeof value === "string" ? value : bytesToHex(value));
  if (hex.length !== ML_DSA_87_PUBLIC_KEY_LEN * 2) {
    throw fail("bad_verifying_key", "Bot verifying key must be 2592 bytes.");
  }
  return hex;
}

function identityMatches(record, identityPreimage) {
  const left = record?.identityPreimage || {};
  return (
    left.profileId === identityPreimage.profileId &&
    left.botAddress === identityPreimage.botAddress &&
    String(left.erc8004AgentId) === String(identityPreimage.erc8004AgentId) &&
    normalizeHex(left.erc8004Registry) === identityPreimage.erc8004Registry &&
    Number(left.sourceChainId) === Number(identityPreimage.sourceChainId)
  );
}

function isExpired(record, now) {
  const expiresAt = Number(record?.stamp?.expiresAt);
  return !Number.isFinite(expiresAt) || now >= expiresAt;
}

function inRenewalWindow(record, now) {
  const expiresAt = Number(record?.stamp?.expiresAt);
  if (!Number.isFinite(expiresAt)) return true;
  return expiresAt - now <= STAMP_RENEWAL_WINDOW_SECONDS;
}

async function resolveSubmitter(anchorSubmitter) {
  if (!anchorSubmitter) return null;
  if (typeof anchorSubmitter === "function") {
    return {
      submit: anchorSubmitter,
      getTransaction: null,
    };
  }
  return {
    submit:
      anchorSubmitter.submitZeroAmountAnchor?.bind(anchorSubmitter) ||
      anchorSubmitter.submit?.bind(anchorSubmitter) ||
      null,
    getTransaction: anchorSubmitter.getTransaction?.bind(anchorSubmitter) || null,
  };
}

async function readOnChain(submitter, txHash) {
  if (!submitter?.getTransaction || !txHash) return null;
  return submitter.getTransaction(txHash);
}

function onChainCommitment(tx) {
  if (!tx) return null;
  if (typeof tx.commitment === "string" && tx.commitment) return normalizeHex(tx.commitment);
  return null;
}

function publicResult(entry) {
  const out = { ...entry };
  delete out.signature;
  delete out.secretKey;
  delete out.seed;
  return out;
}

export async function issueBotStamps({
  registrations,
  baseAgentIds,
  botVerifyingKeys,
  attestorVerifyingKeyHex,
  signStamp,
  anchorSubmitter,
  store,
  now = Math.floor(Date.now() / 1000),
  dryRun = false,
  renew = false,
  allowProvisionalForTest = false,
  allowlistEpoch = 1,
  anchorWallet = null,
} = {}) {
  assertVerifyOnly({
    registrations,
    baseAgentIds,
    botVerifyingKeys,
    attestorVerifyingKeyHex,
  });
  if (!Array.isArray(registrations)) {
    throw fail("bad_registrations", "registrations must be an array.");
  }
  if (!store || typeof store.putRecord !== "function" || typeof store.loadStamp !== "function") {
    throw fail("bad_store", "A durable stamp store is required.");
  }
  const attestorVkHex = normalizeHex(attestorVerifyingKeyHex);
  if (attestorVkHex.length !== ML_DSA_87_PUBLIC_KEY_LEN * 2) {
    throw fail("bad_verifying_key", "Attestor verifying key must be 2592 bytes.");
  }
  const attestorVk = hexToBytes(attestorVkHex);
  const attestorAddress = bytesToHex(deriveThyreosAddress(attestorVk));
  if (typeof signStamp !== "function") {
    throw fail("sign_stamp_required", "signStamp callback is required.");
  }
  const submitter = await resolveSubmitter(anchorSubmitter);
  const issuedAt = Number(now);
  const results = [];
  const counts = { issued: 0, skipped: 0, pending: 0, failed: 0 };

  for (const registration of registrations) {
    const profileId = registration?.profileId;
    try {
      assertVerifyOnly(registration);
      if (!profileId) throw fail("bad_bot_id", "Each registration needs a profileId.");
      const chainId = Number(registration.chainId);
      if (chainId === 1 || chainId === 8453) {
        throw fail("mainnet_refused", "Mainnet chain ids 1 and 8453 are refused.");
      }
      if (chainId !== BASE_SEPOLIA_CHAIN_ID) {
        throw fail("wrong_chain", "Registration chainId must be Base Sepolia 84532.");
      }
      if (!registryMatches(registration.to)) {
        throw fail(
          "wrong_registry",
          `Registration to must be ${REGISTRY_WITH_PREFIX}.`,
        );
      }

      const agentId = resolveAgentId(registration, baseAgentIds, allowProvisionalForTest);
      const botVkHex = lookupVerifyingKey(profileId, botVerifyingKeys);
      const botAddressHex = bytesToHex(deriveThyreosAddress(hexToBytes(botVkHex)));
      const identity = computeBotIdentityFingerprint({
        profileId,
        botAddressHex,
        erc8004RegistryHex: BASE_SEPOLIA_ERC8004_REGISTRY,
        erc8004AgentId: agentId,
        sourceChainId: BASE_SEPOLIA_CHAIN_ID,
      });

      const existing =
        (await store.loadStamp(identity.fingerprintHex)) ||
        (await store.loadStampByBotId(profileId));
      const existingRecord = existing?.record || null;
      let sequence = 1;
      let priorSequence = null;
      let history = [];

      if (existingRecord && identityMatches(existingRecord, identity.identityPreimage)) {
        const denied = Number(existingRecord.stamp?.denied) === 1;
        const expired = isExpired(existingRecord, issuedAt);
        const renewalNeeded = renew || expired || inRenewalWindow(existingRecord, issuedAt);
        if (!denied && !renewalNeeded && existingRecord.txHash) {
          const tx = await readOnChain(submitter, existingRecord.txHash);
          if (tx && tx.included === true) {
            const commit = onChainCommitment(tx);
            if (commit && commit === normalizeHex(existingRecord.commitmentHex)) {
              counts.skipped += 1;
              results.push(
                publicResult({
                  profileId,
                  status: "skipped_already_anchored",
                  fingerprintHash: identity.fingerprintHex,
                  txHash: existingRecord.txHash,
                  commitmentHex: existingRecord.commitmentHex,
                  sequence: existingRecord.stamp?.sequence ?? null,
                }),
              );
              continue;
            }
            throw fail("commitment_mismatch", "On-chain commitment does not match the stored stamp.");
          }
          if (!tx || tx.included === false) {
            counts.pending += 1;
            results.push(
              publicResult({
                profileId,
                status: "pending_on_chain",
                fingerprintHash: identity.fingerprintHex,
                txHash: existingRecord.txHash,
                commitmentHex: existingRecord.commitmentHex,
                sequence: existingRecord.stamp?.sequence ?? null,
              }),
            );
            continue;
          }
        }
        if (renewalNeeded || denied) {
          const oldSequence = Number(existingRecord.stamp?.sequence ?? 0);
          sequence = oldSequence + 1;
          priorSequence = oldSequence;
          history = Array.isArray(existingRecord.history) ? existingRecord.history.slice() : [];
          history.push({
            sequence: oldSequence,
            commitmentHex: existingRecord.commitmentHex,
            txHash: existingRecord.txHash,
            expiresAt: existingRecord.stamp?.expiresAt ?? null,
          });
        } else if (!existingRecord.txHash && dryRun) {
          sequence = Number(existingRecord.stamp?.sequence ?? 1);
          priorSequence = existingRecord.priorSequence ?? null;
        }
      } else if (existingRecord && existingRecord.botId === profileId) {
        const oldSequence = Number(existingRecord.stamp?.sequence ?? 0);
        sequence = oldSequence + 1;
        priorSequence = oldSequence;
      }

      const expiresAt = issuedAt + STAMP_TTL_SECONDS;
      const built = buildAgentBvStamp({
        botId: profileId,
        fingerprint: identity.fingerprintHex,
        sourceChainId: BASE_SEPOLIA_CHAIN_ID,
        attestorHex: attestorAddress,
        issuedAt,
        expiresAt,
        sequence,
        allowlistEpoch,
        denied: 0,
        erc8004: {
          agentId,
          registry: BASE_SEPOLIA_ERC8004_REGISTRY,
        },
        thyreosChainId: PINNED_CHAIN_ID,
      });
      const body = encodeStampBody(built.stamp);
      const message = signedStampMessage(body);
      const signature = await signStamp(message, STAMP_CONTEXT);
      if (!(signature instanceof Uint8Array) || signature.length !== ML_DSA_87_SIGNATURE_LEN) {
        throw fail("bad_signature", "signStamp must return a 4627-byte ML-DSA-87 signature.");
      }
      const selfOk = verifyWithContext(attestorVk, message, signature, STAMP_CONTEXT);
      if (!selfOk) {
        throw fail("self_verify_failed", "Attestor signature failed ML-DSA-87 self-verify.");
      }

      const commitmentHex = stampCommitmentHex(body);
      let txHash = null;
      let blockHeight = null;
      let anchoredAt = null;
      if (!dryRun) {
        if (!submitter?.submit) {
          throw fail("anchor_submitter_required", "anchorSubmitter is required unless dryRun is true.");
        }
        const submitted = await submitter.submit({
          wallet: anchorWallet,
          commitmentHex,
        });
        txHash = normalizeHex(submitted?.tx || submitted?.txHash || submitted);
        if (txHash.length !== 64) {
          throw fail("anchor_failed", "Anchor submitter did not return a 32-byte tx hash.");
        }
        if (submitter.getTransaction) {
          try {
            const tx = await submitter.getTransaction(txHash);
            if (tx && Number.isFinite(Number(tx.blockHeight ?? tx.height))) {
              blockHeight = Number(tx.blockHeight ?? tx.height);
            }
          } catch {
            // Inclusion can lag. Persist the tx hash so a rerun does not duplicate.
          }
        }
        anchoredAt = issuedAt;
      }

      const record = {
        botId: profileId,
        botAddress: botAddressHex,
        fingerprintHash: identity.fingerprintHex,
        identityPreimage: identity.identityPreimage,
        stamp: {
          thyreosChainId: PINNED_CHAIN_ID,
          sourceChainId: BASE_SEPOLIA_CHAIN_ID,
          fingerprintHash: identity.fingerprintHex,
          botId: profileId,
          scoringMode: 1,
          attestationGrade: 1,
          denied: 0,
          issuedAt,
          expiresAt,
          sequence,
          allowlistEpoch,
          attestor: attestorAddress,
          erc8004: {
            agentId: Number(identity.identityPreimage.erc8004AgentId),
            registry: BASE_SEPOLIA_ERC8004_REGISTRY,
          },
        },
        bodyHex: bytesToHex(body),
        commitmentHex,
        attestorVerifyingKeyHex: attestorVkHex,
        signatureHex: bytesToHex(signature),
        txHash,
        blockHeight,
        anchoredAt,
        priorSequence,
        history,
      };
      assertVerifyOnly(record);
      if (!dryRun) {
        await store.putRecord(record);
      }
      counts.issued += 1;
      results.push(
        publicResult({
          profileId,
          status: dryRun ? "signed_dry_run" : "issued",
          fingerprintHash: identity.fingerprintHex,
          txHash,
          commitmentHex,
          sequence,
          priorSequence,
          bodyHex: record.bodyHex,
        }),
      );
    } catch (err) {
      counts.failed += 1;
      results.push(
        publicResult({
          profileId: profileId || null,
          status: "failed",
          code: err.code || "issue_failed",
          reason: err.message || String(err),
        }),
      );
    }
  }

  return {
    ok: counts.failed === 0,
    counts,
    results,
  };
}
