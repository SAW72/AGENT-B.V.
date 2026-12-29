/**
 * Testnet-only Thyreos ML-DSA-87 transfer and handshake signer.
 * Verified against live Thyreos testnet transfer tx ebe8b063...43e7b35:
 *   payload (120 bytes) = chainId(32) || sender(32) || to(32) || amount_u128le(16) || nonce_u64le(8)
 *   txId = taggedSha3("l1f/tx-id/v1", payload)
 *   signature = ML-DSA-87(payload, context="l1f/tx/v1")
 * Handshake matches apps/thyreos-test-app/shared/thyreos-client/wallet.mjs:
 *   message (73 bytes) = utf8("challenge") || chainId(32) || challengeNonce(32)
 *   signature = ML-DSA-87(message, context="l1f/p2p/v1")
 *
 * No keys live in this repo. Keys are never logged or serialized.
 */

import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  HANDSHAKE_CONTEXT,
  HANDSHAKE_MESSAGE_LEN,
  HANDSHAKE_PREFIX,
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

const textEncoder = new TextEncoder();

export function buildHandshakeMessage({ chainId = PINNED_CHAIN_ID, challengeNonce }) {
  const chainHex = normalizeHex(chainId, 32);
  if (chainHex !== PINNED_CHAIN_ID) {
    throw Object.assign(new Error("Refusing to build handshake for non-pinned chainId."), {
      code: "wrong_network",
    });
  }
  const nonceHex = normalizeHex(challengeNonce, 32);
  if (!nonceHex) {
    throw Object.assign(new Error("Challenge nonce must be 32 bytes hex."), {
      code: "invalid_challenge",
    });
  }
  const prefix = textEncoder.encode(HANDSHAKE_PREFIX);
  const message = new Uint8Array(HANDSHAKE_MESSAGE_LEN);
  message.set(prefix, 0);
  message.set(hexToBytes(chainHex), prefix.length);
  message.set(hexToBytes(nonceHex), prefix.length + 32);
  return message;
}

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
    signHandshake({ challengeNonce, chainId: reqChain = PINNED_CHAIN_ID }) {
      const message = buildHandshakeMessage({ chainId: reqChain, challengeNonce });
      const signature = signMlDsa87(sk, pk, message, HANDSHAKE_CONTEXT);
      if (!verifyMlDsa87(pk, message, signature, HANDSHAKE_CONTEXT)) {
        throw new Error("Handshake signature failed self-verification.");
      }
      return {
        message,
        signatureHex: bytesToHex(signature),
      };
    },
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

export function createDisabledLiveBroadcaster() {
  return Object.freeze({
    liveEnabled: false,
    async submitTransfer() {
      throw Object.assign(
        new Error("Live payout broadcast is disabled (LIVE_PAYOUT_ENABLED is false)."),
        { code: "live_payout_disabled", retryable: false },
      );
    },
  });
}


const SEED_LEN = 32;

/**
 * Derive the ML-DSA-87 payout keypair from a 32-byte seed.
 * A hex seed is 64 characters, which fits the Cloudflare Worker secret limit of 5 KB.
 * The expanded public key (5184 hex chars) and secret key (9792 hex chars) do not.
 */
export function createTestnetSignerFromSeed({
  seed,
  expectedAddress = null,
  networkId = PINNED_NETWORK_ID,
  chainId = PINNED_CHAIN_ID,
}) {
  const seedBytes = seed instanceof Uint8Array ? new Uint8Array(seed) : hexToBytes(seed);
  if (!seedBytes || seedBytes.length !== SEED_LEN) {
    throw Object.assign(new Error('Payout signer seed must be exactly 32 bytes.'), {
      code: 'invalid_signer_seed',
    });
  }
  const keys = ml_dsa87.keygen(seedBytes);
  const signer = createTestnetSigner({
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    networkId,
    chainId,
  });
  if (expectedAddress) {
    const pinned = normalizeHex(expectedAddress, THYREOS_ADDRESS_LEN);
    if (!pinned || pinned !== signer.address) {
      throw Object.assign(new Error('Derived payout address does not match the pinned expected address.'), {
        code: 'signer_address_mismatch',
      });
    }
  }
  return signer;
}
