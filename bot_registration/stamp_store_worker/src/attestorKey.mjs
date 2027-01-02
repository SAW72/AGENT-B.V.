/**
 * Agent BV attestor VERIFY (public) key publication.
 * Reads the public key from config (ATTESTOR_VK_B64). Never reads, generates,
 * or handles a private or signing key.
 */

import { sha256 } from "@noble/hashes/sha2.js";

export const ATTESTOR_KEY_PATH = "/.well-known/agentbv-attestor.json";
export const ATTESTOR_KEY_FORMAT_VERSION = 1;
export const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
export const ML_DSA_87_PUBLIC_KEY_B64_CHARS = 3456;

function bytesToHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * Decode a canonical standard base64 string. Returns null when the input is
 * not canonical base64 (bad alphabet, bad padding, or non-zero pad bits).
 */
export function decodeCanonicalBase64(text) {
  if (typeof text !== "string") return null;
  if (text.length === 0 || text.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  let binary;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  let encoded = "";
  for (const b of bytes) encoded += String.fromCharCode(b);
  if (btoa(encoded) !== text) return null;
  return bytes;
}

/**
 * Build the published key document from the configured base64 value.
 * Returns { ok: true, document } or { ok: false } when unset or invalid.
 */
export function buildAttestorKeyDocument(configured) {
  if (typeof configured !== "string") return { ok: false };
  const text = configured.trim();
  if (text.length !== ML_DSA_87_PUBLIC_KEY_B64_CHARS) return { ok: false };
  const bytes = decodeCanonicalBase64(text);
  if (!bytes || bytes.length !== ML_DSA_87_PUBLIC_KEY_BYTES) return { ok: false };
  return {
    ok: true,
    document: {
      version: ATTESTOR_KEY_FORMAT_VERSION,
      keyId: bytesToHex(sha256(bytes)),
      keyIdAlgorithm: "SHA-256",
      algorithm: "ML-DSA-87",
      encoding: "base64",
      publicKeyBytes: ML_DSA_87_PUBLIC_KEY_BYTES,
      publicKey: text,
    },
  };
}
