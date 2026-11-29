// @vitest-environment happy-dom

import { useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseEther, type Address } from "viem"
import { disconnect } from "wagmi/actions"
import { useAccount, WagmiProvider } from "wagmi"
import { ADDRESSES } from "./addresses"
import { parseBytes32 } from "./bytes32"
import { DEFAULT_DURATION_SECONDS } from "./duration"
import { FlowPreview, FUND_ESCROW_STORAGE_KEY } from "./FlowPreview"
import { GuidedStepFooter } from "./guidedFooter"
import * as guidedFooter from "./guidedFooter"
import { FORM_ERRORS } from "./submit"
import { previewCreateEscrow } from "./preview"
import { navigate, STEP_IGNORED, useWalletRoute, walletHome } from "./routes"
import { useConnectorChainId } from "./useWalletChain"
import { wagmiConfig } from "./wagmi"
import {
  BINDING_PAYEE_BOT_ID,
  BINDING_PAYER,
  BINDING_PAYER_ADDRESS,
  BINDING_PAYER_AGENT_ID,
  BINDING_PAYER_BOT_ID,
  BINDING_PAYEE_AGENT_ID,
  bindingMessageFromRpc,
  completeBindingStep,
  installFundBindingMocks,
} from "./binding/testKit.test"
import { buildBindingTypedData } from "./binding/typedData"

const ACCOUNT = BINDING_PAYER_ADDRESS
const PAYEE = "0x6C756dacfEcEeA12D5D39536d2eCC175f18bc5A4" as Address
const PAYER_BOT = BINDING_PAYER_BOT_ID
const PAYEE_BOT = BINDING_PAYEE_BOT_ID
const CONNECT = "Connect a wallet to continue."
const SWITCH = "Switch your wallet to Base Sepolia to continue."
const AMOUNT = FORM_ERRORS.valueEmpty
const SEND_METHODS = [
  "eth_sendTransaction",
  "eth_signTransaction",
]
const SIGN_METHODS = [
  "personal_sign",
  "eth_sign",
  "eth_signTypedData",
  "eth_signTypedData_v3",
]

type Wallet = {
  calls: string[]
  setChain: (chainId: string, notify: boolean) => void
}

function installProvider(initialChain: string): Wallet {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const wallet: Wallet & { chainId: string; accounts: string[] } = {
    calls: [],
    chainId: initialChain,
    accounts: [],
    setChain(chainId, notify) {
      wallet.chainId = chainId
      if (notify) emit("chainChanged", chainId)
    },
  }
  function emit(event: string, ...args: unknown[]) {
    for (const cb of listeners.get(event) ?? []) cb(...args)
  }
  const ethereum = {
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      wallet.calls.push(method)
      if (method === "eth_chainId") return wallet.chainId
      if (method === "eth_accounts") return wallet.accounts.slice()
      if (method === "eth_requestAccounts") {
        wallet.accounts = [ACCOUNT]
        return wallet.accounts.slice()
      }
      if (method === "wallet_revokePermissions") {
        wallet.accounts = []
        return null
      }
      if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null
      if (method === "eth_signTypedData_v4") {
        const typedJson = String(Array.isArray(params) ? params[1] : "")
        const parsed = JSON.parse(typedJson) as { message: Record<string, string> }
        return BINDING_PAYER.signTypedData(buildBindingTypedData(bindingMessageFromRpc(parsed.message)))
      }
      if (SEND_METHODS.includes(method) || SIGN_METHODS.includes(method)) {
        const rejected = new Error("rejected") as Error & { code: number }
        rejected.code = 4001
        throw rejected
      }
      const unsupported = new Error("unsupported") as Error & { code: number }
      unsupported.code = -32601
      throw unsupported
    },
    on(event: string, cb: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(cb)
      listeners.set(event, set)
    },
    removeListener(event: string, cb: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(cb)
    },
  }
  Object.defineProperty(window, "ethereum", { configurable: true, writable: true, value: ethereum })
  return wallet
}

function rpcResult(method: string): unknown {
  switch (method) {
    case "eth_chainId":
      return "0x14a34"
    case "net_version":
      return "84532"
    case "eth_getCode":
      return "0x60016000"
    case "eth_call":
      return "0x"
    case "eth_getBlockByNumber":
      return { number: "0x1", timestamp: "0x65000000", gasLimit: "0x1c9c380", baseFeePerGas: "0x1" }
    default:
      return "0x1"
  }
}

async function readRpcBody(input: RequestInfo | URL, init?: RequestInit): Promise<string | null> {
  if (typeof init?.body === "string") return init.body
  if (input instanceof Request) return input.clone().text()
  return null
}

function stubRpc() {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = await readRpcBody(input, init)
    const parsed = raw ? (JSON.parse(raw) as { id?: number; method?: string } | { id?: number; method?: string }[]) : null
    const items = Array.isArray(parsed) ? parsed : [parsed ?? { id: 1, method: "eth_chainId" }]
    const body = items.map((item) => ({ jsonrpc: "2.0", id: item.id ?? 1, result: rpcResult(item.method ?? "") }))
    const payload = Array.isArray(parsed) ? body : body[0]
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  })
}

function ChainProbe() {
  const account = useAccount()
  const chain = useConnectorChainId(account.connector, account.isConnected)
  return <p data-testid="chain-probe">{`${account.isConnected ? "yes" : "no"}:${account.chainId ?? "none"}:${chain ?? "none"}`}</p>
}

function Host() {
  const route = useWalletRoute()
  const escrow = ADDRESSES.botAttestationEscrow
  const panel = ADDRESSES.disputePanel
  if (!escrow || !panel) throw new Error("address book is missing the escrow or the panel")
  return (
    <>
      <ChainProbe />
      <FlowPreview escrow={escrow} panel={panel} route={route} showStrip={false} />
    </>
  )
}

function renderFundAt(href: string) {
  navigate(href)
  return render(
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Host />
      </QueryClientProvider>
    </WagmiProvider>,
  )
}

function renderFund() {
  return renderFundAt("/app/fund")
}

function paragraphCopies(text: string): HTMLElement[] {
  return [...document.querySelectorAll("p")].filter((node) => node.textContent === text)
}

function escrowInUrl(): string {
  const escrow = new URLSearchParams(window.location.search).get("escrow")
  if (!escrow) throw new Error("fund url is missing the escrow id")
  return escrow
}

function BusyFooter() {
  const [advanced, setAdvanced] = useState(false)
  if (advanced) return <p data-testid="advanced">advanced</p>
  return (
    <GuidedStepFooter
      onBack={() => undefined}
      onNext={() => setAdvanced(true)}
      busy
      nextDisabled
      missing={FORM_ERRORS.valueZero}
      reason="This vote is not available yet."
    />
  )
}

const STEP_REASON = "This vote is not available yet."

function StepReasonFooter() {
  const [disabled, setDisabled] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setDisabled(false)}>
        Enable next
      </button>
      <GuidedStepFooter
        onBack={() => undefined}
        onNext={() => undefined}
        nextDisabled={disabled}
        reason={STEP_REASON}
      />
    </>
  )
}

function renderStepReasonFooter() {
  return render(
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StepReasonFooter />
      </QueryClientProvider>
    </WagmiProvider>,
  )
}

function renderBusyFooter() {
  return render(
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <BusyFooter />
      </QueryClientProvider>
    </WagmiProvider>,
  )
}

function resetMemory() {
  wagmiConfig.setState((current) => ({
    ...current,
    connections: new Map(),
    current: null,
    status: "disconnected",
  }))
}

function reasonLine(): HTMLElement {
  return screen.getByTestId("footer-reason")
}

async function connectWallet() {
  fireEvent.click(screen.getByTestId("journey-connect"))
  await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeTruthy())
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

async function goToBots() {
  fill("Payee wallet", PAYEE)
  fireEvent.click(screen.getByRole("button", { name: "Next" }))
  await waitFor(() => expect(screen.getByLabelText("From agent")).toBeTruthy())
}

async function goToAmount() {
  await goToBots()
  await completeBindingStep(screen)
  fireEvent.click(screen.getByRole("button", { name: "Next" }))
  await waitFor(() => expect(screen.getByLabelText("Amount in ETH")).toBeTruthy())
}

beforeEach(() => {
  stubRpc()
  installFundBindingMocks({ payeeWallet: PAYEE, attachEthereum: false })
  window.localStorage.clear()
  window.sessionStorage.clear()
  resetMemory()
})

afterEach(async () => {
  cleanup()
  if (wagmiConfig.state.current && "ethereum" in window) {
    await disconnect(wagmiConfig).catch(() => undefined)
  }
  navigate(walletHome())
  window.localStorage.clear()
  window.sessionStorage.removeItem(FUND_ESCROW_STORAGE_KEY)
  resetMemory()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, "ethereum")
})

describe("guided footer with an injected connector", () => {
  it("prepares fund calldata on Base Sepolia and never sends", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    const escrowId = parseBytes32((screen.getByLabelText("Escrow ID") as HTMLInputElement).value)
    expect(escrowId).toBeTruthy()
    await goToAmount()
    fill("Amount in ETH", "0.0001")
    await waitFor(() => expect(reasonLine().textContent).toBe(""))
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    const review = await waitFor(() => screen.getByTestId("review-step"))
    const escrow = ADDRESSES.botAttestationEscrow
    if (!escrow || !escrowId) throw new Error("missing escrow")
    const preview = previewCreateEscrow({
      escrow,
      escrowId,
      payee: PAYEE,
      payerBotId: PAYER_BOT,
      payeeBotId: PAYEE_BOT,
      durationSeconds: BigInt(DEFAULT_DURATION_SECONDS),
      valueWei: parseEther("0.0001"),
    })
    expect(review.querySelector("pre")?.textContent).toBe(preview.calldata)
    expect(screen.getByTestId("step-count").textContent).toBe("Step 4 of 4")
    expect(wallet.calls.some((method) => SEND_METHODS.includes(method))).toBe(false)
  })

  it("stays on step 1 and asks to switch when the wallet is on chain 1", async () => {
    installProvider("0x1")
    renderFund()
    fireEvent.click(screen.getByTestId("journey-connect"))
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    const reason = reasonLine()
    expect(reason.getAttribute("role")).toBe("status")
    expect(reason.getAttribute("aria-live")).toBe("polite")
    const switchButton = screen.getByTestId("journey-switch")
    expect(switchButton.textContent).toBe("Switch to Base Sepolia")
    expect(switchButton.getAttribute("aria-describedby")).toBe(reason.id)
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    fireEvent.submit(document.getElementById("create-claim")!)
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    expect(screen.queryByTestId("review-step")).toBeNull()
  })

  it("shows the switch reason when the connector chain disagrees with the account", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    expect(reasonLine().textContent).toBe("")
    wallet.setChain("0x1", false)
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH), { timeout: 8_000 })
    const reason = reasonLine()
    expect(screen.getByTestId("journey-switch").getAttribute("aria-describedby")).toBe(reason.id)
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    await waitFor(() => expect(screen.getByTestId("chain-probe").textContent).toBe("yes:84532:1"), { timeout: 8_000 })
    const current = wagmiConfig.state.current
    const connection = current ? wagmiConfig.state.connections.get(current) : undefined
    expect(connection?.chainId).toBe(84532)
    expect(await connection?.connector.getChainId()).toBe(1)
  }, 15_000)

  it("keeps the form when the chain changes on step 2 and restores Next on the way back", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToBots()
    fill("From agent", BINDING_PAYER_AGENT_ID.toString())
    fill("To agent", BINDING_PAYEE_AGENT_ID.toString())
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    const reason = reasonLine()
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
    expect(screen.getByTestId("chain-probe").textContent).toBe("yes:1:1")
    expect(screen.getByTestId("step-count").textContent).toBe("Step 2 of 4")
    expect((screen.getByLabelText("From agent") as HTMLInputElement).value).toBe(BINDING_PAYER_AGENT_ID.toString())
    expect((screen.getByLabelText("To agent") as HTMLInputElement).value).toBe(BINDING_PAYEE_AGENT_ID.toString())
    wallet.setChain("0x14a34", true)
    await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeTruthy())
    expect(reasonLine().textContent).toBe("")
    expect(reasonLine()).toBe(reason)
    expect((screen.getByLabelText("From agent") as HTMLInputElement).value).toBe(BINDING_PAYER_AGENT_ID.toString())
    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect((screen.getByLabelText("Payee wallet") as HTMLInputElement).value).toBe(PAYEE)
  })

  it("asks to connect after disconnect and brings Next back with the form intact", async () => {
    installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToBots()
    fill("From agent", BINDING_PAYER_AGENT_ID.toString())
    await act(async () => {
      await disconnect(wagmiConfig)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(CONNECT))
    const reason = reasonLine()
    expect(reason.getAttribute("aria-live")).toBe("polite")
    const connect = screen.getByTestId("journey-connect")
    expect(connect.textContent).toBe("Connect wallet")
    expect(connect.getAttribute("aria-describedby")).toBe(reason.id)
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
    expect(screen.getByTestId("step-count").textContent).toBe("Step 2 of 4")
    expect((screen.getByLabelText("From agent") as HTMLInputElement).value).toBe(BINDING_PAYER_AGENT_ID.toString())
    fireEvent.click(connect)
    await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeTruthy())
    expect(reasonLine().textContent).toBe("")
    expect(screen.getByTestId("step-count").textContent).toBe("Step 2 of 4")
    expect((screen.getByLabelText("From agent") as HTMLInputElement).value).toBe(BINDING_PAYER_AGENT_ID.toString())
    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect((screen.getByLabelText("Payee wallet") as HTMLInputElement).value).toBe(PAYEE)
  })

  it("disables Next and ignores Enter while the amount is empty", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    const reason = reasonLine()
    expect(reason.textContent).toBe(AMOUNT)
    const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement
    expect(next.getAttribute("aria-disabled")).toBe("true")
    expect(next.hasAttribute("disabled")).toBe(false)
    expect(next.getAttribute("aria-describedby")).toBe(reason.id)
    next.focus()
    expect(document.activeElement).toBe(next)
    fireEvent.click(next)
    fireEvent.submit(document.getElementById("create-claim")!)
    expect(screen.getByTestId("step-count").textContent).toBe("Step 3 of 4")
    expect(screen.queryByTestId("review-step")).toBeNull()
    expect(wallet.calls.some((method) => SEND_METHODS.includes(method))).toBe(false)
    fill("Amount in ETH", "0.0001")
    await waitFor(() => expect(reasonLine().textContent).toBe(""))
    const open = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement
    expect(open.getAttribute("aria-disabled")).not.toBe("true")
    expect(open.hasAttribute("disabled")).toBe(false)
  })

  it("clears a step error when wallet readiness changes", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    const alert = await waitFor(() => screen.getByRole("alert"))
    expect(alert.textContent).toBe(FORM_ERRORS.payee)
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByText(FORM_ERRORS.payee)).toBeNull()
    expect(screen.queryByTestId("step-error")).toBeNull()
    expect(screen.getAllByText(SWITCH)).toHaveLength(1)
  })

  it("keeps the same live region node as its text changes", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    const node = reasonLine()
    expect(node.getAttribute("role")).toBe("status")
    expect(node.getAttribute("aria-live")).toBe("polite")
    expect(node.textContent).toBe(FORM_ERRORS.valueEmpty)
    fill("Amount in ETH", "0")
    await waitFor(() => expect(reasonLine().textContent).toBe(FORM_ERRORS.valueZero))
    expect(reasonLine()).toBe(node)
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    expect(reasonLine()).toBe(node)
    await act(async () => {
      wallet.setChain("0x14a34", true)
    })
    fill("Amount in ETH", "0.0001")
    await waitFor(() => expect(reasonLine().textContent).toBe(""))
    expect(reasonLine()).toBe(node)
  })

  it("blocks Next for each invalid amount and announces that reason", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    const cases: [string, string][] = [
      ["", FORM_ERRORS.valueEmpty],
      ["0", FORM_ERRORS.valueZero],
      ["-1", FORM_ERRORS.valueZero],
      ["abc", FORM_ERRORS.valueFormat],
      ["1e3", FORM_ERRORS.valueFormat],
    ]
    for (const [amount, message] of cases) {
      fill("Amount in ETH", amount)
      await waitFor(() => expect(reasonLine().textContent).toBe(message))
      expect(screen.getAllByText(message)).toHaveLength(1)
      const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement
      expect(next.getAttribute("aria-disabled")).toBe("true")
      expect(next.hasAttribute("disabled")).toBe(false)
      expect(next.getAttribute("aria-describedby")).toBe(reasonLine().id)
      next.focus()
      expect(document.activeElement).toBe(next)
      fireEvent.click(next)
      fireEvent.submit(document.getElementById("create-claim")!)
      expect(screen.getByTestId("step-count").textContent).toBe("Step 3 of 4")
      expect(screen.queryByTestId("review-step")).toBeNull()
      expect(screen.queryByRole("alert")).toBeNull()
    }
    expect(wallet.calls.some((method) => SEND_METHODS.includes(method))).toBe(false)
    fill("Amount in ETH", "0.0001")
    await waitFor(() => expect(reasonLine().textContent).toBe(""))
    const open = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement
    expect(open.getAttribute("aria-disabled")).not.toBe("true")
    open.focus()
    expect(document.activeElement).toBe(open)
    fireEvent.click(open)
    await waitFor(() => expect(screen.getByTestId("review-step")).toBeTruthy())
  })

  it("lets the wallet reason outrank an invalid amount", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    fill("Amount in ETH", "0")
    await waitFor(() => expect(reasonLine().textContent).toBe(FORM_ERRORS.valueZero))
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    expect(screen.getAllByText(SWITCH)).toHaveLength(1)
    expect(screen.queryByText(FORM_ERRORS.valueZero)).toBeNull()
    expect(screen.queryByTestId("step-error")).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
  })

  it("shows the amount reason once without a second copy", async () => {
    installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    expect(screen.getAllByText(FORM_ERRORS.valueEmpty)).toHaveLength(1)
    expect(reasonLine().textContent).toBe(FORM_ERRORS.valueEmpty)
    const copies = [...document.querySelectorAll("p")].filter((node) => node.textContent === FORM_ERRORS.valueEmpty)
    expect(copies).toHaveLength(1)
  })

  it("shows no reason while Preparing", async () => {
    installProvider("0x14a34")
    renderBusyFooter()
    fireEvent.click(screen.getByTestId("journey-connect"))
    const preparing = await waitFor(() => screen.getByRole("button", { name: "Preparing…" }))
    expect(reasonLine().textContent).toBe("")
    expect(screen.queryByText(FORM_ERRORS.valueZero)).toBeNull()
    expect(screen.queryByText("This vote is not available yet.")).toBeNull()
    expect(screen.queryByText(CONNECT)).toBeNull()
    preparing.focus()
    expect(document.activeElement).toBe(preparing)
    fireEvent.click(preparing)
    expect(screen.queryByTestId("advanced")).toBeNull()
    expect(screen.getByRole("button", { name: "Preparing…" })).toBe(preparing)
  })

  it("shows a step reason only while Next is unavailable", async () => {
    installProvider("0x14a34")
    renderStepReasonFooter()
    fireEvent.click(screen.getByTestId("journey-connect"))
    const reason = await waitFor(() => {
      const node = screen.getByTestId("footer-reason")
      expect(node.textContent).toBe(STEP_REASON)
      return node
    })
    const next = screen.getByRole("button", { name: "Next" })
    expect(next.getAttribute("aria-disabled")).toBe("true")
    expect(next.getAttribute("aria-describedby")).toBe(reason.id)
    fireEvent.click(screen.getByRole("button", { name: "Enable next" }))
    await waitFor(() => expect(screen.getByTestId("footer-reason").textContent).toBe(""))
    expect(screen.queryByText(STEP_REASON)).toBeNull()
    const enabled = screen.getByRole("button", { name: "Next" })
    expect(enabled.getAttribute("aria-disabled")).toBeNull()
    expect(enabled.getAttribute("aria-describedby")).toBeNull()
  })

  it("shows the deep-link step notice after the fund page is already open", async () => {
    installProvider("0x14a34")
    renderFund()
    await connectWallet()
    expect(screen.queryByTestId("step-error")).toBeNull()
    navigate(`/app/fund?step=3&escrow=${escrowInUrl()}`)
    await waitFor(() => expect(screen.getByTestId("step-error").textContent).toBe(FORM_ERRORS.payee))
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("step")).toBeNull())
    expect(screen.getByTestId("step-error").textContent).toBe(FORM_ERRORS.payee)
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    expect(screen.getAllByText(FORM_ERRORS.payee)).toHaveLength(1)
  })

  it("shows an invalid amount from ?step=4 once, and only in the footer", async () => {
    installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    fill("Amount in ETH", "0")
    await waitFor(() => expect(reasonLine().textContent).toBe(FORM_ERRORS.valueZero))
    navigate(`/app/fund?step=4&escrow=${escrowInUrl()}`)
    await waitFor(() => expect(screen.getByTestId("step-count").textContent).toBe("Step 3 of 4"))
    expect(paragraphCopies(FORM_ERRORS.valueZero)).toHaveLength(1)
    expect(reasonLine().textContent).toBe(FORM_ERRORS.valueZero)
    expect(screen.queryByTestId("step-error")).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("shows only the switch sentence for ?step=4 with an invalid amount on chain 1", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    fill("Amount in ETH", "0")
    await waitFor(() => expect(reasonLine().textContent).toBe(FORM_ERRORS.valueZero))
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    navigate(`/app/fund?step=4&escrow=${escrowInUrl()}`)
    await waitFor(() => expect(screen.getByTestId("step-count").textContent).toBe("Step 3 of 4"))
    expect(paragraphCopies(SWITCH)).toHaveLength(1)
    expect(paragraphCopies(FORM_ERRORS.valueZero)).toHaveLength(0)
    expect(screen.queryByTestId("step-error")).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
  })

  it("keeps a later-step reason after the chain changes and comes back", async () => {
    const wallet = installProvider("0x14a34")
    renderFundAt("/app/fund?step=3")
    await waitFor(() => expect(screen.getByTestId("step-error").textContent).toBe(FORM_ERRORS.payee))
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    await connectWallet()
    expect(screen.getByTestId("step-error").textContent).toBe(FORM_ERRORS.payee)
    expect(paragraphCopies(FORM_ERRORS.payee)).toHaveLength(1)
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    expect(screen.getByTestId("step-error").textContent).toBe(FORM_ERRORS.payee)
    expect(paragraphCopies(SWITCH)).toHaveLength(1)
    await act(async () => {
      wallet.setChain("0x14a34", true)
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeTruthy())
    expect(screen.getByTestId("step-error").textContent).toBe(FORM_ERRORS.payee)
    expect(paragraphCopies(FORM_ERRORS.payee)).toHaveLength(1)
    expect(reasonLine().textContent).toBe("")
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
  })

  it("keeps the escrow-id notice and a bad-step notice, and still clears a prepare error", async () => {
    const wallet = installProvider("0x14a34")
    const changed = "The escrow id for this flow changed. The id below is the one that will be funded."
    window.sessionStorage.setItem(FUND_ESCROW_STORAGE_KEY, PAYER_BOT)
    renderFundAt(`/app/fund?escrow=${PAYEE_BOT}`)
    const notice = await waitFor(() => screen.getByTestId("step-error"))
    expect(notice.textContent).toBe(changed)
    expect((screen.getByLabelText("Escrow ID") as HTMLInputElement).value.toLowerCase()).toBe(PAYEE_BOT.toLowerCase())
    await connectWallet()
    expect(screen.getByTestId("step-error").textContent).toBe(changed)
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    const alert = await waitFor(() => screen.getByRole("alert"))
    expect(alert.textContent).toBe(FORM_ERRORS.payee)
    expect(screen.getByTestId("step-error").textContent).toBe(changed)
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByText(FORM_ERRORS.payee)).toBeNull()
    expect(screen.getByTestId("step-error").textContent).toBe(changed)
    await act(async () => {
      wallet.setChain("0x14a34", true)
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeTruthy())
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.getByTestId("step-error").textContent).toBe(changed)

    navigate("/app/fund?step=9")
    await waitFor(() => expect(screen.getByTestId("url-step-notice").textContent).toBe(STEP_IGNORED))
    expect(window.location.search).toContain("step=9")
    await act(async () => {
      wallet.setChain("0x1", true)
    })
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    expect(screen.getByTestId("url-step-notice").textContent).toBe(STEP_IGNORED)
    expect(window.location.search).toContain("step=9")
    await act(async () => {
      wallet.setChain("0x14a34", true)
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeTruthy())
    expect(screen.getByTestId("url-step-notice").textContent).toBe(STEP_IGNORED)
  })

  it("does not leave step 1 when Enter is pressed on chain 1 with a payee", async () => {
    installProvider("0x1")
    renderFund()
    fireEvent.click(screen.getByTestId("journey-connect"))
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    fill("Payee wallet", PAYEE)
    fireEvent.submit(document.getElementById("create-claim")!)
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    expect(screen.queryByLabelText("From agent")).toBeNull()
    expect(reasonLine().textContent).toBe(SWITCH)
    expect(paragraphCopies(SWITCH)).toHaveLength(1)
  })

  async function renderFilledWrongChain() {
    const wallet = installProvider("0x1")
    renderFund()
    fireEvent.click(screen.getByTestId("journey-connect"))
    await waitFor(() => expect(reasonLine().textContent).toBe(SWITCH))
    fill("Payee wallet", PAYEE)
    return wallet
  }

  function expectStillOnWrongChainStep1(wallet: Wallet) {
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    expect(screen.queryByLabelText("From agent")).toBeNull()
    expect(screen.queryByTestId("review-step")).toBeNull()
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
    expect(screen.getByTestId("journey-switch").textContent).toBe("Switch to Base Sepolia")
    expect((screen.getByLabelText("Payee wallet") as HTMLInputElement).value).toBe(PAYEE)
    expect(wallet.calls.some((method) => SEND_METHODS.includes(method))).toBe(false)
  }

  it("Enter on a filled wrong-chain fund form stays on step 1", async () => {
    const wallet = await renderFilledWrongChain()
    const payee = screen.getByLabelText("Payee wallet")
    const form = payee.closest("form")
    if (!(form instanceof HTMLFormElement)) throw new Error("missing fund form")
    fireEvent.keyDown(payee, { key: "Enter", code: "Enter", keyCode: 13 })
    form.requestSubmit()
    expectStillOnWrongChainStep1(wallet)
  })

  it("submit on a filled wrong-chain fund form stays on step 1", async () => {
    const wallet = await renderFilledWrongChain()
    fireEvent.submit(document.getElementById("create-claim")!)
    expectStillOnWrongChainStep1(wallet)
  })

  it("Next on a filled fund step does not advance when the wallet check refuses", async () => {
    const wallet = installProvider("0x14a34")
    // The footer hides Next on the wrong chain. This leaves Next on screen and makes the wallet check refuse, which is the path onNext guards by itself.
    const refuse = vi.spyOn(guidedFooter, "flowMayAdvance").mockReturnValue(false)
    renderFund()
    await connectWallet()
    fill("Payee wallet", PAYEE)
    expect(screen.getByRole("button", { name: "Next" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    expect(screen.getByTestId("step-count").textContent).toBe("Step 1 of 4")
    expect(screen.queryByLabelText("From agent")).toBeNull()
    expect(screen.queryByTestId("review-step")).toBeNull()
    expect((screen.getByLabelText("Payee wallet") as HTMLInputElement).value).toBe(PAYEE)
    expect(wallet.calls.some((method) => SEND_METHODS.includes(method))).toBe(false)
    refuse.mockRestore()
  })

  it("Enter and submit on an empty or blank amount stay on step 3 without a second error", async () => {
    const wallet = installProvider("0x14a34")
    renderFund()
    await connectWallet()
    await goToAmount()
    for (const amount of ["", "   "]) {
      fill("Amount in ETH", amount)
      expect(reasonLine().textContent).toBe(FORM_ERRORS.valueEmpty)
      const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement
      expect(next.getAttribute("aria-disabled")).toBe("true")
      expect(next.hasAttribute("disabled")).toBe(false)
      const amountField = screen.getByLabelText("Amount in ETH")
      const form = amountField.closest("form")
      if (!(form instanceof HTMLFormElement)) throw new Error("missing fund form")
      fireEvent.keyDown(amountField, { key: "Enter", code: "Enter", keyCode: 13 })
      form.requestSubmit()
      fireEvent.click(next)
      fireEvent.submit(form)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
      })
      expect(screen.getAllByText(FORM_ERRORS.valueEmpty)).toHaveLength(1)
      expect(screen.queryByRole("alert")).toBeNull()
      expect(screen.queryByTestId("action-error")).toBeNull()
      expect(reasonLine().textContent).toBe(FORM_ERRORS.valueEmpty)
      expect(screen.getByTestId("step-count").textContent).toBe("Step 3 of 4")
      expect(screen.queryByTestId("review-step")).toBeNull()
    }
    expect(wallet.calls.some((method) => SEND_METHODS.includes(method))).toBe(false)
  })
})
