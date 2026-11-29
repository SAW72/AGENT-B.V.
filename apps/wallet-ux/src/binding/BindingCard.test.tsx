// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { type Address } from "viem"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BindingCard, ADVANCED_VAULT_HASHES_LABEL, type BindingCardState } from "./BindingCard"
import { LIVE_ESCROW_ADDRESS, PHASE1_BINDING_CHAIN_ID_NUMBER, RETIRED_ESCROW_ADDRESSES } from "./constants"
import { verifyBindingSignature } from "./typedData"
import {
  BINDING_BEHAVIOR,
  BINDING_PAYEE_ADDRESS,
  BINDING_PAYEE_AGENT_ID,
  BINDING_PAYEE_BOT_ID,
  BINDING_PAYER,
  BINDING_PAYER_ADDRESS,
  BINDING_PAYER_AGENT_ID,
  BINDING_PAYER_BOT_ID,
  BINDING_PROMPT,
  BINDING_RELAYER_URL,
  BINDING_WEIGHT,
  agentFixture,
  bindingWalletRequest,
  defaultLookupResponse,
  installBindingFetchMock,
  lookupBody,
  resolveFundAgents,
} from "./testKit.test"

const accountState = vi.hoisted(() => ({
  isConnected: true,
  // Anvil account 0. Must live in this hoisted block; testKit imports are not initialized yet.
  address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address | undefined,
  chainId: 84532 as number | undefined,
  connector: undefined as { getProvider: () => Promise<unknown> } | undefined,
}))

vi.mock("wagmi", () => ({
  useAccount: () => ({
    isConnected: accountState.isConnected,
    address: accountState.address,
    chainId: accountState.chainId,
    connector: accountState.connector,
  }),
}))

vi.mock("../useWalletChain", () => ({
  useConnectorChainId: () => accountState.chainId ?? null,
}))

function renderCard(payeeWallet: string | null = BINDING_PAYEE_ADDRESS) {
  const seen: BindingCardState[] = []
  const view = render(
    <BindingCard
      payeeWallet={payeeWallet}
      relayerUrl={BINDING_RELAYER_URL}
      onChange={(state) => {
        seen.push(state)
      }}
    />,
  )
  return { view, seen }
}

beforeEach(() => {
  accountState.isConnected = true
  accountState.address = BINDING_PAYER_ADDRESS
  accountState.chainId = 84532
  const provider = bindingWalletRequest(BINDING_PAYER)
  accountState.connector = { getProvider: async () => provider }
  ;(window as Window & { ethereum?: unknown }).ethereum = provider
  installBindingFetchMock()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("Phase 1 binding card", () => {
  it("resolves From and To agents through the mocked worker and never calls browser RPC", async () => {
    const world = installBindingFetchMock()
    const readContract = vi.fn()
    const { seen } = renderCard()
    await resolveFundAgents(screen, { sign: false })
    expect(screen.getByTestId("binding-from-gate").textContent).toContain("From agent matches the connected wallet.")
    expect(screen.getByTestId("binding-to-gate").textContent).toContain("To agent matches the payee wallet.")
    expect(world.calls.every((call) => call.url.startsWith(BINDING_RELAYER_URL + "/v1/binding/lookup"))).toBe(true)
    expect(readContract).not.toHaveBeenCalled()
    expect(world.calls.some((call) => call.url.includes("sepolia.base.org"))).toBe(false)
    const last = seen.at(-1)
    expect(last?.payer?.botId).toBe(BINDING_PAYER_BOT_ID)
    expect(last?.payee?.botId).toBe(BINDING_PAYEE_BOT_ID)
    expect(last?.ready).toBe(false)
  })

  it("keeps Advanced: Vault hashes (bytes32) collapsed until opened, then shows botId and vault hashes", async () => {
    renderCard()
    await resolveFundAgents(screen, { sign: false })
    const details = screen.getByTestId("binding-advanced") as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.querySelector("summary")?.textContent).toBe(ADVANCED_VAULT_HASHES_LABEL)
    fireEvent.click(details.querySelector("summary")!)
    expect((screen.getByTestId("binding-advanced") as HTMLDetailsElement).open).toBe(true)
    expect(screen.getByTestId("binding-from-botId").textContent).toBe(BINDING_PAYER_BOT_ID)
    expect(screen.getByTestId("binding-from-weightHash").textContent).toBe(BINDING_WEIGHT)
    expect(screen.getByTestId("binding-from-behaviorSig").textContent).toBe(BINDING_BEHAVIOR)
    expect(screen.getByTestId("binding-from-promptHash").textContent).toBe(BINDING_PROMPT)
    expect(screen.getByTestId("binding-to-botId").textContent).toBe(BINDING_PAYEE_BOT_ID)
    expect(screen.getByTestId("binding-to-weightHash").textContent).toBe(BINDING_WEIGHT)
  })

  it("fails closed when the payer or payee wallet-match gate fails, the wallet is missing, or the worker errors", async () => {
    installBindingFetchMock({
      lookup: async (url) => {
        const agentId = url.searchParams.get("agentId")
        if (agentId === "1") {
          return new Response(
            JSON.stringify(
              lookupBody([
                agentFixture({
                  agentId: 1n,
                  agentWallet: BINDING_PAYEE_ADDRESS,
                  operator: BINDING_PAYEE_ADDRESS,
                  walletMatch: { ok: false, code: "AGENT_VAULT_MISMATCH", message: "The ERC-8004 agent wallet must match the Vault operator for this botId." },
                }),
              ]),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (agentId === "2") {
          return new Response(
            JSON.stringify(
              lookupBody([
                agentFixture({
                  agentId: 2n,
                  agentWallet: "0x0000000000000000000000000000000000000000" as Address,
                  operator: BINDING_PAYER_ADDRESS,
                  walletMatch: { ok: false, code: "MISSING_OR_ZERO_WALLET", message: "zero" },
                }),
              ]),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (agentId === "3") {
          return new Response(JSON.stringify({ ok: false, code: "UPSTREAM_UNAVAILABLE", message: "The binding worker could not be reached." }), {
            status: 502,
            headers: { "content-type": "application/json" },
          })
        }
        return defaultLookupResponse(url)
      },
    })

    const { seen } = renderCard()
    fireEvent.change(screen.getByLabelText("From agent"), { target: { value: BINDING_PAYER_AGENT_ID.toString() } })
    fireEvent.change(screen.getByLabelText("To agent"), { target: { value: BINDING_PAYER_AGENT_ID.toString() } })
    fireEvent.click(screen.getByRole("button", { name: "Look up From agent" }))
    fireEvent.click(screen.getByRole("button", { name: "Look up To agent" }))
    await waitFor(() => expect(screen.getByTestId("binding-to-gate").textContent).toContain("must match the Vault operator and the ERC-8004 agent wallet"))
    expect((screen.getByRole("button", { name: "Sign the binding" }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByLabelText("From agent"), { target: { value: "1" } })
    fireEvent.click(screen.getByRole("button", { name: "Look up From agent" }))
    await waitFor(() => expect(screen.getByTestId("binding-from-gate").textContent).toContain("must match the Vault operator"))
    expect((screen.getByRole("button", { name: "Sign the binding" }) as HTMLButtonElement).disabled).toBe(true)
    expect(seen.at(-1)?.ready).toBe(false)

    fireEvent.change(screen.getByLabelText("From agent"), { target: { value: "2" } })
    fireEvent.click(screen.getByRole("button", { name: "Look up From agent" }))
    await waitFor(() => expect(screen.getByTestId("binding-from-gate").textContent).toMatch(/non-zero|zero|must both be set/i))

    fireEvent.change(screen.getByLabelText("From agent"), { target: { value: "3" } })
    fireEvent.click(screen.getByRole("button", { name: "Look up From agent" }))
    await waitFor(() => expect(screen.getByText("The binding worker could not be reached.")).toBeTruthy())

    accountState.address = undefined
    accountState.isConnected = false
    cleanup()
    installBindingFetchMock()
    renderCard()
    fireEvent.change(screen.getByLabelText("From agent"), { target: { value: BINDING_PAYER_AGENT_ID.toString() } })
    fireEvent.change(screen.getByLabelText("To agent"), { target: { value: BINDING_PAYEE_AGENT_ID.toString() } })
    fireEvent.click(screen.getByRole("button", { name: "Look up From agent" }))
    fireEvent.click(screen.getByRole("button", { name: "Look up To agent" }))
    await waitFor(() => expect(screen.getByTestId("binding-from-gate")).toBeTruthy())
    expect((screen.getByRole("button", { name: "Sign the binding" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("binding-connect-note")).toBeTruthy()
  })

  it("signs EIP-712 AgentBVBinding on Base Sepolia against the live escrow and verifies the signature", async () => {
    const { seen } = renderCard()
    await resolveFundAgents(screen)
    const last = seen.at(-1)
    expect(last?.ready).toBe(true)
    expect(last?.signature).toMatch(/^0x[0-9a-fA-F]+$/)
    expect(last?.typed?.domain).toMatchObject({
      name: "AgentBVBinding",
      version: "1",
      chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
      verifyingContract: LIVE_ESCROW_ADDRESS,
    })
    const checked = await verifyBindingSignature({
      message: last!.typed!.message,
      signature: last!.signature!,
      nowSeconds: Number(last!.typed!.message.issuedAt),
      chainId: 84532,
    })
    expect(checked).toMatchObject({ ok: true, signer: BINDING_PAYER_ADDRESS })
  })

  it("excludes retired escrows from a lookup payload", async () => {
    installBindingFetchMock({
      lookup: async () =>
        new Response(JSON.stringify(lookupBody([agentFixture({ agentId: BINDING_PAYER_AGENT_ID, agentWallet: BINDING_PAYER_ADDRESS })], { escrow: RETIRED_ESCROW_ADDRESSES[0] })), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    })
    renderCard()
    fireEvent.change(screen.getByLabelText("From agent"), { target: { value: BINDING_PAYER_AGENT_ID.toString() } })
    fireEvent.click(screen.getByRole("button", { name: "Look up From agent" }))
    await waitFor(() => expect(screen.getByText(/retired and is excluded from Phase 1 binding/)).toBeTruthy())
    expect((screen.getByRole("button", { name: "Sign the binding" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("aborts a signature prompt if the chain changes mid-prompt", async () => {
    const provider = bindingWalletRequest(BINDING_PAYER, { abortOn: "chainChanged" })
    accountState.connector = { getProvider: async () => provider }
    ;(window as Window & { ethereum?: unknown }).ethereum = provider
    renderCard()
    await resolveFundAgents(screen, { sign: false })
    fireEvent.click(screen.getByRole("button", { name: "Sign the binding" }))
    await waitFor(() => expect(screen.getByText("The binding was not signed.")).toBeTruthy())
    expect(screen.queryByTestId("binding-signed")).toBeNull()
  })
})
