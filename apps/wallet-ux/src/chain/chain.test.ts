import { describe, expect, it } from "vitest"
import { decodeAddress, parseAddressHex } from "./addressCodec"
import { encodeStampBody, signedStampMessage } from "./canonical"
import { createMlDsa87PreviewSigner } from "./signerAdapter"
import { baseSepoliaAdapter, refuseMainnetChain, selectChainAdapter, thyreosAdapter } from "./index"

const PINNED_BODY =
  "011111111111111111111111111111111111111111111111111111111111111111344a010000000000222222222222222222222222222222222222222222222222222222222222222209626f742d616c706861010100030100f1536500000000804255650000000007000000000000000300000000000000333333333333333333333333333333333333333333333333333333333333333300"

function bytes(length: number, fill: number) {
  return new Uint8Array(length).fill(fill)
}

const sample = {
  thyreosChainId: bytes(32, 0x11),
  sourceChainId: 84532n,
  fingerprintHash: bytes(32, 0x22),
  botId: "bot-alpha",
  tier: 3,
  insurance: 1,
  issuedAt: 1_700_000_000n,
  expiresAt: 1_700_086_400n,
  sequence: 7n,
  allowlistEpoch: 3n,
  attestor: bytes(32, 0x33),
}

describe("chain adapters", () => {
  it("keeps Base Sepolia as the default and Thyreos off", () => {
    expect(selectChainAdapter().id).toBe("base-sepolia")
    expect(baseSepoliaAdapter.enabled).toBe(true)
    expect(baseSepoliaAdapter.chainId).toBe(84532)
    expect(thyreosAdapter.enabled).toBe(false)
    expect(thyreosAdapter.checkpointFinalityBlocks).toBe(100)
    expect(thyreosAdapter.quorumThreshold).toBe(3)
    expect(thyreosAdapter.quorumSeats).toBe(5)
    expect(() => selectChainAdapter("thyreos")).toThrow(/thyreos_adapter_disabled/)
    expect(selectChainAdapter("thyreos", { allowThyreos: true }).enabled).toBe(true)
    expect(() => refuseMainnetChain(1)).toThrow(/mainnet_refused/)
    expect(() => refuseMainnetChain(8453)).toThrow(/mainnet_refused/)
  })

  it("refuses to pad or truncate addresses", () => {
    expect(decodeAddress(bytes(20, 1)).family).toBe("evm")
    expect(decodeAddress(bytes(32, 2)).family).toBe("thyreos")
    expect(() => decodeAddress(bytes(21, 1))).toThrow(/address_length_refused/)
    expect(() => decodeAddress(new Uint8Array(32))).toThrow(/address_length_refused/)
    expect(() => parseAddressHex(`0x${"ab".repeat(20)}00`)).toThrow(/address_length_refused/)
    expect(parseAddressHex(`0x${"ab".repeat(20)}`).bytes.length).toBe(20)
    expect(parseAddressHex("AB".repeat(32)).bytes.length).toBe(32)
  })

  it("matches the Python stamp body and previews ML-DSA-87 in plain text", () => {
    const body = encodeStampBody(sample)
    expect([...body].map((part) => part.toString(16).padStart(2, "0")).join("")).toBe(PINNED_BODY)
    const signer = createMlDsa87PreviewSigner()
    const preview = signer.preview(sample)
    expect(preview).toContain("Algorithm: ML-DSA-87")
    expect(preview).toContain("Domain: abv/stamp/v1")
    expect(preview).toContain("Prehash: none")
    expect(preview).toContain("This preview is not a signature.")
    expect(preview).not.toContain("seed")
    const message = [...signedStampMessage(body)].map((part) => part.toString(16).padStart(2, "0")).join("")
    expect(preview).toContain(message)
    expect(message.startsWith("6162762f7374616d702f7631004d4c2d4453412d383700")).toBe(true)
    expect(() => signer.sign()).toThrow(/hardware_signer_required/)
  })
})
