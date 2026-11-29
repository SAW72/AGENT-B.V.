import { describe, expect, it } from "vitest"
import { connectLabel, isMetaMaskConnector, isPhantomConnector, visibleConnectors, walletChoices } from "./connectors"

describe("visibleConnectors", () => {
  it("drops the generic injected button when the same wallet is announced over EIP-6963", () => {
    const injected = { id: "injected", name: "Injected", uid: "fallback" }
    const metaMask = { id: "io.metamask", name: "MetaMask", rdns: "io.metamask", uid: "mm" }
    const shown = visibleConnectors([injected, metaMask, { ...metaMask, uid: "mm-again" }])
    expect(shown.map((connector) => connector.name)).toEqual(["MetaMask"])
    expect(shown).toHaveLength(1)
  })

  it("keeps Connect wallet when no named wallet has announced", () => {
    const injected = { id: "injected", name: "Injected" }
    expect(visibleConnectors([injected])).toEqual([injected])
  })

  it("keeps two different announced wallets", () => {
    const names = visibleConnectors([
      { id: "injected", name: "Injected" },
      { id: "io.metamask", name: "MetaMask", rdns: "io.metamask" },
      { id: "io.rabby", name: "Rabby", rdns: "io.rabby" },
    ]).map((connector) => connector.name)
    expect(names).toEqual(["MetaMask", "Rabby"])
  })
})

describe("walletChoices", () => {
  const phantom = { id: "app.phantom", name: "Phantom", rdns: "app.phantom" }
  const metaMask = { id: "io.metamask", name: "MetaMask", rdns: "io.metamask" }
  const rabby = { id: "io.rabby", name: "Rabby", rdns: "io.rabby" }
  const injected = { id: "injected", name: "Injected" }

  it("moves MetaMask to the front and preselects it, even when Phantom announced first", () => {
    const { choices, preselected } = walletChoices([injected, phantom, rabby, metaMask])
    expect(choices.map((connector) => connector.name)).toEqual(["MetaMask", "Phantom", "Rabby"])
    expect(preselected).toBe(metaMask)
  })

  it("has no default when MetaMask is missing and keeps the announced order", () => {
    const { choices, preselected } = walletChoices([phantom, rabby])
    expect(choices.map((connector) => connector.name)).toEqual(["Phantom", "Rabby"])
    expect(preselected).toBeNull()
  })

  it("never preselects Phantom, the generic injected fallback, or a Phantom posing as MetaMask", () => {
    expect(walletChoices([phantom]).preselected).toBeNull()
    expect(walletChoices([injected]).preselected).toBeNull()
    const posing = { id: "app.phantom", name: "MetaMask", rdns: "app.phantom" }
    expect(isPhantomConnector(posing)).toBe(true)
    expect(isMetaMaskConnector(posing)).toBe(false)
    expect(walletChoices([posing, rabby]).preselected).toBeNull()
  })

  it("matches MetaMask by rdns list or by name", () => {
    expect(isMetaMaskConnector({ id: "x", name: "Browser wallet", rdns: ["io.metamask.flask"] })).toBe(true)
    expect(isMetaMaskConnector({ id: "metaMask", name: "MetaMask" })).toBe(true)
    expect(isMetaMaskConnector(rabby)).toBe(false)
  })

  it("keeps the existing Connect labels", () => {
    expect(connectLabel(injected, "Connect wallet")).toBe("Connect wallet")
    expect(connectLabel(metaMask, "Connect wallet")).toBe("Connect MetaMask")
  })
})
