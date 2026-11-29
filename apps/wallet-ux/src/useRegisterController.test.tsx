// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, formatEther, getAddress, WaitForTransactionReceiptTimeoutError, type Address, type Hex } from "viem"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { identityRegistry8004Abi } from "./abi"
import { WALLET_HINT_MS, WALLET_HINT_TEXT } from "./actionButton"
import { resetPendingStore } from "./pendingTx"
import { RegisterWizard } from "./RegisterWizard"
import { shortHex } from "./register/shortHex"
import { baseSepoliaAddChainParams, registryAddress } from "./registry/register"
import {
  CANCELLED,
  CHAIN_LEFT,
  CHECK_AGAIN,
  CHECK_REGISTRATION,
  CONFIRM_IN_WALLET,
  CONNECT_REJECTED,
  CONNECT_WALLET,
  CONTINUE,
  CONTINUE_IDENTITY,
  DISCONNECTED,
  DROPPED,
  HUNG_PROMPT,
  OPEN_WIZARD,
  PASS_LINE,
  PENDING_TX,
  PICKING_UP,
  REPLACED_OTHER,
  REVIEW_AND_CONFIRM,
  SPED_UP,
  START_OVER,
  STILL_WAITING,
  SWITCH_TO_SEPOLIA,
  TAB_PASTE,
  WAITING_WALLET,
  WRONG_CHAIN,
  basescanTxUrl,
  insufficientGas,
  ownsAfterReplacement,
  stayedOn,
  switchToOwner,
  walletOnChain,
  walletSwitched,
  ALREADY_PENDING,
} from "./registerCopy"
import { resetSubmitLock } from "./submitLock"
import { REGISTER_PENDING_KEY, REGISTER_PENDING_SLOW_MS, useRegisterController, type RegisterReader } from "./useRegisterController"
import { INSTALL_WALLET_HINT } from "./walletHint"

const ADDR = getAddress(`0x${"12".repeat(20)}`)
const OTHER = getAddress(`0x${"ab".repeat(20)}`)
const HASH_A = `0x${"cd".repeat(32)}` as Hex
const HASH_B = `0x${"ef".repeat(32)}` as Hex
const SEPOLIA_HEX = `0x${(84532).toString(16)}`
const MAINNET_HEX = `0x${(1).toString(16)}`
const BASE_MAINNET_HEX = `0x${(8453).toString(16)}`
const REGISTRATION = JSON.stringify({ type: "registration-v1", name: "Demo" })
const AGENT_URI = "data:application/json;base64,e30="
const GAS = 21_000n
const FEE = 1_000_000_000n

const wagmiHarness = vi.hoisted(() => {
  const sendTransactionAsync = vi.fn(async () => `0x${"cd".repeat(32)}` as `0x${string}`)
  const account = {
    address: undefined as `0x${string}` | undefined,
    isConnected: false,
    chainId: undefined as number | undefined,
    connector: undefined,
    status: "disconnected",
  }
  const injectedProvider = async () => (window as Window & { ethereum?: unknown }).ethereum
  const defaultConnectors = () => [{ id: "injected", name: "Injected", getProvider: injectedProvider }]
  const connectors: { id: string; name: string; uid?: string; rdns?: string; getProvider: () => Promise<unknown> }[] = defaultConnectors()
  const connectCalls: unknown[] = []
  return { sendTransactionAsync, account, connectors, defaultConnectors, connectCalls, trackConnector: false }
})

vi.mock("wagmi", () => ({
  useAccount: () => wagmiHarness.account,
  useConnect: () => ({
    connectors: wagmiHarness.connectors,
    connectAsync: async ({ connector }: { connector: { getProvider: () => Promise<unknown> } }) => {
      wagmiHarness.connectCalls.push(connector)
      if (wagmiHarness.trackConnector) wagmiHarness.account.connector = connector as never
      const eth = (await connector.getProvider()) as { request: (args: { method: string }) => Promise<unknown> } | undefined
      if (!eth) throw Object.assign(new Error("no wallet"), { code: 4001 })
      const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[]
      const chain = (await eth.request({ method: "eth_chainId" })) as string
      const address = accounts[0]
      if (address) wagmiHarness.account.address = address as `0x${string}`
      wagmiHarness.account.isConnected = true
      wagmiHarness.account.chainId = Number.parseInt(chain, 16)
      wagmiHarness.account.status = "connected"
      return { accounts, chainId: wagmiHarness.account.chainId }
    },
  }),
  usePublicClient: () => null,
  useSendTransaction: () => ({ sendTransactionAsync: wagmiHarness.sendTransactionAsync, isPending: false }),
  useSwitchChain: () => ({ switchChain: () => undefined }),
  useWalletClient: () => ({ data: null }),
  useDisconnect: () => ({ disconnect: () => undefined }),
}))

type RequestLog = { method: string; params?: unknown }

type WaitArgs = {
  hash: Hex
  onReplaced?: (response: { reason: string; transaction: { hash: Hex } }) => void
}

class World {
  accounts: string[] = []
  chainId: string | null = SEPOLIA_HEX
  connectMode: "ok" | "reject" | "pending" = "ok"
  switchMode: "ok" | "reject" | "missing" = "ok"
  switchCalls = 0
  chainThrows = false
  provider: unknown = null
  log: RequestLog[] = []
  count = 0n
  balance = 10n ** 18n
  provisional = 424242n
  listeners = new Map<string, Set<(payload: unknown) => void>>()
  wait = vi.fn(async (args: WaitArgs) => successReceipt(args.hash, ADDR))
  reader: RegisterReader

  constructor() {
    const world = this
    this.reader = {
      chain: { id: 84532 },
      simulateContract: vi.fn(async () => ({ result: world.provisional })),
      estimateGas: vi.fn(async () => GAS),
      readContract: vi.fn(async () => world.count),
      getBalance: vi.fn(async () => world.balance),
      estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: FEE })),
      waitForTransactionReceipt: (args: WaitArgs) => world.wait(args),
      getTransactionReceipt: vi.fn(async () => ({ status: "success" as const })),
      call: vi.fn(async () => ({ data: "0x" })),
    } as unknown as RegisterReader
  }

  install() {
    const world = this
    const ethereum = {
      async request(args: { method: string; params?: unknown }) {
        world.log.push({ method: args.method, params: args.params })
        if (args.method === "eth_accounts") return [...world.accounts]
        if (args.method === "eth_chainId") {
          if (world.chainThrows) throw new Error("chain read failed")
          return world.chainId
        }
        if (args.method === "eth_requestAccounts") {
          if (world.connectMode === "reject") throw codeError(4001)
          if (world.connectMode === "pending") throw codeError(-32002)
          world.accounts = [ADDR]
          return [...world.accounts]
        }
        if (args.method === "wallet_switchEthereumChain") {
          world.switchCalls += 1
          const requested = chainParam(args.params)
          if (world.switchMode === "reject") throw codeError(4001)
          if (world.switchMode === "missing" && world.switchCalls === 1) throw codeError(4902)
          if (requested) world.chainId = requested
          wagmiHarness.account.chainId = typeof world.chainId === "string" ? Number.parseInt(world.chainId, 16) : undefined
          return null
        }
        if (args.method === "wallet_addEthereumChain") {
          world.switchMode = "ok"
          return null
        }
        throw new Error(`unexpected ${args.method}`)
      },
      on(event: string, listener: (payload: unknown) => void) {
        const set = world.listeners.get(event) ?? new Set()
        set.add(listener)
        world.listeners.set(event, set)
      },
      removeListener(event: string, listener: (payload: unknown) => void) {
        world.listeners.get(event)?.delete(listener)
      },
    }
    this.provider = ethereum
    ;(window as Window & { ethereum?: typeof ethereum }).ethereum = ethereum
  }

  emit(event: string, payload: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(payload)
  }

  methods(): string[] {
    return this.log.map((entry) => entry.method)
  }
}

function codeError(code: number): Error {
  return Object.assign(new Error(`wallet ${code}`), { code })
}

function chainParam(params: unknown): string | null {
  if (!Array.isArray(params)) return null
  const first = params[0]
  if (!first || typeof first !== "object" || !("chainId" in first)) return null
  const chainId = (first as { chainId?: unknown }).chainId
  return typeof chainId === "string" ? chainId : null
}

function registeredLog(agentId: bigint, owner: Address) {
  const topics = encodeEventTopics({
    abi: identityRegistry8004Abi,
    eventName: "Registered",
    args: { agentId, owner },
  }).filter((topic): topic is Hex => typeof topic === "string")
  const data = encodeAbiParameters([{ type: "string", name: "agentURI" }], [AGENT_URI])
  return { address: registryAddress(), topics, data }
}

function successReceipt(hash: Hex, owner: Address) {
  return {
    transactionHash: hash,
    status: "success",
    logs: [registeredLog(9001n, owner)],
  }
}

function Harness({ world, onRegistered }: { world: World; onRegistered: (id: string) => void }) {
  const wired = useRegisterController({ reader: world.reader, onRegistered })
  return (
    <>
      {wired.send}
      <RegisterWizard controller={wired.controller} onRegistered={onRegistered} />
    </>
  )
}

async function openPaste() {
  fireEvent.click(screen.getByRole("button", { name: OPEN_WIZARD }))
  fireEvent.click(screen.getByRole("tab", { name: TAB_PASTE }))
  fireEvent.change(screen.getByTestId("register-paste"), { target: { value: REGISTRATION } })
  fireEvent.click(screen.getByRole("button", { name: CHECK_REGISTRATION }))
  await screen.findByText(PASS_LINE)
}

async function connectWallet() {
  fireEvent.click(screen.getByRole("button", { name: CONNECT_WALLET }))
  await screen.findByRole("button", { name: CONTINUE })
}

async function reachDryRun() {
  await openPaste()
  await connectWallet()
  fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
  await screen.findByTestId("provisional-id")
}

async function reachConfirm() {
  await reachDryRun()
  fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
  await screen.findByTestId("step-confirm")
  fireEvent.click(screen.getByTestId("register-ack"))
}

type Prompt = { release: (hash: Hex) => void; fail: (error: unknown) => void }

async function startPrompt(world: World): Promise<Prompt> {
  let release: (hash: Hex) => void = () => undefined
  let fail: (error: unknown) => void = () => undefined
  wagmiHarness.sendTransactionAsync.mockImplementation(() => new Promise<Hex>((resolve, reject) => { release = resolve; fail = reject }))
  render(<Harness world={world} onRegistered={vi.fn()} />)
  await reachConfirm()
  fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
  await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
  return { release: (hash) => release(hash), fail: (error) => fail(error) }
}

function switchBackToSepolia(world: World) {
  world.chainId = SEPOLIA_HEX
  wagmiHarness.account.chainId = 84532
  act(() => world.emit("chainChanged", SEPOLIA_HEX))
}

function acknowledge() {
  const box = screen.getByTestId("register-ack") as HTMLInputElement
  if (!box.checked) fireEvent.click(box)
}

function stepperText(): string {
  return screen.getByTestId("wizard-stepper").textContent ?? ""
}

function switchChainIds(world: World): string[] {
  return world.log.filter((entry) => entry.method === "wallet_switchEthereumChain" || entry.method === "wallet_addEthereumChain").map((entry) => chainParam(entry.params) ?? "")
}

type FakeWallet = { request: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> }

function fakeWallet(): FakeWallet {
  return {
    request: vi.fn(async () => {
      throw new Error("this wallet must not be asked")
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  }
}

const PHANTOM_RDNS = "app.phantom"
const METAMASK_RDNS = "io.metamask"

/** Phantom owns window.ethereum and announces first. MetaMask answers through the World provider. */
function phantomAndMetaMask(world: World): FakeWallet {
  const phantom = fakeWallet()
  ;(window as Window & { ethereum?: unknown }).ethereum = phantom
  wagmiHarness.connectors.splice(
    0,
    wagmiHarness.connectors.length,
    { id: PHANTOM_RDNS, uid: "phantom", name: "Phantom", rdns: PHANTOM_RDNS, getProvider: async () => phantom },
    { id: METAMASK_RDNS, uid: "metamask", name: "MetaMask", rdns: METAMASK_RDNS, getProvider: async () => world.provider },
  )
  return phantom
}

function walletChoiceButtons(): HTMLButtonElement[] {
  return screen.getAllByTestId("wallet-choice") as HTMLButtonElement[]
}

describe("register wizard wallet states", () => {
  let world: World

  beforeEach(() => {
    world = new World()
    wagmiHarness.account.address = undefined
    wagmiHarness.account.isConnected = false
    wagmiHarness.account.chainId = undefined
    wagmiHarness.account.status = "disconnected"
    wagmiHarness.connectors.splice(0, wagmiHarness.connectors.length, ...wagmiHarness.defaultConnectors())
    wagmiHarness.connectCalls.length = 0
    wagmiHarness.trackConnector = false
    wagmiHarness.account.connector = undefined
    wagmiHarness.sendTransactionAsync.mockReset()
    wagmiHarness.sendTransactionAsync.mockImplementation(async () => HASH_A)
    sessionStorage.clear()
    localStorage.clear()
    resetSubmitLock()
    resetPendingStore()
    world.install()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    sessionStorage.clear()
    localStorage.clear()
    resetSubmitLock()
    resetPendingStore()
    delete (window as Window & { ethereum?: unknown }).ethereum
  })

  it("reads accounts and chain on load and does not request the wallet", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await waitFor(() => {
      expect(world.methods()).toContain("eth_accounts")
      expect(world.methods()).toContain("eth_chainId")
    })
    expect(world.methods().every((method) => method === "eth_accounts" || method === "eth_chainId")).toBe(true)
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("shows the install hint when no wallet is injected", async () => {
    delete (window as Window & { ethereum?: unknown }).ethereum
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    fireEvent.click(screen.getByRole("button", { name: CONNECT_WALLET }))
    expect((await screen.findByText(INSTALL_WALLET_HINT)).textContent).toBe(INSTALL_WALLET_HINT)
    expect(world.methods()).not.toContain("eth_requestAccounts")
  })

  it("shows the connect rejection and shares nothing", async () => {
    world.connectMode = "reject"
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    fireEvent.click(screen.getByRole("button", { name: CONNECT_WALLET }))
    expect(await screen.findByText(CONNECT_REJECTED)).toBeTruthy()
    expect(world.methods().filter((method) => method === "eth_requestAccounts")).toEqual(["eth_requestAccounts"])
  })

  it("does not send a second connect request when one is already open", async () => {
    world.connectMode = "pending"
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    fireEvent.click(screen.getByRole("button", { name: CONNECT_WALLET }))
    expect(await screen.findByText(ALREADY_PENDING)).toBeTruthy()
    const button = screen.getByRole("button", { name: WAITING_WALLET })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(world.methods().filter((method) => method === "eth_requestAccounts")).toEqual(["eth_requestAccounts"])
  })

  it("stays on the current chain when the switch is rejected", async () => {
    world.chainId = BASE_MAINNET_HEX
    world.switchMode = "reject"
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    await connectWallet()
    fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
    fireEvent.click(await screen.findByRole("button", { name: SWITCH_TO_SEPOLIA }))
    expect(await screen.findByText(stayedOn("chain 8453"))).toBeTruthy()
    expect(switchChainIds(world)).toEqual([SEPOLIA_HEX])
    expect(world.chainId).toBe(BASE_MAINNET_HEX)
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("adds Base Sepolia when the wallet does not have it, then switches once", async () => {
    world.chainId = `0x${(99).toString(16)}`
    world.switchMode = "missing"
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    await connectWallet()
    fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
    fireEvent.click(await screen.findByRole("button", { name: SWITCH_TO_SEPOLIA }))
    expect(await screen.findByTestId("provisional-id")).toBeTruthy()
    const added = world.log.find((entry) => entry.method === "wallet_addEthereumChain")
    expect(added?.params).toEqual([baseSepoliaAddChainParams])
    expect(switchChainIds(world).every((chainId) => chainId === SEPOLIA_HEX)).toBe(true)
    expect(switchChainIds(world)).not.toContain(MAINNET_HEX)
    expect(switchChainIds(world)).not.toContain(BASE_MAINNET_HEX)
    expect(world.switchCalls).toBe(2)
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("refuses Base mainnet and only offers the Sepolia switch", async () => {
    world.chainId = BASE_MAINNET_HEX
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    await connectWallet()
    fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
    expect(await screen.findByText(walletOnChain("chain 8453"))).toBeTruthy()
    expect(screen.queryByText(/mainnet/i)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: SWITCH_TO_SEPOLIA }))
    await screen.findByTestId("provisional-id")
    expect(switchChainIds(world)).toEqual([SEPOLIA_HEX])
  })

  it("disables confirm when the wallet cannot pay for gas", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.balance = 0n
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    const needed = (GAS * FEE * 120n) / 100n
    expect(await screen.findByText(insufficientGas(`${formatEther(needed)} test ETH`, `${formatEther(0n)} test ETH`))).toBeTruthy()
    expect((screen.getByRole("button", { name: CONFIRM_IN_WALLET }) as HTMLButtonElement).disabled).toBe(true)
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("returns to the dry run when the account changes before send", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachDryRun()
    act(() => world.emit("accountsChanged", [OTHER]))
    expect(await screen.findByText(walletSwitched(shortHex(OTHER)))).toBeTruthy()
    expect(screen.queryByTestId("provisional-id")).toBeNull()
    expect((screen.getByRole("button", { name: REVIEW_AND_CONFIRM }) as HTMLButtonElement).disabled).toBe(true)

    cleanup()
    world = new World()
    world.install()
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    act(() => world.emit("accountsChanged", [OTHER]))
    expect(await screen.findByText(walletSwitched(shortHex(OTHER)))).toBeTruthy()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
  })

  it("returns to the dry run when the chain changes before send", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachDryRun()
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    expect(screen.getByText(walletOnChain("chain 1"))).toBeTruthy()
    expect((screen.getByRole("button", { name: REVIEW_AND_CONFIRM }) as HTMLButtonElement).disabled).toBe(true)

    cleanup()
    world = new World()
    world.install()
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
  })

  it("reads the chain again on confirm and does not send off Base Sepolia", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.chainId = BASE_MAINNET_HEX
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(walletOnChain("chain 8453"))).toBeTruthy()
    expect(screen.queryByRole("button", { name: CHECK_AGAIN })).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
    expect(world.methods()).not.toContain("eth_sendTransaction")
  })

  it("shows the send rejection and sends nothing", async () => {
    wagmiHarness.sendTransactionAsync.mockRejectedValueOnce(Object.assign(new Error("rejected"), { code: 4001 }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText("You rejected the transaction. Nothing was sent.")).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("step-done")).toBeNull()
  })

  it("sends exactly once for a double click and a re-render", async () => {
    let release: (hash: Hex) => void = () => undefined
    wagmiHarness.sendTransactionAsync.mockImplementation(() => new Promise<Hex>((resolve) => { release = resolve }))
    const view = render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    const button = screen.getByRole("button", { name: CONFIRM_IN_WALLET })
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
    view.rerender(<Harness world={world} onRegistered={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: WAITING_WALLET }))
    expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1)
    expect(world.methods()).not.toContain("eth_sendTransaction")
    await act(async () => {
      release(HASH_A)
    })
  })

  it("follows a sped-up transaction and takes the id from the registry event", async () => {
    let release: (receipt: ReturnType<typeof successReceipt>) => void = () => undefined
    let calls = 0
    world.wait.mockImplementation(async (args: { hash: Hex; onReplaced?: (response: { reason: string; transaction: { hash: Hex } }) => void }) => {
      calls += 1
      if (calls === 1) {
        args.onReplaced?.({ reason: "repriced", transaction: { hash: HASH_B } })
        return { transactionHash: args.hash, status: "success", logs: [] }
      }
      return new Promise((resolve) => {
        release = resolve
      })
    })
    const onRegistered = vi.fn()
    render(<Harness world={world} onRegistered={onRegistered} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(SPED_UP)).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_B)}"]`)).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeNull()
    await act(async () => {
      release(successReceipt(HASH_B, ADDR))
    })
    expect((await screen.findByTestId("final-agent-id")).textContent).toBe("9001")
    expect(screen.getByTestId("final-agent-id").textContent).not.toBe(world.provisional.toString())
    expect(onRegistered).toHaveBeenCalledWith("9001")
    expect(onRegistered).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: CONTINUE_IDENTITY }))
    // confirm prefill, then hook onContinueToIdentity, then RegisterWizard onRegistered
    expect(onRegistered).toHaveBeenCalledTimes(3)
    expect(onRegistered.mock.calls.every((call) => call[0] === "9001")).toBe(true)
  })

  it("reports a replaced transaction and warns when the wallet owns more agents", async () => {
    world.count = 1n
    world.wait.mockImplementation(async (args: { onReplaced?: (response: { reason: string; transaction: { hash: Hex } }) => void }) => {
      args.onReplaced?.({ reason: "replaced", transaction: { hash: HASH_B } })
      return successReceipt(HASH_A, ADDR)
    })
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(REPLACED_OTHER)).toBeTruthy()
    world.count = 2n
    fireEvent.click(screen.getByRole("button", { name: START_OVER }))
    expect(await screen.findByText(ownsAfterReplacement(2n))).toBeTruthy()
    expect(screen.getByText(REPLACED_OTHER)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: START_OVER }))
    expect(await screen.findByTestId("step-file")).toBeTruthy()
  })

  it("reports a cancelled transaction with start over", async () => {
    world.wait.mockImplementation(async (args: { onReplaced?: (response: { reason: string; transaction: { hash: Hex } }) => void }) => {
      args.onReplaced?.({ reason: "cancelled", transaction: { hash: HASH_B } })
      return successReceipt(HASH_A, ADDR)
    })
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(CANCELLED)).toBeTruthy()
    expect(screen.getByRole("button", { name: START_OVER })).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1)
  })

  it("reports a dropped transaction and does not treat a timeout as dropped", async () => {
    world.wait.mockImplementation(async (args: { hash: Hex; onReplaced?: (response: { reason: string; transaction: { hash: Hex } }) => void }) => {
      args.onReplaced?.({ reason: "dropped", transaction: { hash: HASH_B } })
      return successReceipt(args.hash, ADDR)
    })
    const view = render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(DROPPED)).toBeTruthy()
    expect(screen.getByRole("button", { name: START_OVER })).toBeTruthy()

    cleanup()
    view.unmount()
    wagmiHarness.sendTransactionAsync.mockClear()
    world = new World()
    world.install()
    let waits = 0
    world.wait.mockImplementation((args: { hash: Hex }) => {
      waits += 1
      if (waits === 1) throw new WaitForTransactionReceiptTimeoutError({ hash: args.hash })
      return new Promise(() => undefined)
    })
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(STILL_WAITING)).toBeTruthy()
    expect(screen.queryByText(DROPPED)).toBeNull()
    expect(screen.getByText(PENDING_TX)).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1)
  })

  it("keeps tracking the hash when the account or chain changes after send", async () => {
    let release: (receipt: ReturnType<typeof successReceipt>) => void = () => undefined
    world.wait.mockImplementation(() => new Promise((resolve) => { release = resolve }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(PENDING_TX)).toBeTruthy()
    act(() => world.emit("accountsChanged", [OTHER]))
    expect(screen.getByTestId("step-done")).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeTruthy()
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(screen.queryByText(CHAIN_LEFT)).toBeNull()
    expect(screen.getByText(PENDING_TX)).toBeTruthy()
    await act(async () => {
      release(successReceipt(HASH_A, ADDR))
    })
    expect(await screen.findByText(switchToOwner(shortHex(ADDR)))).toBeTruthy()
    expect(screen.getByRole("button", { name: CONTINUE_IDENTITY })).toBeTruthy()
    expect(screen.getByTestId("final-agent-id").textContent).toBe("9001")
  })

  it("keeps tracking after the wallet disconnects", async () => {
    let release: (receipt: ReturnType<typeof successReceipt>) => void = () => undefined
    world.wait.mockImplementation(() => new Promise((resolve) => { release = resolve }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(PENDING_TX)).toBeTruthy()
    act(() => world.emit("accountsChanged", []))
    expect(screen.getByText(DISCONNECTED)).toBeTruthy()
    expect(screen.getByText(PENDING_TX)).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1)
    await act(async () => {
      release(successReceipt(HASH_A, ADDR))
    })
    expect((await screen.findByTestId("final-agent-id")).textContent).toBe("9001")
  })

  it("resumes a stored transaction without asking the wallet again", async () => {
    world.accounts = [ADDR]
    let release: (receipt: ReturnType<typeof successReceipt>) => void = () => undefined
    world.wait.mockImplementation(() => new Promise((resolve) => { release = resolve }))
    sessionStorage.setItem(REGISTER_PENDING_KEY, JSON.stringify({
      chainId: 84532,
      from: ADDR,
      hash: HASH_A,
      uriHash: `0x${"12".repeat(32)}`,
      startedAt: Date.now(),
      existingCount: "0",
    }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    expect(await screen.findByText(PICKING_UP)).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeTruthy()
    await waitFor(() => expect(world.wait).toHaveBeenCalled())
    expect(world.methods().every((method) => method === "eth_accounts" || method === "eth_chainId")).toBe(true)
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
    await act(async () => {
      release(successReceipt(HASH_A, ADDR))
    })
    expect((await screen.findByTestId("final-agent-id")).textContent).toBe("9001")
  })

  it("shows the slow notice for an old pending transaction without calling it dropped", async () => {
    world.wait.mockImplementation(() => new Promise(() => undefined))
    sessionStorage.setItem(REGISTER_PENDING_KEY, JSON.stringify({
      chainId: 84532,
      from: ADDR,
      hash: HASH_A,
      uriHash: `0x${"12".repeat(32)}`,
      startedAt: Date.now() - REGISTER_PENDING_SLOW_MS - 1,
      existingCount: "0",
    }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    expect(await screen.findByText(STILL_WAITING)).toBeTruthy()
    expect(screen.getByText(PICKING_UP)).toBeTruthy()
    expect(screen.queryByText(DROPPED)).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("shows the wallet hint while the prompt is open and never a reset", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let release: (hash: Hex) => void = () => undefined
    wagmiHarness.sendTransactionAsync.mockImplementation(() => new Promise<Hex>((resolve) => { release = resolve }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WALLET_HINT_TEXT)).toBeTruthy()
    expect(screen.queryByRole("button", { name: /reset|try again/i })).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_HINT_MS)
    })
    expect(screen.getByText(HUNG_PROMPT)).toBeTruthy()
    expect(screen.queryByRole("button", { name: /reset|try again/i })).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1)
    await act(async () => {
      release(HASH_A)
    })
  })

  it("the wallet send and the preflight carry the pasted URI, value 0 and chainId 84532", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
    const sent = (wagmiHarness.sendTransactionAsync.mock.calls as unknown as [{ to: Address; data: Hex; value: bigint; chainId: number }][])[0]?.[0]
    expect(sent).toBeTruthy()
    if (!sent) throw new Error("missing send")
    const expectedUri = `data:application/json;base64,${Buffer.from(REGISTRATION).toString("base64")}`
    const decoded = decodeFunctionData({ abi: identityRegistry8004Abi, data: sent.data })
    expect(decoded.functionName).toBe("register")
    expect(decoded.args).toEqual([expectedUri])
    expect(sent.to).toBe(registryAddress())
    expect(sent.to).toBe("0x8004A818BFB912233c491871b3d84c89A494BD9e")
    expect(sent.value).toBe(0n)
    expect(sent.chainId).toBe(84532)
    const pre = ((world.reader as unknown as { call: { mock: { calls: [{ to: Address; data: Hex; value: bigint }][] } } }).call.mock.calls)[0]?.[0]
    expect(pre).toBeTruthy()
    if (!pre) throw new Error("missing preflight")
    expect(pre.data).toBe(sent.data)
    expect(pre.to).toBe(registryAddress())
    expect(pre.value).toBe(0n)
  })

  it("aborts the wallet prompt when the chain changes before the send is confirmed", async () => {
    let release: (hash: Hex) => void = () => undefined
    wagmiHarness.sendTransactionAsync.mockImplementation(() => new Promise<Hex>((resolve) => { release = resolve }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    expect(screen.queryByTestId("step-done")).toBeNull()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    await act(async () => { release(HASH_A) })
    expect(screen.queryByTestId("step-done")).toBeNull()
    expect(screen.queryByText(PENDING_TX)).toBeNull()
    expect(screen.getByText(CHAIN_LEFT)).toBeTruthy()
  })

  it("refuses the send when eth_chainId is not 84532 after preflight", async () => {
    const original = world.reader.call
    ;(world.reader as { call: typeof original }).call = vi.fn(async (args) => {
      world.chainId = BASE_MAINNET_HEX
      return original ? original(args) : { data: "0x" }
    })
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("a chain change during a plain re-check is not overwritten by the stale quote", async () => {
    world.balance = 0n
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachDryRun().catch(() => undefined)
    const simulate = world.reader.simulateContract as unknown as { mockImplementation: (f: () => Promise<unknown>) => void; mock: { calls: unknown[] } }
    let release: (value: { result: bigint }) => void = () => undefined
    simulate.mockImplementation(() => new Promise((resolve) => { release = resolve as typeof release }))
    fireEvent.click(screen.getByRole("button", { name: CHECK_AGAIN }))
    await waitFor(() => expect(simulate.mock.calls.length).toBe(2))
    world.chainId = MAINNET_HEX
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(screen.getByText(CHAIN_LEFT)).toBeTruthy()
    world.balance = 10n ** 18n
    await act(async () => { release({ result: 424242n }) })
    expect(screen.getByText(CHAIN_LEFT)).toBeTruthy()
    expect(screen.queryByTestId("provisional-id")).toBeNull()
    expect(stepperText()).toContain("Step 3 of 5")
  })

  it("ignores the late hash of an aborted prompt while a new prompt is open", async () => {
    const resolvers: ((hash: Hex) => void)[] = []
    wagmiHarness.sendTransactionAsync.mockImplementation(() => new Promise<Hex>((resolve) => { resolvers.push(resolve) }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(resolvers.length).toBe(1))
    world.chainId = MAINNET_HEX
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    switchBackToSepolia(world)
    fireEvent.click(screen.getByRole("button", { name: CHECK_AGAIN }))
    await screen.findByTestId("provisional-id")
    fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
    await screen.findByTestId("step-confirm")
    acknowledge()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(resolvers.length).toBe(2))
    await act(async () => { resolvers[0]?.(HASH_A) })
    expect(screen.queryByTestId("step-done")).toBeNull()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeNull()
    expect(screen.getByRole("button", { name: WAITING_WALLET })).toBeTruthy()
    await act(async () => { resolvers[1]?.(HASH_B) })
    expect(await screen.findByTestId("step-done")).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_B)}"]`)).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeNull()
  })

  it("aborts the prompt when the account changes and ignores a later hash", async () => {
    const prompt = await startPrompt(world)
    expect(screen.getByRole("button", { name: WAITING_WALLET })).toBeTruthy()
    act(() => world.emit("accountsChanged", [OTHER]))
    expect(await screen.findByText(walletSwitched(shortHex(OTHER)))).toBeTruthy()
    expect(screen.queryByRole("button", { name: WAITING_WALLET })).toBeNull()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(stepperText()).toContain("Step 3 of 5")
    await act(async () => { prompt.release(HASH_A) })
    expect(screen.queryByTestId("step-done")).toBeNull()
    expect(screen.queryByText(PENDING_TX)).toBeNull()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeNull()
    expect(screen.getByText(walletSwitched(shortHex(OTHER)))).toBeTruthy()
  })

  it("aborts the prompt when the wallet disconnects and ignores a later hash", async () => {
    const prompt = await startPrompt(world)
    act(() => world.emit("accountsChanged", []))
    await waitFor(() => expect(screen.queryByRole("button", { name: WAITING_WALLET })).toBeNull())
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    await act(async () => { prompt.release(HASH_A) })
    expect(screen.queryByTestId("step-done")).toBeNull()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeNull()
    expect(screen.getByRole("button", { name: CONNECT_WALLET })).toBeTruthy()
  })

  it("aborts the prompt on a chainChanged that reports Base Sepolia again", async () => {
    const prompt = await startPrompt(world)
    act(() => world.emit("chainChanged", SEPOLIA_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    expect(screen.queryByRole("button", { name: WAITING_WALLET })).toBeNull()
    await act(async () => { prompt.release(HASH_A) })
    expect(screen.queryByTestId("step-done")).toBeNull()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_A)}"]`)).toBeNull()
  })

  it("keeps the chain-left state and step 3 when an aborted prompt is rejected late", async () => {
    const prompt = await startPrompt(world)
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    await act(async () => { prompt.fail(Object.assign(new Error("rejected"), { code: 4001 })) })
    expect(screen.getByText(CHAIN_LEFT)).toBeTruthy()
    expect(stepperText()).toContain("Step 3 of 5")
    expect(screen.queryByText("You rejected the transaction. Nothing was sent.")).toBeNull()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
  })

  it("clears the waiting state and the quote on abort, and a second send works after the late settle", async () => {
    const prompt = await startPrompt(world)
    world.chainId = MAINNET_HEX
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    expect(stepperText()).toContain("Step 3 of 5")
    expect(screen.queryByRole("button", { name: WAITING_WALLET })).toBeNull()
    expect(screen.queryByTestId("provisional-id")).toBeNull()
    await act(async () => { prompt.fail(Object.assign(new Error("rejected"), { code: 4001 })) })
    switchBackToSepolia(world)
    wagmiHarness.sendTransactionAsync.mockImplementation(async () => HASH_B)
    fireEvent.click(screen.getByRole("button", { name: CHECK_AGAIN }))
    await screen.findByTestId("provisional-id")
    fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
    await screen.findByTestId("step-confirm")
    acknowledge()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(2))
    expect(await screen.findByTestId("step-done")).toBeTruthy()
    expect(document.querySelector(`a[href="${basescanTxUrl(HASH_B)}"]`)).toBeTruthy()
  })

  it("does not abort after the send is recorded", async () => {
    const prompt = await startPrompt(world)
    await act(async () => { prompt.release(HASH_A) })
    expect(await screen.findByTestId("step-done")).toBeTruthy()
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(screen.queryByText(CHAIN_LEFT)).toBeNull()
    expect(screen.getByTestId("step-done")).toBeTruthy()
  })

  it("reads eth_chainId from the connector provider, not window.ethereum, and refuses a non-84532 id", async () => {
    const request = vi.fn(async () => MAINNET_HEX)
    wagmiHarness.account.connector = { getProvider: async () => ({ request }) } as never
    try {
      render(<Harness world={world} onRegistered={vi.fn()} />)
      await reachConfirm()
      fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
      expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
      expect(request).toHaveBeenCalledWith({ method: "eth_chainId" })
      expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
    } finally {
      wagmiHarness.account.connector = undefined
    }
  })

  it("refuses the send when the connector provider returns an unreadable or missing eth_chainId", async () => {
    for (const bad of [undefined, null, "", "0x", "garbage", "0xzz"]) {
      cleanup()
      world = new World()
      world.install()
      wagmiHarness.sendTransactionAsync.mockClear()
      wagmiHarness.account.connector = { getProvider: async () => ({ request: async () => bad }) } as never
      try {
        render(<Harness world={world} onRegistered={vi.fn()} />)
        await reachConfirm()
        fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
        expect(await screen.findByText(WRONG_CHAIN), String(bad)).toBeTruthy()
        expect(wagmiHarness.sendTransactionAsync, String(bad)).not.toHaveBeenCalled()
      } finally {
        wagmiHarness.account.connector = undefined
      }
    }
  })

  it("refuses the send when the connector provider throws on eth_chainId", async () => {
    wagmiHarness.account.connector = { getProvider: async () => ({ request: async () => { throw new Error("rpc down") } }) } as never
    try {
      render(<Harness world={world} onRegistered={vi.fn()} />)
      await reachConfirm()
      fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
      await waitFor(() => expect(screen.queryByRole("button", { name: WAITING_WALLET })).toBeNull())
      expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
      expect(screen.queryByTestId("step-done")).toBeNull()
    } finally {
      wagmiHarness.account.connector = undefined
    }
  })

  it("refuses the send when no wallet provider can answer eth_chainId", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    delete (window as Window & { ethereum?: unknown }).ethereum
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
    expect(screen.queryByTestId("step-done")).toBeNull()
  })

  it("refuses the send, with no window.ethereum fallback, when the connected wallet's provider cannot be loaded", async () => {
    wagmiHarness.account.connector = { getProvider: async () => { throw new Error("not ready") } } as never
    try {
      render(<Harness world={world} onRegistered={vi.fn()} />)
      await reachConfirm()
      fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
      await waitFor(() => expect(screen.queryByRole("button", { name: WAITING_WALLET })).toBeNull())
      expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
      expect(screen.queryByTestId("step-done")).toBeNull()
    } finally {
      wagmiHarness.account.connector = undefined
    }
  })

  it("shows the wrong-chain banner and Check again when confirm reads a null chain id", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.chainId = null
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect((screen.getByRole("button", { name: REVIEW_AND_CONFIRM }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("shows the wrong-chain banner and Check again when confirm reads an unparseable chain id", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.chainId = "garbage"
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect((screen.getByRole("button", { name: REVIEW_AND_CONFIRM }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("Check again recovers when the chain becomes 84532 after an unreadable confirm read", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.chainId = null
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
    world.chainId = SEPOLIA_HEX
    wagmiHarness.account.chainId = 84532
    fireEvent.click(screen.getByRole("button", { name: CHECK_AGAIN }))
    await screen.findByTestId("provisional-id")
    expect(screen.queryByText(WRONG_CHAIN)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
    await screen.findByTestId("step-confirm")
    acknowledge()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId("step-done")).toBeTruthy()
  })

  it("keeps the wrong-chain banner when Check again still cannot read the chain", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.chainId = null
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: CHECK_AGAIN }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect((screen.getByRole("button", { name: REVIEW_AND_CONFIRM }) as HTMLButtonElement).disabled).toBe(true)
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("shows the wrong-chain banner and Check again when the second confirm chain read is unreadable", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    const original = world.reader.getBalance
    world.reader.getBalance = vi.fn(async () => {
      world.chainId = "garbage"
      return original ? original({} as never) : world.balance
    }) as typeof original
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })

  it("shows the wrong-chain banner and Check again when Review cannot re-read the chain", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachDryRun()
    const original = world.reader.getBalance
    world.reader.getBalance = vi.fn(async () => {
      world.chainId = null
      return original ? original({} as never) : world.balance
    }) as typeof original
    fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
  })
  it("lists MetaMask first and preselected, and never sends a request to Phantom", async () => {
    const phantom = phantomAndMetaMask(world)
    wagmiHarness.trackConnector = true
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    const buttons = walletChoiceButtons()
    expect(buttons.map((button) => button.textContent)).toEqual(["Connect MetaMask", "Connect Phantom"])
    expect(buttons.map((button) => button.getAttribute("data-preselected"))).toEqual(["true", "false"])
    expect(buttons[1]?.className).toBe("secondary")
    fireEvent.click(buttons[0] as HTMLButtonElement)
    await screen.findByRole("button", { name: CONTINUE })
    expect((wagmiHarness.connectCalls[0] as { id: string }).id).toBe(METAMASK_RDNS)
    fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
    await screen.findByTestId("provisional-id")
    fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
    await screen.findByTestId("step-confirm")
    acknowledge()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
    expect(world.methods()).toEqual(expect.arrayContaining(["eth_requestAccounts", "eth_accounts", "eth_chainId"]))
    expect(phantom.request).not.toHaveBeenCalled()
    expect(phantom.on).not.toHaveBeenCalled()
  })

  it("sends the Base Sepolia switch to the chosen wallet, not to window.ethereum", async () => {
    const phantom = phantomAndMetaMask(world)
    world.chainId = BASE_MAINNET_HEX
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    fireEvent.click(walletChoiceButtons()[0] as HTMLButtonElement)
    await screen.findByRole("button", { name: CONTINUE })
    fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
    fireEvent.click(await screen.findByRole("button", { name: SWITCH_TO_SEPOLIA }))
    await screen.findByTestId("provisional-id")
    expect(switchChainIds(world)).toEqual([SEPOLIA_HEX])
    expect(phantom.request).not.toHaveBeenCalled()
  })

  it("aborts the open prompt on a chainChanged from the chosen wallet", async () => {
    phantomAndMetaMask(world)
    wagmiHarness.trackConnector = true
    let release: (hash: Hex) => void = () => undefined
    wagmiHarness.sendTransactionAsync.mockImplementation(() => new Promise<Hex>((resolve) => { release = resolve }))
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    fireEvent.click(walletChoiceButtons()[0] as HTMLButtonElement)
    await screen.findByRole("button", { name: CONTINUE })
    fireEvent.click(screen.getByRole("button", { name: CONTINUE }))
    await screen.findByTestId("provisional-id")
    fireEvent.click(screen.getByRole("button", { name: REVIEW_AND_CONFIRM }))
    await screen.findByTestId("step-confirm")
    acknowledge()
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    await waitFor(() => expect(wagmiHarness.sendTransactionAsync).toHaveBeenCalledTimes(1))
    world.chainId = MAINNET_HEX
    act(() => world.emit("chainChanged", MAINNET_HEX))
    expect(await screen.findByText(CHAIN_LEFT)).toBeTruthy()
    await act(async () => { release(HASH_A) })
    expect(screen.queryByTestId("step-done")).toBeNull()
  })

  it("shows every wallet with no default when MetaMask is missing, and reads nothing before a click", async () => {
    const phantom = fakeWallet()
    ;(window as Window & { ethereum?: unknown }).ethereum = phantom
    wagmiHarness.connectors.splice(
      0,
      wagmiHarness.connectors.length,
      { id: PHANTOM_RDNS, uid: "phantom", name: "Phantom", rdns: PHANTOM_RDNS, getProvider: async () => phantom },
      { id: "io.rabby", uid: "rabby", name: "Rabby", rdns: "io.rabby", getProvider: async () => world.provider },
    )
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    const buttons = walletChoiceButtons()
    expect(buttons.map((button) => button.textContent)).toEqual(["Connect Phantom", "Connect Rabby"])
    expect(buttons.every((button) => button.getAttribute("data-preselected") === "false")).toBe(true)
    expect(phantom.request).not.toHaveBeenCalled()
    expect(world.methods()).toEqual([])
    fireEvent.click(buttons[1] as HTMLButtonElement)
    await screen.findByRole("button", { name: CONTINUE })
    expect((wagmiHarness.connectCalls[0] as { id: string }).id).toBe("io.rabby")
    expect(phantom.request).not.toHaveBeenCalled()
  })

  it("does not preselect or read through Phantom when it is the only wallet", async () => {
    const phantom = fakeWallet()
    wagmiHarness.connectors.splice(0, wagmiHarness.connectors.length, {
      id: PHANTOM_RDNS,
      uid: "phantom",
      name: "Phantom",
      rdns: PHANTOM_RDNS,
      getProvider: async () => phantom,
    })
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await openPaste()
    const buttons = walletChoiceButtons()
    expect(buttons.map((button) => button.getAttribute("data-preselected"))).toEqual(["false"])
    expect(phantom.request).not.toHaveBeenCalled()
    expect(wagmiHarness.connectCalls).toHaveLength(0)
  })

  it("P3-6: a thrown eth_chainId at Confirm goes back to step 3 with the wrong-chain banner and Check again, not the unrecognized error", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    world.chainThrows = true
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect((screen.getByRole("button", { name: REVIEW_AND_CONFIRM }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(screen.queryByText(/unrecognized error/i)).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
    expect(world.methods()).not.toContain("eth_sendTransaction")
  })

  it("fails closed to the wrong-chain banner when the chosen wallet has no provider at confirm", async () => {
    render(<Harness world={world} onRegistered={vi.fn()} />)
    await reachConfirm()
    const chosen = wagmiHarness.connectors[0]
    if (!chosen) throw new Error("no connector")
    chosen.getProvider = async () => undefined
    fireEvent.click(screen.getByRole("button", { name: CONFIRM_IN_WALLET }))
    expect(await screen.findByText(WRONG_CHAIN)).toBeTruthy()
    expect(screen.getByTestId("step-dry-run")).toBeTruthy()
    expect(screen.getByRole("button", { name: CHECK_AGAIN })).toBeTruthy()
    expect(screen.queryByTestId("step-confirm")).toBeNull()
    expect(wagmiHarness.sendTransactionAsync).not.toHaveBeenCalled()
  })
})
