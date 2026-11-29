// @vitest-environment happy-dom

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { Address } from "viem"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BASE_SEPOLIA_CHAIN_ID } from "./addresses"
import { AGENT_ID_DECIMAL_TEXT, AGENT_ID_RANGE_TEXT, type IdentityRecord } from "./identity8004"
import { IdentityGateway } from "./IdentityGateway"
import type { SepoliaClient } from "./read"
import { createStubController } from "./RegisterWizard"
import { CONTINUE_IDENTITY, OPEN_WIZARD } from "./registerCopy"
import type { WizardController } from "./register/types"

const ZERO = "0x0000000000000000000000000000000000000000" as Address
const AGENT_WALLET = "0x1111111111111111111111111111111111111111" as Address
const OTHER_WALLET = "0x2222222222222222222222222222222222222222" as Address

const { readAgentIdentity, wallet, connectors, connect } = vi.hoisted(() => ({
  readAgentIdentity: vi.fn(),
  connectors: [] as { id: string; uid: string; name: string; rdns?: string }[],
  connect: vi.fn(),
  wallet: {
    isConnected: false,
    address: undefined as Address | undefined,
    chainId: undefined as number | undefined,
  },
}))

vi.mock("./identity8004", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./identity8004")>()
  return {
    ...actual,
    readAgentIdentity,
  }
})

vi.mock("wagmi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("wagmi")>()
  return {
    ...actual,
    useAccount: () => ({
      isConnected: wallet.isConnected,
      address: wallet.address,
      chainId: wallet.chainId,
      connector: undefined,
    }),
    useConnect: () => ({ connect, connectors, isPending: false, error: null }),
    useDisconnect: () => ({ disconnect: vi.fn() }),
  }
})

function record(agentId: bigint): IdentityRecord {
  return {
    agentId,
    owner: ZERO,
    agentWallet: ZERO,
    agentURI: "",
    implementation: ZERO,
    implementationMatches: true,
    registryDomain: {
      name: "agent-bv",
      version: "1",
      chainId: 84532n,
      verifyingContract: ZERO,
    },
    registryDomainMatches: true,
  }
}

function renderGateway(registerController: WizardController = createStubController()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <IdentityGateway
        client={{} as SepoliaClient}
        readsEnabled
        readsPending={false}
        blockedReason={null}
        registerController={registerController}
      />
    </QueryClientProvider>,
  )
}

// happy-dom strips newlines from an input's native value. Keep the typed string,
// including "15\n", so the change handler sees what was typed.
function typeAgentId(value: string): HTMLInputElement {
  const input = screen.getByTestId("agent-id")
  if (!(input instanceof HTMLInputElement)) throw new Error("agent-id is not an input")
  let typed = value
  Object.defineProperty(input, "value", {
    configurable: true,
    get() {
      return typed
    },
    set(next: string) {
      typed = String(next)
    },
  })
  act(() => {
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  return input
}

function signButton(): HTMLButtonElement | null {
  const found = screen.queryByTestId("identity-sign")
  if (found == null) return null
  if (!(found instanceof HTMLButtonElement)) throw new Error("identity-sign is not a button")
  return found
}

function expectNoEnabledSignButton() {
  const button = signButton()
  expect(button).not.toBeNull()
  if (button == null) throw new Error("identity-sign was not rendered")
  expect(button.disabled).toBe(true)
}

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  wallet.isConnected = false
  wallet.address = undefined
  wallet.chainId = undefined
  readAgentIdentity.mockReset()
  readAgentIdentity.mockImplementation(async (_client: unknown, agentId: bigint) => record(agentId))
})

afterEach(() => {
  cleanup()
})

describe("IdentityGateway agent id", () => {
  it("trims whitespace and a trailing newline before lookup and keeps the typed text", async () => {
    for (const value of [" 15 ", "15\n"]) {
      readAgentIdentity.mockClear()
      renderGateway()
      const input = typeAgentId(value)
      expect(input.value).toBe(value)
      await waitFor(() => {
        expect(readAgentIdentity).toHaveBeenCalledWith(expect.anything(), 15n)
      })
      expect(screen.queryByText(AGENT_ID_DECIMAL_TEXT)).toBeNull()
      cleanup()
    }
  })

  it("still shows the decimal error for 1.5 and does not read the registry", async () => {
    renderGateway()
    const input = typeAgentId("1.5")
    expect(input.value).toBe("1.5")
    expect(screen.getByText(AGENT_ID_DECIMAL_TEXT)).toBeTruthy()
    await act(async () => {
      await Promise.resolve()
    })
    expect(readAgentIdentity).not.toHaveBeenCalled()
  })

  it("shows the range error for 79 digits and for 2^256 and does not offer an enabled sign button", async () => {
    const two256 = (1n << 256n).toString()
    for (const value of ["1".repeat(79), two256]) {
      readAgentIdentity.mockClear()
      renderGateway()
      typeAgentId(value)
      expect(screen.getByText(AGENT_ID_RANGE_TEXT)).toBeTruthy()
      expect(signButton()).toBeNull()
      await act(async () => {
        await Promise.resolve()
      })
      expect(readAgentIdentity).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it("renders a disabled sign button when the connected wallet is not the agent wallet", async () => {
    wallet.isConnected = true
    wallet.address = OTHER_WALLET
    wallet.chainId = BASE_SEPOLIA_CHAIN_ID
    readAgentIdentity.mockImplementation(async (_client: unknown, agentId: bigint) => ({
      ...record(agentId),
      agentWallet: AGENT_WALLET,
    }))
    renderGateway()
    typeAgentId("15")
    await waitFor(() => {
      expect(readAgentIdentity).toHaveBeenCalledWith(expect.anything(), 15n)
      expectNoEnabledSignButton()
    })
  })

  it("leaves no enabled sign button after a valid id is replaced with an invalid one", async () => {
    wallet.isConnected = true
    wallet.address = OTHER_WALLET
    wallet.chainId = BASE_SEPOLIA_CHAIN_ID
    readAgentIdentity.mockImplementation(async (_client: unknown, agentId: bigint) => ({
      ...record(agentId),
      agentWallet: AGENT_WALLET,
    }))
    renderGateway()
    typeAgentId("15")
    await waitFor(() => {
      expectNoEnabledSignButton()
    })
    typeAgentId("1.5")
    await waitFor(() => {
      expect(screen.getByText(AGENT_ID_DECIMAL_TEXT)).toBeTruthy()
      expect(signButton()).toBeNull()
    })
    typeAgentId("1".repeat(79))
    await waitFor(() => {
      expect(screen.getByText(AGENT_ID_RANGE_TEXT)).toBeTruthy()
      expect(signButton()).toBeNull()
    })
  })

  it("renders the register wizard above the identity card and drops the jump link", () => {
    renderGateway()
    expect(screen.queryByTestId("register-jump")).toBeNull()
    expect(screen.queryByRole("link", { name: OPEN_WIZARD })).toBeNull()
    const wizard = screen.getByTestId("register-wizard")
    expect(wizard.getAttribute("id")).toBe("register-wizard")
    const card = screen.getByTestId("identity-gateway")
    expect(card.contains(wizard)).toBe(false)
    expect(wizard.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const onboarding = screen.getByTestId("identity-onboarding")
    expect(wizard.compareDocumentPosition(onboarding) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("pins Look signature-match wording in the identity card", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "IdentityGateway.tsx"), "utf8")
    expect(source).toContain('return "Signature matches the agent wallet."')
    expect(source).toContain("This page will not show a match.")
    expect(source).toContain("No match. The signature does not match the agent wallet.")
    expect(source).toContain("No match. The owner or agent wallet changed. Sign again.")
    expect(source).not.toContain("Verified.")
    expect(source).not.toContain("This page will not mark it verified.")
    expect(source).not.toContain("Not verified.")
    expect(source).toContain("The browser check only shows whether a signature matches the agent wallet.")
    expect(source).not.toContain("The browser check is a badge.")
    expect(source).not.toContain("Server-side admission comes later.")
    renderGateway()
    const muted = screen.getByTestId("identity-onboarding").querySelector("p.muted")
    expect(muted?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      "A bot with no agent id stays refused. The bot registers on the existing registry. The browser check only shows whether a signature matches the agent wallet.",
    )
  })

  it("keeps lookup working with the register wizard mounted", async () => {
    renderGateway()
    expect(screen.getByRole("heading", { name: "ERC-8004 identity" })).toBeTruthy()
    expect(screen.getByRole("heading", { name: "Register your bot" })).toBeTruthy()
    expect(screen.getByTestId("agent-id")).toBeTruthy()
    typeAgentId("15")
    await waitFor(() => {
      expect(readAgentIdentity).toHaveBeenCalledWith(expect.anything(), 15n)
    })
  })

  it("prefills the agent id from onRegistered and focuses the lookup", async () => {
    const scroll = vi.fn()
    HTMLElement.prototype.scrollIntoView = scroll
    renderGateway(
      createStubController({
        expanded: true,
        step: 5,
        txStatus: "confirmed",
        finalId: "42",
        globalId: "eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e:42",
        owner: AGENT_WALLET,
        provisionalId: "424242",
      }),
    )
    await act(async () => {
      screen.getByRole("button", { name: CONTINUE_IDENTITY }).click()
    })
    const input = screen.getByTestId("agent-id")
    expect(input).toBe(document.activeElement)
    if (!(input instanceof HTMLInputElement)) throw new Error("agent-id is not an input")
    expect(input.value).toBe("42")
    expect(input.value).not.toContain("eip155")
    expect(scroll).toHaveBeenCalled()
    expect(screen.queryByTestId("step-done")).toBeNull()
    await waitFor(() => {
      expect(readAgentIdentity).toHaveBeenCalledWith(expect.anything(), 42n)
    })
  })
  it("puts MetaMask first and preselected on the identity card, and never preselects Phantom", () => {
    connectors.splice(
      0,
      connectors.length,
      { id: "app.phantom", uid: "phantom", name: "Phantom", rdns: "app.phantom" },
      { id: "io.metamask", uid: "metamask", name: "MetaMask", rdns: "io.metamask" },
    )
    try {
      renderGateway()
      const buttons = screen.getAllByTestId("identity-wallet-choice")
      expect(buttons.map((button) => button.textContent)).toEqual(["Connect MetaMask", "Connect Phantom"])
      expect(buttons.map((button) => button.getAttribute("data-preselected"))).toEqual(["true", "false"])
      expect(buttons[1]?.className).toBe("secondary")
      expect(connect).not.toHaveBeenCalled()
    } finally {
      connectors.length = 0
    }
  })

  it("shows the identity card wallets with no default when MetaMask is missing", () => {
    connectors.splice(
      0,
      connectors.length,
      { id: "app.phantom", uid: "phantom", name: "Phantom", rdns: "app.phantom" },
      { id: "io.rabby", uid: "rabby", name: "Rabby", rdns: "io.rabby" },
    )
    try {
      renderGateway()
      const buttons = screen.getAllByTestId("identity-wallet-choice")
      expect(buttons.map((button) => button.textContent)).toEqual(["Connect Phantom", "Connect Rabby"])
      expect(buttons.every((button) => button.getAttribute("data-preselected") === "false")).toBe(true)
      expect(connect).not.toHaveBeenCalled()
    } finally {
      connectors.length = 0
    }
  })
})
