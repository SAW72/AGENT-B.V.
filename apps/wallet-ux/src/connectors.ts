export type ConnectChoice = {
  id: string
  name: string
  rdns?: string | readonly string[]
}

/**
 * Hide the generic injected fallback once an EIP-6963 wallet has announced itself,
 * and keep a single button when the same wallet is announced twice.
 */
export function visibleConnectors<T extends ConnectChoice>(connectors: readonly T[]): T[] {
  const discovered = connectors.filter((connector) => connector.id !== "injected")
  const pool = discovered.length > 0 ? discovered : [...connectors]
  const seen = new Set<string>()
  const unique: T[] = []
  for (const connector of pool) {
    const rdns = connector.rdns
    const key = (typeof rdns === "string" ? rdns : rdns?.[0]) ?? connector.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(connector)
  }
  return unique
}

function rdnsList(connector: ConnectChoice): string[] {
  const rdns = connector.rdns
  if (typeof rdns === "string") return [rdns.toLowerCase()]
  return (rdns ?? []).map((value) => value.toLowerCase())
}

export function isPhantomConnector(connector: ConnectChoice): boolean {
  if (rdnsList(connector).some((value) => value === "app.phantom" || value.startsWith("app.phantom."))) return true
  return /phantom/i.test(connector.name) || /phantom/i.test(connector.id)
}

/** MetaMask by its EIP-6963 rdns, or by name. A connector that also looks like Phantom never counts. */
export function isMetaMaskConnector(connector: ConnectChoice): boolean {
  if (isPhantomConnector(connector)) return false
  if (rdnsList(connector).some((value) => value === "io.metamask" || value.startsWith("io.metamask."))) return true
  return connector.name.trim().toLowerCase() === "metamask"
}

export type WalletChoices<T extends ConnectChoice> = {
  /** visibleConnectors, with MetaMask moved to the front. Other wallets keep their order. */
  choices: T[]
  /** MetaMask when it is present. Never Phantom, never the generic injected fallback. */
  preselected: T | null
}

export function walletChoices<T extends ConnectChoice>(connectors: readonly T[]): WalletChoices<T> {
  const shown = visibleConnectors(connectors)
  const metaMask = shown.filter((connector) => isMetaMaskConnector(connector))
  const rest = shown.filter((connector) => !isMetaMaskConnector(connector))
  return { choices: [...metaMask, ...rest], preselected: metaMask[0] ?? null }
}

/** Same label the identity card already used: the generic fallback reads "Connect wallet". */
export function connectLabel(connector: ConnectChoice, genericLabel: string): string {
  return connector.name === "Injected" ? genericLabel : `Connect ${connector.name}`
}
