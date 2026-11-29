import { describe, expect, it, vi, afterEach } from "vitest"
import {
  BindingRequestError,
  bindingLookupUrl,
  bindingRoot,
  bindingVerifyUrl,
  lookupBindingAgents,
  parseAgentQuery,
  parseLookupResponse,
  verifyBindingOnWorker,
} from "./client"
import { LIVE_ESCROW_ADDRESS, RETIRED_ESCROW_ADDRESSES } from "./constants"
import { Phase1BindingError } from "./errors"
import {
  BINDING_PAYER_ADDRESS,
  BINDING_PAYER_AGENT_ID,
  BINDING_PAYER_BOT_ID,
  BINDING_RELAYER_URL,
  DEFAULT_PAYER_AGENT,
  installBindingFetchMock,
  lookupBody,
} from "./testKit.test"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("binding client", () => {
  it("builds the lookup and verify URLs from VITE_CLAIM_RELAYER_URL, including a trailing /v1/claims", () => {
    expect(bindingRoot("https://relayer.example.test/v1/claims")).toBe("https://relayer.example.test")
    expect(bindingLookupUrl("https://relayer.example.test", { agentId: "10976", version: "1" })).toBe(
      "https://relayer.example.test/v1/binding/lookup?chainId=84532&version=1&agentId=10976",
    )
    expect(bindingVerifyUrl("https://relayer.example.test")).toBe("https://relayer.example.test/v1/binding/verify")
    expect(() => bindingRoot("https://user:pass@relayer.example.test")).toThrow(BindingRequestError)
    expect(() => bindingLookupUrl("https://relayer.example.test", { agentId: "10976", chainId: 1 })).toThrow(Phase1BindingError)
  })

  it("parses a decimal agent id or an agent wallet and rejects empty or mixed input", () => {
    expect(parseAgentQuery("10976")).toEqual({ agentId: "10976" })
    expect(parseAgentQuery("  0x" + BINDING_PAYER_ADDRESS.slice(2) + "  ")).toEqual({ agentWallet: BINDING_PAYER_ADDRESS })
    expect(parseAgentQuery("")).toEqual({ error: "Enter a decimal agent id or an agent wallet address." })
    expect(parseAgentQuery("0xzz")).toEqual({ error: "Enter a decimal agent id or an agent wallet address." })
  })

  it("looks up an agent through the worker and does not create a browser RPC client", async () => {
    const world = installBindingFetchMock()
    const result = await lookupBindingAgents({
      relayerUrl: BINDING_RELAYER_URL,
      query: { agentId: BINDING_PAYER_AGENT_ID, version: 1n },
    })
    expect(result.agents).toHaveLength(1)
    expect(result.agents[0]?.botId).toBe(BINDING_PAYER_BOT_ID)
    expect(result.escrow).toBe(LIVE_ESCROW_ADDRESS)
    expect(world.calls).toHaveLength(1)
    expect(world.calls[0]?.url).toContain("/v1/binding/lookup")
    expect(world.calls[0]?.url).toContain("agentId=10976")
    expect(world.calls.every((call) => !call.url.includes("sepolia.base.org"))).toBe(true)
  })

  it("fails closed on a retired escrow in a worker payload", () => {
    expect(() =>
      parseLookupResponse(
        lookupBody([DEFAULT_PAYER_AGENT], { escrow: RETIRED_ESCROW_ADDRESSES[0] }),
      ),
    ).toThrow(Phase1BindingError)
    try {
      parseLookupResponse(lookupBody([DEFAULT_PAYER_AGENT], { escrow: RETIRED_ESCROW_ADDRESSES[0] }))
    } catch (error) {
      expect(error).toBeInstanceOf(Phase1BindingError)
      expect((error as Phase1BindingError).code).toBe("RETIRED_ESCROW")
    }
    expect(() =>
      parseLookupResponse(lookupBody([DEFAULT_PAYER_AGENT], { escrow: RETIRED_ESCROW_ADDRESSES[1] })),
    ).toThrow(/retired/)
  })

  it("fails closed when the worker is down or the botId does not match the pinned derivation", async () => {
    installBindingFetchMock({
      lookup: async () => new Response("nope", { status: 502, headers: { "content-type": "text/plain" } }),
    })
    await expect(
      lookupBindingAgents({ relayerUrl: BINDING_RELAYER_URL, query: { agentId: "10976" } }),
    ).rejects.toBeInstanceOf(BindingRequestError)

    expect(() =>
      parseLookupResponse(
        lookupBody([
          {
            ...DEFAULT_PAYER_AGENT,
            botId: `0x${"ab".repeat(32)}`,
          },
        ]),
      ),
    ).toThrow(Phase1BindingError)
  })

  it("posts a verify body to the worker", async () => {
    const world = installBindingFetchMock()
    const result = await verifyBindingOnWorker({
      relayerUrl: BINDING_RELAYER_URL,
      connectedWallet: BINDING_PAYER_ADDRESS,
      message: {
        agentId: BINDING_PAYER_AGENT_ID,
        version: 1n,
        botId: BINDING_PAYER_BOT_ID,
        vault: "0x1463D664fA467FBCDA4B05443434494f05e565bc",
        escrow: LIVE_ESCROW_ADDRESS,
        agentWallet: BINDING_PAYER_ADDRESS,
        issuedAt: 1_700_000_000n,
        expiresAt: 1_700_000_600n,
      },
      signature: `0x${"11".repeat(65)}`,
    })
    expect(result.ok).toBe(true)
    expect(result.walletMatch).toEqual({ ok: true })
    expect(world.calls[0]?.url).toContain("/v1/binding/verify")
    expect(world.calls[0]?.method).toBe("POST")
  })
})
