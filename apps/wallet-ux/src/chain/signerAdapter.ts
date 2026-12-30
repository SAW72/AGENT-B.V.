import { bytesToHex, encodeStampBody, signedStampMessage, type StampFields } from "./canonical"

/**
 * Plain-text preview of an ML-DSA-87 stamp. This adapter never holds a seed
 * and never returns a signature. The attestor signs on offline hardware.
 */
export type SignerAdapter = {
  algorithm: "ML-DSA-87"
  preview(stamp: StampFields): string
  sign(): never
}

export function createMlDsa87PreviewSigner(): SignerAdapter {
  return {
    algorithm: "ML-DSA-87",
    preview(stamp) {
      const body = encodeStampBody(stamp)
      const message = signedStampMessage(body)
      return [
        "Agent BV stamp v1",
        "Algorithm: ML-DSA-87",
        "Domain: abv/stamp/v1",
        "Context: abv/stamp/v1",
        "Prehash: none",
        "Verifying key length: 2592",
        "Signature length: 4627",
        `Source chain: ${stamp.sourceChainId.toString()}`,
        `Bot: ${stamp.botId}`,
        `Tier: ${stamp.tier}`,
        `Insurance: ${stamp.insurance}`,
        `Issued at: ${stamp.issuedAt.toString()}`,
        `Expires at: ${stamp.expiresAt.toString()}`,
        `Sequence: ${stamp.sequence.toString()}`,
        `Allowlist epoch: ${stamp.allowlistEpoch.toString()}`,
        `Canonical message: ${bytesToHex(message)}`,
        "The signing key stays on the offline or hardware attestor.",
        "This preview is not a signature.",
      ].join("\n")
    },
    sign() {
      throw new Error("hardware_signer_required")
    },
  }
}
