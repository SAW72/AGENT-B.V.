import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { getAddress, maxUint256, type Hex } from "viem"
import { mnemonicToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import {
  AGENT_BV_BINDING_TYPES,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  LIVE_ESCROW_ADDRESS,
  LIVE_IDENTITY_REGISTRY,
  LIVE_VAULT_ADDRESS,
  MAX_EPOCH_LENGTH_SECONDS,
  MIN_EPOCH_LENGTH_SECONDS,
  PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH,
  PENDING_DISPUTE_HARD_RULE,
  PHASE1_BINDING_CHAIN_ID,
  PHASE1_BINDING_CONFIG,
  RETIRED_ESCROW_ADDRESSES,
  ZERO_ADDRESS,
  assertLiveEscrowAddress,
  buildBindingTypedData,
  canOpenPendingDisputeWindow,
  checkWalletMatchGate,
  computeEpochIndex,
  deriveVersionedBotId,
  isAllowedEscrowAddress,
  isRetiredEscrowAddress,
  Phase1BindingError,
  validateEpochLengthSeconds,
  verifyBindingSignature,
  type BindingMessage,
} from "./index"

const CAST_BOT_ID_10976_V1 = "0x0bf6ee34a7f5bd619fd4a96621adf4f0595591432f72d036530fe6cfcb854330" as Hex
const ZERO_PADDED_10976 = "0x0000000000000000000000000000000000000000000000000000000000002ae0" as Hex

// TEST-ONLY. Well-known Foundry/Anvil dev mnemonic, assembled so this
// file does not embed a private key. Never a real wallet.
const FOUNDRY_ANVIL_MNEMONIC = `${"test ".repeat(11)}junk`.trim()
const ANVIL0_ADDRESS = getAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266")

const ISSUED_AT = 1_700_000_000n
const EXPIRES_AT = ISSUED_AT + 600n

function anvilAccount(addressIndex: number) {
  return mnemonicToAccount(FOUNDRY_ANVIL_MNEMONIC, { addressIndex })
}

function validMessage(overrides: Partial<BindingMessage> = {}): BindingMessage {
  const agentId = overrides.agentId ?? 10976n
  const version = overrides.version ?? 1n
  const botId = overrides.botId ?? deriveVersionedBotId(agentId, version)
  return {
    agentId,
    version,
    botId,
    vault: overrides.vault ?? LIVE_VAULT_ADDRESS,
    escrow: overrides.escrow ?? LIVE_ESCROW_ADDRESS,
    agentWallet: overrides.agentWallet ?? ANVIL0_ADDRESS,
    issuedAt: overrides.issuedAt ?? ISSUED_AT,
    expiresAt: overrides.expiresAt ?? EXPIRES_AT,
  }
}

function expectBindingError(run: () => unknown, code: string) {
  try {
    run()
    throw new Error(`expected Phase1BindingError ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(Phase1BindingError)
    expect((error as Phase1BindingError).code).toBe(code)
  }
}

function expectFailCode(result: { ok: true } | { ok: false; code: string }, code: string) {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error(`expected failure ${code}`)
  expect(result.code).toBe(code)
}

describe("phase 1 config", () => {
  it("pins live Base Sepolia addresses, epoch constants, and the hard rule", () => {
    expect(PHASE1_BINDING_CONFIG.testOnly).toBe(true)
    expect(PHASE1_BINDING_CONFIG.mainnet).toBe(false)
    expect(PHASE1_BINDING_CONFIG.phase).toBe(1)
    expect(PHASE1_BINDING_CONFIG.phase2).toBe("PROPOSAL ONLY")
    expect(PHASE1_BINDING_CHAIN_ID).toBe(84532n)
    expect(LIVE_IDENTITY_REGISTRY).toBe("0x8004A818BFB912233c491871b3d84c89A494BD9e")
    expect(LIVE_VAULT_ADDRESS).toBe("0x1463D664fA467FBCDA4B05443434494f05e565bc")
    expect(LIVE_ESCROW_ADDRESS).toBe("0x3d660502D75f1e97b08c110255921b437A3C4C42")
    expect(RETIRED_ESCROW_ADDRESSES).toEqual([
      "0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c",
      "0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d",
    ])
    expect(PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH).toBe(1)
    expect(DEFAULT_EPOCH_LENGTH_SECONDS).toBe(604_800n)
    expect(MIN_EPOCH_LENGTH_SECONDS).toBe(86_400n)
    expect(MAX_EPOCH_LENGTH_SECONDS).toBe(2_592_000n)
    expect(PENDING_DISPUTE_HARD_RULE).toBe(
      "recovery and hostile transfer share one pending dispute cap per bot per epoch, no arbitrator discretion on a second window.",
    )
  })
})

describe("deriveVersionedBotId", () => {
  it("matches Foundry cast keccak/abi-encode for agentId 10976 version 1", () => {
    expect(deriveVersionedBotId(10976n, 1n)).toBe(CAST_BOT_ID_10976_V1)
  })

  it("is not the bare zero-pad of agentId 10976", () => {
    expect(ZERO_PADDED_10976).toBe("0x0000000000000000000000000000000000000000000000000000000000002ae0")
    expect(deriveVersionedBotId(10976n, 1n)).not.toBe(ZERO_PADDED_10976)
  })

  it("does not provide a zero-pad bytes32(agentId) helper", () => {
    const dir = dirname(fileURLToPath(import.meta.url))
    const sources = [
      "botId.ts",
      "constants.ts",
      "typedData.ts",
      "escrowAllowlist.ts",
      "epoch.ts",
      "walletMatch.ts",
      "errors.ts",
      "index.ts",
    ].map((name) => readFileSync(join(dir, name), "utf8"))
    const joined = sources.join("\n")
    expect(/function\s+zeroPad|function\s+padLeft|export function pad\b/.test(joined)).toBe(false)
    expect(/bytes32\(\s*agentId\s*\)/.test(joined)).toBe(false)
    expect(joined.includes("toHex(agentId")).toBe(false)
  })

  it("fails closed on version 0, a negative version, and a value above maxUint256", () => {
    expectBindingError(() => deriveVersionedBotId(10976n, 0n), "VERSION_OUT_OF_RANGE")
    expectBindingError(() => deriveVersionedBotId(10976n, -1n), "VERSION_OUT_OF_RANGE")
    expectBindingError(() => deriveVersionedBotId(10976n, maxUint256 + 1n), "VERSION_OUT_OF_RANGE")
    expect(deriveVersionedBotId(10976n, maxUint256)).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it("fails closed on a non-84532 chain id or a non-pinned registry", () => {
    expectBindingError(() => deriveVersionedBotId(10976n, 1n, { chainId: 1n }), "WRONG_CHAIN")
    expectBindingError(
      () => deriveVersionedBotId(10976n, 1n, { registry: "0x0000000000000000000000000000000000000001" }),
      "UNPINNED_REGISTRY",
    )
  })

  it("fails closed on a negative agentId or one above maxUint256", () => {
    expectBindingError(() => deriveVersionedBotId(-1n, 1n), "AGENT_ID_OUT_OF_RANGE")
    expectBindingError(() => deriveVersionedBotId(maxUint256 + 1n, 1n), "AGENT_ID_OUT_OF_RANGE")
  })
})

describe("escrow allowlist", () => {
  const retiredA = "0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c"
  const retiredB = "0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d"
  const unknown = "0x0000000000000000000000000000000000000001"

  it("accepts only the live escrow", () => {
    expect(isAllowedEscrowAddress(LIVE_ESCROW_ADDRESS)).toBe(true)
    expect(isAllowedEscrowAddress(LIVE_ESCROW_ADDRESS.toLowerCase())).toBe(true)
    expect(assertLiveEscrowAddress(LIVE_ESCROW_ADDRESS.toLowerCase())).toBe(LIVE_ESCROW_ADDRESS)
    expect(isAllowedEscrowAddress(retiredA)).toBe(false)
    expect(isAllowedEscrowAddress(retiredB)).toBe(false)
    expect(isAllowedEscrowAddress(unknown)).toBe(false)
    expect(isAllowedEscrowAddress(LIVE_VAULT_ADDRESS)).toBe(false)
    expect(isAllowedEscrowAddress(null)).toBe(false)
  })

  it("rejects retired escrows with a distinct retired reason", () => {
    expect(isRetiredEscrowAddress(retiredA)).toBe(true)
    expect(isRetiredEscrowAddress(retiredB.toLowerCase())).toBe(true)
    expect(isRetiredEscrowAddress(LIVE_ESCROW_ADDRESS)).toBe(false)
    expect(isRetiredEscrowAddress(unknown)).toBe(false)
    expectBindingError(() => assertLiveEscrowAddress(retiredA), "RETIRED_ESCROW")
    expectBindingError(() => assertLiveEscrowAddress(retiredB), "RETIRED_ESCROW")
    expectBindingError(() => assertLiveEscrowAddress(unknown), "UNKNOWN_ESCROW")
    expectBindingError(() => assertLiveEscrowAddress("not-an-address"), "UNKNOWN_ESCROW")
  })
})

describe("epoch pending-dispute cap", () => {
  const botId = CAST_BOT_ID_10976_V1

  it("accepts 86400, 604800, and 2592000 and rejects 86399 and 2592001", () => {
    expect(validateEpochLengthSeconds(86_399n)).toBe(false)
    expect(validateEpochLengthSeconds(86_400n)).toBe(true)
    expect(validateEpochLengthSeconds(604_800n)).toBe(true)
    expect(validateEpochLengthSeconds(2_592_000n)).toBe(true)
    expect(validateEpochLengthSeconds(2_592_001n)).toBe(false)
    expectBindingError(() => computeEpochIndex(0n, 86_399n), "EPOCH_LENGTH_OUT_OF_RANGE")
    expect(computeEpochIndex(604_800n, 604_800n)).toBe(1n)
  })

  it("lets recovery block hostile-transfer in the same epoch, and the reverse", () => {
    const epochIndex = computeEpochIndex(1_700_000_000n)
    expect(
      canOpenPendingDisputeWindow({
        botId,
        epochIndex,
        kind: "recovery",
        openWindows: [],
      }),
    ).toBe(true)
    expect(
      canOpenPendingDisputeWindow({
        botId,
        epochIndex,
        kind: "hostile-transfer",
        openWindows: [{ botId, epochIndex, kind: "recovery" }],
      }),
    ).toBe(false)
    expect(
      canOpenPendingDisputeWindow({
        botId,
        epochIndex,
        kind: "recovery",
        openWindows: [{ botId, epochIndex, kind: "hostile-transfer" }],
      }),
    ).toBe(false)
  })

  it("resets the cap in the next epoch and has no arbitrator override path", () => {
    const epochIndex = 4n
    expect(
      canOpenPendingDisputeWindow({
        botId,
        epochIndex: epochIndex + 1n,
        kind: "hostile-transfer",
        openWindows: [{ botId, epochIndex, kind: "recovery" }],
      }),
    ).toBe(true)
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "epoch.ts"), "utf8")
    expect(source.includes("arbitratorOverride")).toBe(false)
    expect(/override\s*[?:]/.test(source)).toBe(false)
    expect(canOpenPendingDisputeWindow.length).toBe(1)
    expect(PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH).toBe(1)
  })
})

describe("wallet-match gate", () => {
  const wallet = ANVIL0_ADDRESS
  const other = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"

  it("passes when the ERC-8004 wallet matches the Vault operator", () => {
    expect(checkWalletMatchGate({ erc8004AgentWallet: wallet, vaultOperator: wallet })).toEqual({ ok: true })
    expect(
      checkWalletMatchGate({
        erc8004AgentWallet: wallet.toLowerCase(),
        vaultOperator: wallet,
        connectedWallet: wallet.toLowerCase(),
      }),
    ).toEqual({ ok: true })
  })

  it("fails closed when either wallet is missing, empty, or zero, including after a transfer clear", () => {
    for (const value of [null, undefined, "", "   ", ZERO_ADDRESS]) {
      expectFailCode(
        checkWalletMatchGate({ erc8004AgentWallet: value, vaultOperator: wallet }),
        "MISSING_OR_ZERO_WALLET",
      )
      expectFailCode(
        checkWalletMatchGate({ erc8004AgentWallet: wallet, vaultOperator: value }),
        "MISSING_OR_ZERO_WALLET",
      )
    }
  })

  it("fails closed when the agent wallet, Vault operator, or connected wallet disagree", () => {
    expectFailCode(
      checkWalletMatchGate({ erc8004AgentWallet: wallet, vaultOperator: other }),
      "AGENT_VAULT_MISMATCH",
    )
    expectFailCode(
      checkWalletMatchGate({
        erc8004AgentWallet: wallet,
        vaultOperator: wallet,
        connectedWallet: other,
      }),
      "CONNECTED_WALLET_MISMATCH",
    )
    expectFailCode(
      checkWalletMatchGate({
        erc8004AgentWallet: wallet,
        vaultOperator: wallet,
        connectedWallet: ZERO_ADDRESS,
      }),
      "CONNECTED_WALLET_MISMATCH",
    )
  })
})

describe("signed binding message", () => {
  it("builds AgentBVBinding typed data against the live escrow domain", () => {
    const typed = buildBindingTypedData(validMessage())
    expect(typed.primaryType).toBe("AgentBVBinding")
    expect(typed.types).toEqual(AGENT_BV_BINDING_TYPES)
    expect(typed.domain).toEqual({
      name: "AgentBVBinding",
      version: "1",
      chainId: 84532,
      verifyingContract: LIVE_ESCROW_ADDRESS,
    })
    expect(typed.message.botId).toBe(CAST_BOT_ID_10976_V1)
    expect(typed.message.agentWallet).toBe(ANVIL0_ADDRESS)
  })

  it("accepts a valid Anvil #0 signature and fails closed on tampered fields, a wrong signer, and expiry", async () => {
    const account = anvilAccount(0)
    expect(account.address).toBe(ANVIL0_ADDRESS)
    const message = validMessage()
    const typed = buildBindingTypedData(message)
    const signature = await account.signTypedData(typed)

    const ok = await verifyBindingSignature({ message, signature, nowSeconds: ISSUED_AT })
    expect(ok).toEqual({ ok: true, signer: ANVIL0_ADDRESS })

    const tamperedAgent = await verifyBindingSignature({
      message: { ...message, agentId: 1n },
      signature,
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(tamperedAgent, "BOT_ID_MISMATCH")

    const tamperedVersion = await verifyBindingSignature({
      message: { ...message, version: 2n },
      signature,
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(tamperedVersion, "BOT_ID_MISMATCH")

    const tamperedBotId = await verifyBindingSignature({
      message: { ...message, botId: ZERO_PADDED_10976 },
      signature,
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(tamperedBotId, "BOT_ID_MISMATCH")

    const retired = await verifyBindingSignature({
      message: { ...message, escrow: "0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c" },
      signature,
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(retired, "RETIRED_ESCROW")

    const unknownEscrow = await verifyBindingSignature({
      message: { ...message, escrow: "0x0000000000000000000000000000000000000001" },
      signature,
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(unknownEscrow, "UNKNOWN_ESCROW")

    const wrongSigner = anvilAccount(1)
    const wrongSig = await wrongSigner.signTypedData(typed)
    const wrong = await verifyBindingSignature({ message, signature: wrongSig, nowSeconds: ISSUED_AT })
    expectFailCode(wrong, "SIGNER_MISMATCH")

    const expiredAtExpiry = await verifyBindingSignature({
      message,
      signature,
      nowSeconds: EXPIRES_AT,
    })
    expectFailCode(expiredAtExpiry, "EXPIRED")

    const expiredAfter = await verifyBindingSignature({
      message,
      signature,
      nowSeconds: EXPIRES_AT + 1n,
    })
    expectFailCode(expiredAfter, "EXPIRED")

    const consistentButDifferent = validMessage({ agentId: 42n })
    const swapped = await verifyBindingSignature({
      message: consistentButDifferent,
      signature,
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(swapped, "SIGNER_MISMATCH")
  })

  it("fails closed on a zero agent wallet, a wrong vault, a bad validity window, version 0, and the wrong chain", async () => {
    const account = anvilAccount(0)
    expectBindingError(
      () => buildBindingTypedData(validMessage({ agentWallet: ZERO_ADDRESS })),
      "ZERO_AGENT_WALLET",
    )
    expectBindingError(
      () => buildBindingTypedData(validMessage({ vault: LIVE_ESCROW_ADDRESS })),
      "WRONG_VAULT",
    )
    expectBindingError(
      () => buildBindingTypedData(validMessage({ expiresAt: ISSUED_AT })),
      "INVALID_VALIDITY_WINDOW",
    )
    expectBindingError(
      () => buildBindingTypedData(validMessage({ expiresAt: ISSUED_AT - 1n })),
      "INVALID_VALIDITY_WINDOW",
    )
    expectBindingError(() => buildBindingTypedData(validMessage({ version: 0n })), "VERSION_OUT_OF_RANGE")
    expectBindingError(() => buildBindingTypedData(validMessage(), { chainId: 1n }), "WRONG_CHAIN")

    const zeroWallet = await verifyBindingSignature({
      message: validMessage({ agentWallet: ZERO_ADDRESS }),
      signature: "0x00",
      nowSeconds: ISSUED_AT,
    })
    expectFailCode(zeroWallet, "ZERO_AGENT_WALLET")

    const typed = buildBindingTypedData(validMessage())
    const signature = await account.signTypedData(typed)
    const wrongChain = await verifyBindingSignature({
      message: validMessage(),
      signature,
      nowSeconds: ISSUED_AT,
      chainId: 1n,
    })
    expectFailCode(wrongChain, "WRONG_CHAIN")
  })
})
