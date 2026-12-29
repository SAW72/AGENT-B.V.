/**
 * Testnet-only Thyreos ML-DSA-87 transfer signer.
 * Verified against live Thyreos testnet transfer tx ebe8b063...43e7b35:
 *   payload (120 bytes) = chainId(32) || sender(32) || to(32) || amount_u128le(16) || nonce_u64le(8)
 *   txId = taggedSha3("l1f/tx-id/v1", payload)
 *   signature = ML-DSA-87(payload, context="l1f/tx/v1")
 *
 * No keys live in this repo. Keys are never logged or serialized.
 */

import {
  ML_DSA_87_PUBLIC_KEY_LEN,
  ML_DSA_87_SECRET_KEY_LEN,
  PINNED_CHAIN_ID,
  PINNED_NETWORK_ID,
  THYREOS_ADDRESS_LEN,
  TRANSFER_CONTEXT,
  TX_PAYLOAD_LEN,
} from "./constants.mjs";
import {
  bytesToHex,
  computeTransferTxId,
  deriveThyreosAddress,
  hexToBytes,
  isAllZeroHex,
  normalizeHex,
  signMlDsa87,
  u128le,
  u64le,
  verifyMlDsa87,
} from "./crypto.mjs";

export function buildTransferPayload({ chainId, sender, to, amount, nonce }) {
  const chainHex = normalizeHex(chainId, 32);
  if (chainHex !== PINNED_CHAIN_ID) {
    throw Object.assign(new Error("Refusing to build transfer for non-pinned chainId."), {
      code: "wrong_network",
    });
  }
  const senderHex = normalizeHex(sender, THYREOS_ADDRESS_LEN);
  const toHex = normalizeHex(to, THYREOS_ADDRESS_LEN);
  if (!senderHex || isAllZeroHex(senderHex) || !toHex || isAllZeroHex(toHex)) {
    throw Object.assign(new Error("Invalid sender or recipient address."), {
      code: "invalid_address",
    });
  }
  const amt = typeof amount === "bigint" ? amount : BigInt(amount);
  if (amt <= 0n || amt > (1n << 128n) - 1n) {
    throw Object.assign(new Error("Transfer amount must be a positive u128 integer."), {
      code: "invalid_amount",
    });
  }
  const n = typeof nonce === "bigint" ? nonce : BigInt(nonce);
  if (n < 0n || n > 0xffffffffffffffffn) {
    throw Object.assign(new Error("Transfer nonce must be a u64 integer."), {
      code: "invalid_nonce",
    });
  }
  const payload = new Uint8Array(TX_PAYLOAD_LEN);
  payload.set(hexToBytes(chainHex), 0);
  payload.set(hexToBytes(senderHex), 32);
  payload.set(hexToBytes(toHex), 64);
  payload.set(u128le(amt), 96);
  payload.set(u64le(n), 112);
  return payload;
}

export function createTestnetSigner({
  publicKey,
  secretKey,
  networkId = PINNED_NETWORK_ID,
  chainId = PINNED_CHAIN_ID,
}) {
  if (Number(networkId) !== PINNED_NETWORK_ID || normalizeHex(chainId, 32) !== PINNED_CHAIN_ID) {
    throw Object.assign(new Error("Signer is pinned strictly to Thyreos testnet 19741."), {
      code: "wrong_network",
    });
  }
  const pk = publicKey instanceof Uint8Array ? new Uint8Array(publicKey) : hexToBytes(publicKey);
  const sk = secretKey instanceof Uint8Array ? new Uint8Array(secretKey) : hexToBytes(secretKey);
  if (pk.length !== ML_DSA_87_PUBLIC_KEY_LEN || sk.length !== ML_DSA_87_SECRET_KEY_LEN) {
    throw new Error("Invalid ML-DSA-87 signer key lengths.");
  }
  const address = deriveThyreosAddress(pk);
  const publicKeyHex = bytesToHex(pk);

  return Object.freeze({
    networkId: PINNED_NETWORK_ID,
    chainId: PINNED_CHAIN_ID,
    address,
    publicKeyHex,
    signTransfer({ to, amount, nonce, networkId: reqNet = PINNED_NETWORK_ID, chainId: reqChain = PINNED_CHAIN_ID }) {
      if (Number(reqNet) !== PINNED_NETWORK_ID || normalizeHex(reqChain, 32) !== PINNED_CHAIN_ID) {
        throw Object.assign(new Error("Refusing to sign transfer outside pinned Thyreos testnet."), {
          code: "wrong_network",
        });
      }
      const payload = buildTransferPayload({
        chainId: PINNED_CHAIN_ID,
        sender: address,
        to,
        amount,
        nonce,
      });
      const txId = computeTransferTxId(payload);
      const signature = signMlDsa87(sk, pk, payload, TRANSFER_CONTEXT);
      if (!verifyMlDsa87(pk, payload, signature, TRANSFER_CONTEXT)) {
        throw new Error("Transfer signature failed self-verification.");
      }
      return {
        tx: txId,
        chainId: PINNED_CHAIN_ID,
        networkId: PINNED_NETWORK_ID,
        sender: address,
        to: normalizeHex(to, THYREOS_ADDRESS_LEN),
        amount: BigInt(amount).toString(),
        nonce: Number(nonce),
        payloadHex: bytesToHex(payload),
        verifyingKeyHex: publicKeyHex,
        signatureHex: bytesToHex(signature),
      };
    },
    toJSON() {
      return { address, networkId: PINNED_NETWORK_ID, chainId: PINNED_CHAIN_ID };
    },
  });
}

/**
 * Default live broadcaster: intentionally disabled until the HTTP /v1/submit JSON schema
 * is verified against testnet.thyreos.dev and LIVE_PAYOUT_ENABLED is explicitly enabled.
 */
export function createDisabledLiveBroadcaster() {
  return Object.freeze({
    liveEnabled: false,
    async submitTransfer() {
      throw Object.assign(
        new Error(
          "Live payout broadcast is disabled until /v1/submit wire format is verified and LIVE_PAYOUT_ENABLED is enabled.",
        ),
        { code: "live_payout_disabled", retryable: false },
      );
    },
  });
}
