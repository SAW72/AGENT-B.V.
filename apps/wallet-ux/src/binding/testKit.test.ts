import { fireEvent, waitFor, type BoundFunctions, type queries } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { getAddress, type Address, type Hex } from "viem"
import { mnemonicToAccount } from "viem/accounts"
import { deriveVersionedBotId } from "./botId"
import {
  LIVE_ESCROW_ADDRESS,
  LIVE_IDENTITY_REGISTRY,
  LIVE_VAULT_ADDRESS,
  PHASE1_BINDING_CHAIN_ID_NUMBER,
  RETIRED_ESCROW_ADDRESSES,
} from "./constants"
import { bindingRpcBody } from "./signBinding"
import { buildBindingTypedData, type BindingMessage, type BindingTypedData } from "./typedData"

// TEST-ONLY. Well-known Foundry/Anvil dev mnemonic, assembled so this
// file does not embed a private key. Never a real wallet.
const FOUNDRY_ANVIL_MNEMONIC = `${"test ".repeat(11)}junk`.trim()

export const BINDING_PAYER = mnemonicToAccount(FOUNDRY_ANVIL_MNEMONIC, { addressIndex: 0 })
export const BINDING_PAYEE = mnemonicToAccount(FOUNDRY_ANVIL_MNEMONIC, { addressIndex: 1 })
export const BINDING_PAYER_ADDRESS = getAddress(BINDING_PAYER.address)
export const BINDING_PAYEE_ADDRESS = getAddress(BINDING_PAYEE.address)
export const BINDING_PAYER_AGENT_ID = 10976n
export const BINDING_PAYEE_AGENT_ID = 10977n
export const BINDING_PAYER_SECOND_AGENT_ID = 10978n
export const BINDING_VERSION = 1n
export const BINDING_PAYER_BOT_ID = deriveVersionedBotId(BINDING_PAYER_AGENT_ID, BINDING_VERSION)
export const BINDING_PAYEE_BOT_ID = deriveVersionedBotId(BINDING_PAYEE_AGENT_ID, BINDING_VERSION)
export const BINDING_WEIGHT = `0x${"11".repeat(32)}` as Hex
export const BINDING_BEHAVIOR = `0x${"22".repeat(32)}` as Hex
export const BINDING_PROMPT = `0x${"33".repeat(32)}` as Hex
export const BINDING_RELAYER_URL = "https://relayer.example.test"
export const BINDING_RETIRED_ESCROWS = RETIRED_ESCROW_ADDRESSES


export function bindingMessageFromRpc(message: Record<string, string | undefined>): BindingMessage {
  const field = (key: string): string => {
    const value = message[key]
    if (typeof value !== "string" || value.length === 0) throw new Error(`typed data is missing ${key}`)
    return value
  }
  return {
    agentId: BigInt(field("agentId")),
    version: BigInt(field("version")),
    botId: field("botId"),
    vault: field("vault"),
    escrow: field("escrow"),
    agentWallet: field("agentWallet"),
    issuedAt: BigInt(field("issuedAt")),
    expiresAt: BigInt(field("expiresAt")),
  }
}

export function agentFixture(input: {
  agentId: bigint
  version?: bigint
  agentWallet: Address
  owner?: Address
  operator?: Address
  walletMatch?: { ok: true } | { ok: false; code?: string; message?: string }
  verifiedOnChain?: boolean
}): Record<string, unknown> {
  const version = input.version ?? BINDING_VERSION
  return {
    agentId: input.agentId.toString(),
    version: version.toString(),
    botId: deriveVersionedBotId(input.agentId, version),
    agentWallet: input.agentWallet,
    owner: input.owner ?? input.agentWallet,
    operator: input.operator ?? input.agentWallet,
    walletMatch: input.walletMatch ?? { ok: true },
    verifiedOnChain: input.verifiedOnChain ?? true,
    bots: {
      weightHash: BINDING_WEIGHT,
      behaviorSig: BINDING_BEHAVIOR,
      promptHash: BINDING_PROMPT,
      tier: 3,
      tierName: "Financial",
      active: true,
      registeredAt: "1700000000",
    },
  }
}

export const DEFAULT_PAYER_AGENT = agentFixture({
  agentId: BINDING_PAYER_AGENT_ID,
  agentWallet: BINDING_PAYER_ADDRESS,
})
export const DEFAULT_PAYEE_AGENT = agentFixture({
  agentId: BINDING_PAYEE_AGENT_ID,
  agentWallet: BINDING_PAYEE_ADDRESS,
})

export function lookupBody(agents: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    testOnly: true,
    phase: 1,
    chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
    version: "1",
    registry: LIVE_IDENTITY_REGISTRY,
    vault: LIVE_VAULT_ADDRESS,
    escrow: LIVE_ESCROW_ADDRESS,
    truncated: false,
    agents,
    ...overrides,
  }
}

export function verifyBody(message: BindingMessage, signer: Address) {
  return {
    ok: true,
    testOnly: true,
    phase: 1,
    chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
    signer,
    agentId: message.agentId.toString(10),
    version: message.version.toString(10),
    botId: message.botId,
    agentWallet: message.agentWallet,
    operator: message.agentWallet,
    vault: LIVE_VAULT_ADDRESS,
    escrow: LIVE_ESCROW_ADDRESS,
    issuedAt: message.issuedAt.toString(10),
    expiresAt: message.expiresAt.toString(10),
    walletMatch: { ok: true },
  }
}

export type BindingFetchWorld = {
  lookup: (url: URL) => Response | Promise<Response>
  verify: (body: Record<string, unknown>) => Response | Promise<Response>
  calls: { url: string; method: string; body: unknown }[]
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

export function defaultLookupResponse(url: URL): Response {
  const agentId = url.searchParams.get("agentId")
  const wallet = url.searchParams.get("agentWallet")
  if (agentId === BINDING_PAYER_AGENT_ID.toString() || (wallet && wallet.toLowerCase() === BINDING_PAYER_ADDRESS.toLowerCase())) {
    return jsonResponse(lookupBody([DEFAULT_PAYER_AGENT]))
  }
  if (agentId === BINDING_PAYEE_AGENT_ID.toString() || (wallet && wallet.toLowerCase() === BINDING_PAYEE_ADDRESS.toLowerCase())) {
    return jsonResponse(lookupBody([DEFAULT_PAYEE_AGENT]))
  }
  return jsonResponse(lookupBody([]))
}

export function installBindingFetchMock(world: Partial<BindingFetchWorld> = {}): BindingFetchWorld {
  const state: BindingFetchWorld = {
    lookup: world.lookup ?? defaultLookupResponse,
    verify: world.verify ?? (async (body) => {
      const message = (body.message ?? body) as Record<string, unknown>
      const typed = buildBindingTypedData({
        agentId: BigInt(String(message.agentId)),
        version: BigInt(String(message.version)),
        botId: String(message.botId),
        vault: String(message.vault),
        escrow: String(message.escrow),
        agentWallet: String(message.agentWallet),
        issuedAt: BigInt(String(message.issuedAt)),
        expiresAt: BigInt(String(message.expiresAt)),
      })
      return jsonResponse(verifyBody(typed.message, getAddress(String(message.agentWallet))))
    }),
    calls: [],
  }
  const previous = globalThis.fetch
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url)
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET") ?? "GET").toUpperCase()
    let parsed: unknown = null
    if (typeof init?.body === "string") {
      try {
        parsed = JSON.parse(init.body)
      } catch {
        parsed = init.body
      }
    }
    state.calls.push({ url: url.toString(), method, body: parsed })
    if (url.pathname.endsWith("/v1/binding/lookup")) return await state.lookup(url)
    if (url.pathname.endsWith("/v1/binding/verify")) {
      const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
      return await state.verify(body)
    }
    if (url.hostname === "relayer.example.test" || url.pathname.includes("/v1/binding/")) {
      return jsonResponse({ ok: false, code: "UPSTREAM_UNAVAILABLE", message: "This test does not serve that relayer path." }, 500)
    }
    if (typeof previous === "function") return previous(input, init)
    return jsonResponse({ ok: false }, 500)
  }
  vi.stubGlobal("fetch", vi.fn(impl))
  vi.stubEnv("VITE_CLAIM_RELAYER_URL", BINDING_RELAYER_URL)
  return state
}

export async function signTypedAs(account: typeof BINDING_PAYER, typed: BindingTypedData): Promise<Hex> {
  return account.signTypedData(typed)
}

export function bindingWalletRequest(account: typeof BINDING_PAYER, options?: {
  chainId?: string
  onSign?: () => void
  abortOn?: "accountsChanged" | "chainChanged"
}) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const provider = {
    request: async ({ method, params }: { method: string; params?: readonly unknown[] }) => {
      if (method === "eth_chainId") return options?.chainId ?? "0x14a34"
      if (method === "eth_signTypedData_v4") {
        options?.onSign?.()
        const json = String(params?.[1] ?? "")
        const parsed = JSON.parse(json) as {
          message: Record<string, string>
        }
        const message: BindingMessage = bindingMessageFromRpc(parsed.message)
        const typed = buildBindingTypedData(message)
        if (options?.abortOn) {
          for (const handler of listeners.get(options.abortOn) ?? []) handler()
        }
        return account.signTypedData(typed)
      }
      throw new Error(`unexpected method ${method}`)
    },
    on(event: string, handler: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(handler)
      listeners.set(event, set)
    },
    removeListener(event: string, handler: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(handler)
    },
    emit(event: string, ...args: unknown[]) {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
  }
  return provider
}

type Scope = Pick<BoundFunctions<typeof queries>, "getByLabelText" | "getByRole" | "getByTestId">

export async function resolveFundAgents(scope: Scope, options?: { sign?: boolean }) {
  fireEvent.change(scope.getByLabelText("From agent"), { target: { value: BINDING_PAYER_AGENT_ID.toString() } })
  fireEvent.change(scope.getByLabelText("To agent"), { target: { value: BINDING_PAYEE_AGENT_ID.toString() } })
  fireEvent.click(scope.getByRole("button", { name: "Look up From agent" }))
  fireEvent.click(scope.getByRole("button", { name: "Look up To agent" }))
  await waitFor(() => expect(scope.getByTestId("binding-from-gate")).toBeTruthy())
  await waitFor(() => expect(scope.getByTestId("binding-to-gate")).toBeTruthy())
  if (options?.sign === false) return
  fireEvent.click(scope.getByRole("button", { name: "Sign the binding" }))
  await waitFor(() => expect(scope.getByTestId("binding-signed")).toBeTruthy())
}

export { bindingRpcBody, LIVE_ESCROW_ADDRESS, LIVE_VAULT_ADDRESS, LIVE_IDENTITY_REGISTRY }


export function fundLookupResponse(url: URL, wallets: { payer: Address; payee: Address }): Response {
  const agentId = url.searchParams.get("agentId")
  const wallet = url.searchParams.get("agentWallet")
  const json = (agents: Record<string, unknown>[]) =>
    new Response(JSON.stringify(lookupBody(agents)), { status: 200, headers: { "content-type": "application/json" } })
  if (agentId === BINDING_PAYER_AGENT_ID.toString()) {
    return json([agentFixture({ agentId: BINDING_PAYER_AGENT_ID, agentWallet: wallets.payer })])
  }
  if (agentId === BINDING_PAYEE_AGENT_ID.toString()) {
    return json([agentFixture({ agentId: BINDING_PAYEE_AGENT_ID, agentWallet: wallets.payee })])
  }
  if (agentId === BINDING_PAYER_SECOND_AGENT_ID.toString()) {
    return json([agentFixture({ agentId: BINDING_PAYER_SECOND_AGENT_ID, agentWallet: wallets.payer })])
  }
  if (wallet && wallet.toLowerCase() === wallets.payer.toLowerCase()) {
    return json([agentFixture({ agentId: BINDING_PAYER_AGENT_ID, agentWallet: wallets.payer })])
  }
  if (wallet && wallet.toLowerCase() === wallets.payee.toLowerCase()) {
    return json([agentFixture({ agentId: BINDING_PAYEE_AGENT_ID, agentWallet: wallets.payee })])
  }
  return json([])
}

export function installFundBindingMocks(options?: { payerWallet?: Address; payeeWallet?: Address; attachEthereum?: boolean }) {
  const payer = options?.payerWallet ?? BINDING_PAYER_ADDRESS
  const payee = options?.payeeWallet ?? BINDING_PAYEE_ADDRESS
  const world = installBindingFetchMock({
    lookup: async (url) => fundLookupResponse(url, { payer, payee }),
  })
  const provider = bindingWalletRequest(BINDING_PAYER)
  if (options?.attachEthereum !== false) {
    ;(window as Window & { ethereum?: unknown }).ethereum = provider
  }
  return { world, provider, payer, payee }
}

export async function completeBindingStep(
  scope: Scope,
  options?: { from?: string; to?: string; sign?: boolean },
) {
  const from = options?.from ?? BINDING_PAYER_AGENT_ID.toString()
  const to = options?.to ?? BINDING_PAYEE_AGENT_ID.toString()
  fireEvent.change(scope.getByLabelText("From agent"), { target: { value: from } })
  fireEvent.change(scope.getByLabelText("To agent"), { target: { value: to } })
  fireEvent.click(scope.getByRole("button", { name: "Look up From agent" }))
  fireEvent.click(scope.getByRole("button", { name: "Look up To agent" }))
  await waitFor(() => expect(scope.getByTestId("binding-from-gate")).toBeTruthy())
  await waitFor(() => expect(scope.getByTestId("binding-to-gate")).toBeTruthy())
  if (options?.sign === false) return
  fireEvent.click(scope.getByRole("button", { name: "Sign the binding" }))
  await waitFor(() => expect(scope.getByTestId("binding-signed")).toBeTruthy())
}


describe("binding test kit", () => {
  it("derives the pinned CAST botId for agent 10976 version 1", () => {
    expect(BINDING_PAYER_BOT_ID).toBe("0x0bf6ee34a7f5bd619fd4a96621adf4f0595591432f72d036530fe6cfcb854330")
  })

  it("parses an EIP-712 RPC message for AgentBVBinding", () => {
    const message = bindingMessageFromRpc({
      agentId: BINDING_PAYER_AGENT_ID.toString(),
      version: "1",
      botId: BINDING_PAYER_BOT_ID,
      vault: LIVE_VAULT_ADDRESS,
      escrow: LIVE_ESCROW_ADDRESS,
      agentWallet: BINDING_PAYER_ADDRESS,
      issuedAt: "1700000000",
      expiresAt: "1700000600",
    })
    expect(message.botId).toBe(BINDING_PAYER_BOT_ID)
    expect(message.escrow).toBe(LIVE_ESCROW_ADDRESS)
    expect(message.expiresAt - message.issuedAt).toBe(600n)
  })
})
