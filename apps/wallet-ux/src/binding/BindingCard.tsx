import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { getAddress, type Hex } from "viem"
import { useAccount } from "wagmi"
import { ErrorNotice } from "../ErrorNotice"
import { resolveWalletChainId } from "../guard"
import { parsePayeeAddress } from "../payeeAddress"
import { relayerConfigFromEnv } from "../relayer"
import { useConnectorChainId } from "../useWalletChain"
import { lookupBindingAgents, parseAgentQuery, verifyBindingOnWorker, type BindingAgentRecord } from "./client"
import { BindingRequestError } from "./client"
import { LIVE_ESCROW_ADDRESS, LIVE_VAULT_ADDRESS, PHASE1_BINDING_CHAIN_ID_NUMBER, sameAddress } from "./constants"
import { isPhase1BindingError } from "./errors"
import { checkWalletMatchGate } from "./walletMatch"
import { bindingMessageWindow, requestBindingSignature, type Eip1193Provider } from "./signBinding"
import { verifyBindingSignature, type BindingMessage, type BindingTypedData } from "./typedData"

export const ADVANCED_VAULT_HASHES_LABEL = "Advanced: Vault hashes (bytes32)"
export const SIGN_BINDING_LABEL = "Sign the binding"
export const LOOKUP_HINT = "Enter a decimal agent id or an agent wallet. Version defaults to 1."
export const BINDING_WORKER_NOTE =
  "From and To agents are resolved through the binding worker. This card does not read the chain in the browser."

export type BindingCardState = {
  payer: BindingAgentRecord | null
  payee: BindingAgentRecord | null
  signature: Hex | null
  typed: BindingTypedData | null
  ready: boolean
}

export const EMPTY_BINDING_STATE: BindingCardState = {
  payer: null,
  payee: null,
  signature: null,
  typed: null,
  ready: false,
}

type Role = "payer" | "payee"

type Draft = {
  query: string
  version: string
  pending: boolean
  error: string | null
  record: BindingAgentRecord | null
}

const EMPTY_DRAFT: Draft = { query: "", version: "", pending: false, error: null, record: null }

function errorText(error: unknown): string {
  if (isPhase1BindingError(error) || error instanceof BindingRequestError || error instanceof Error) {
    return error.message
  }
  return "The binding request failed."
}

function parseVersion(raw: string): bigint | { error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return 1n
  if (!/^[0-9]+$/.test(trimmed)) return { error: "Version must be a whole number greater than or equal to 1." }
  try {
    const value = BigInt(trimmed)
    if (value < 1n) return { error: "Version must be a whole number greater than or equal to 1." }
    return value
  } catch {
    return { error: "Version must be a whole number greater than or equal to 1." }
  }
}

async function providerFromAccount(connector: { getProvider: () => Promise<unknown> } | undefined): Promise<Eip1193Provider> {
  if (connector) {
    const provider = await connector.getProvider()
    if (provider && typeof provider === "object" && "request" in provider && typeof provider.request === "function") {
      return provider as Eip1193Provider
    }
  }
  const injected = (window as Window & { ethereum?: Eip1193Provider }).ethereum
  if (injected && typeof injected.request === "function") return injected
  throw new Error("Connect a wallet on Base Sepolia before signing the binding.")
}

function gateFor(
  record: BindingAgentRecord | null,
  requiredWallet: string | null | undefined,
): { ok: true } | { ok: false; message: string } {
  if (!record) return { ok: false, message: "Look up this agent before continuing." }
  if (record.verifiedOnChain !== true) {
    return { ok: false, message: "The binding worker did not confirm this agent on chain." }
  }
  if (record.walletMatch.ok !== true) {
    return {
      ok: false,
      message: record.walletMatch.message || "The ERC-8004 agent wallet must match the Vault operator for this botId.",
    }
  }
  const result = checkWalletMatchGate({
    erc8004AgentWallet: record.agentWallet,
    vaultOperator: record.operator,
    connectedWallet: requiredWallet,
  })
  if (!result.ok) return { ok: false, message: result.message }
  return { ok: true }
}

function HashRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <div className="field">
      <span className="hint">{label}</span>
      <p className="mono" data-testid={testId}>
        {value}
      </p>
    </div>
  )
}

export function BindingCard({
  payeeWallet,
  relayerUrl,
  onChange,
}: {
  payeeWallet: string | null
  relayerUrl?: string | null
  onChange: (state: BindingCardState) => void
}) {
  const account = useAccount()
  const connectorChainId = useConnectorChainId(account.connector, account.isConnected)
  const walletChainId = account.isConnected ? resolveWalletChainId(account.chainId, connectorChainId) : null
  const configuredUrl =
    relayerUrl !== undefined
      ? relayerUrl
      : relayerConfigFromEnv({ VITE_CLAIM_RELAYER_URL: import.meta.env.VITE_CLAIM_RELAYER_URL }).url
  const [from, setFrom] = useState<Draft>(EMPTY_DRAFT)
  const [to, setTo] = useState<Draft>(EMPTY_DRAFT)
  const [signature, setSignature] = useState<Hex | null>(null)
  const [typed, setTyped] = useState<BindingTypedData | null>(null)
  const [signError, setSignError] = useState<string | null>(null)
  const [signing, setSigning] = useState(false)
  const signTicket = useRef(0)
  const connected = account.address ?? null

  const payerGate = gateFor(from.record, connected ?? "")
  const payeeGate = gateFor(to.record, parsePayeeAddress(payeeWallet ?? "") ?? (payeeWallet ?? "").trim())
  const chainOk = walletChainId === PHASE1_BINDING_CHAIN_ID_NUMBER
  const ready = Boolean(from.record && to.record && payerGate.ok && payeeGate.ok && signature && typed && chainOk)

  const published = useRef("")
  function publish(next: BindingCardState) {
    const key = `${next.payer?.botId ?? ""}|${next.payee?.botId ?? ""}|${next.signature ?? ""}|${next.ready ? "1" : "0"}`
    if (published.current === key) return
    published.current = key
    onChange(next)
  }
  useLayoutEffect(() => {
    publish({
      payer: from.record,
      payee: to.record,
      signature,
      typed,
      ready,
    })
  }, [from.record, to.record, signature, typed, ready, onChange])

  useEffect(() => {
    // A wallet or network change voids a signature in flight or already collected.
    signTicket.current += 1
    setSignature(null)
    setTyped(null)
    setSigning(false)
    setSignError(null)
  }, [connected, walletChainId])

  async function lookup(role: Role) {
    const draft = role === "payer" ? from : to
    const setDraft = role === "payer" ? setFrom : setTo
    setSignature(null)
    setTyped(null)
    setSignError(null)
    const parsed = parseAgentQuery(draft.query)
    if ("error" in parsed) {
      setDraft({ ...draft, error: parsed.error, record: null, pending: false })
      return
    }
    const version = parseVersion(draft.version)
    if (typeof version !== "bigint") {
      setDraft({ ...draft, error: version.error, record: null, pending: false })
      return
    }
    setDraft({ ...draft, pending: true, error: null, record: null })
    try {
      const result = await lookupBindingAgents({
        relayerUrl: configuredUrl,
        query: { ...parsed, version, chainId: PHASE1_BINDING_CHAIN_ID_NUMBER },
      })
      if (result.truncated || result.agents.length !== 1) {
        const message =
          result.agents.length === 0
            ? "No agent matched on Base Sepolia."
            : "That wallet matches more than one agent. Enter a single agent id."
        setDraft({ ...draft, pending: false, error: message, record: null })
        return
      }
      const record = result.agents[0]
      if (!record) {
        setDraft({ ...draft, pending: false, error: "No agent matched on Base Sepolia.", record: null })
        return
      }
      setDraft({ ...draft, pending: false, error: null, record })
    } catch (error) {
      setDraft({ ...draft, pending: false, error: errorText(error), record: null })
    }
  }

  async function signPayer() {
    if (!from.record || !payerGate.ok || !payeeGate.ok) return
    if (!account.address || !chainOk) {
      setSignError("Connect the From-agent wallet on Base Sepolia before signing.")
      return
    }
    const ticket = signTicket.current + 1
    signTicket.current = ticket
    setSigning(true)
    setSignError(null)
    try {
      const nowSeconds = Math.floor(Date.now() / 1000)
      const window = bindingMessageWindow(nowSeconds)
      const message: BindingMessage = {
        agentId: from.record.agentId,
        version: from.record.version,
        botId: from.record.botId,
        vault: LIVE_VAULT_ADDRESS,
        escrow: LIVE_ESCROW_ADDRESS,
        agentWallet: from.record.agentWallet,
        issuedAt: window.issuedAt,
        expiresAt: window.expiresAt,
      }
      const provider = await providerFromAccount(account.connector)
      const signed = await requestBindingSignature({
        provider,
        account: getAddress(account.address),
        message,
      })
      if (signTicket.current !== ticket) return
      const local = await verifyBindingSignature({
        message,
        signature: signed.signature,
        nowSeconds,
        chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
      })
      if (!local.ok) {
        setSignError(local.message)
        return
      }
      const verified = await verifyBindingOnWorker({
        relayerUrl: configuredUrl,
        message,
        signature: signed.signature,
        connectedWallet: account.address,
        chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
      })
      if (signTicket.current !== ticket) return
      if (verified.walletMatch.ok !== true) {
        setSignError("The binding worker rejected the wallet-match gate.")
        return
      }
      if (!sameAddress(verified.signer, from.record.agentWallet) || !sameAddress(verified.agentWallet, from.record.operator)) {
        setSignError("The binding worker did not confirm the From-agent wallet match.")
        return
      }
      setSignature(signed.signature)
      setTyped(signed.typed)
      publish({
        payer: from.record,
        payee: to.record,
        signature: signed.signature,
        typed: signed.typed,
        ready: true,
      })
    } catch (error) {
      if (signTicket.current !== ticket) return
      setSignError(errorText(error))
    } finally {
      if (signTicket.current === ticket) setSigning(false)
    }
  }

  function AgentFields({
    role,
    label,
    draft,
    setDraft,
    gate,
  }: {
    role: Role
    label: string
    draft: Draft
    setDraft: (next: Draft) => void
    gate: { ok: boolean; message?: string }
  }) {
    const prefix = role === "payer" ? "from" : "to"
    return (
      <div className="binding-agent" data-testid={`binding-${prefix}`}>
        <div className="field">
          <label htmlFor={`binding-${prefix}-agent`}>{label}</label>
          <input
            id={`binding-${prefix}-agent`}
            value={draft.query}
            spellCheck={false}
            autoComplete="off"
            data-testid={`binding-${prefix}-agent`}
            onChange={(event) => {
              setSignature(null)
              setTyped(null)
              setSignError(null)
              setDraft({ ...draft, query: event.target.value, record: null, error: null })
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`binding-${prefix}-version`}>{role === "payer" ? "From version" : "To version"}</label>
          <input
            id={`binding-${prefix}-version`}
            value={draft.version}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            placeholder="1"
            data-testid={`binding-${prefix}-version`}
            onChange={(event) => {
              setSignature(null)
              setTyped(null)
              setSignError(null)
              setDraft({ ...draft, version: event.target.value, record: null, error: null })
            }}
          />
        </div>
        <p className="hint">{LOOKUP_HINT}</p>
        <button
          type="button"
          className="secondary"
          data-testid={`binding-${prefix}-lookup`}
          disabled={draft.pending}
          onClick={() => void lookup(role)}
        >
          {draft.pending ? "Looking up…" : `Look up ${role === "payer" ? "From" : "To"} agent`}
        </button>
        {draft.error ? <ErrorNotice main={draft.error} /> : null}
        {draft.record && !gate.ok ? (
          <p className="pill bad" role="status" data-testid={`binding-${prefix}-gate`}>
            {gate.message}
          </p>
        ) : null}
        {draft.record && gate.ok ? (
          <p className="pill ok" data-testid={`binding-${prefix}-gate`}>
            {role === "payer" ? "From agent matches the connected wallet." : "To agent matches the payee wallet."}
          </p>
        ) : null}
      </div>
    )
  }

  return (
    <section className="binding-card" aria-label="From agent to To agent" data-testid="binding-card">
      <h3>From agent to To agent</h3>
      <p className="muted">{BINDING_WORKER_NOTE}</p>
      <AgentFields role="payer" label="From agent" draft={from} setDraft={setFrom} gate={payerGate} />
      <AgentFields role="payee" label="To agent" draft={to} setDraft={setTo} gate={payeeGate} />
      <details className="calldata-details" data-testid="binding-advanced">
        <summary>{ADVANCED_VAULT_HASHES_LABEL}</summary>
        <AgentHashes role="From" record={from.record} />
        <AgentHashes role="To" record={to.record} />
      </details>
      <div className="bar">
        <button
          type="button"
          data-testid="binding-sign"
          disabled={!from.record || !to.record || !payerGate.ok || !payeeGate.ok || !chainOk || signing || !account.address}
          onClick={() => void signPayer()}
        >
          {signing ? "Waiting for signature…" : SIGN_BINDING_LABEL}
        </button>
      </div>
      {!account.address && from.record ? (
        <p className="hint" data-testid="binding-connect-note">
          Connect the From-agent wallet on Base Sepolia before signing.
        </p>
      ) : null}
      {account.address && !chainOk ? (
        <p className="pill bad" data-testid="binding-wrong-chain">
          Switch to Base Sepolia before signing.
        </p>
      ) : null}
      {signError ? <ErrorNotice main="The binding was not signed." detail={signError} /> : null}
      {signature ? (
        <p className="pill ok" data-testid="binding-signed">
          The From-agent binding is signed.
        </p>
      ) : null}
    </section>
  )
}

function AgentHashes({ role, record }: { role: "From" | "To"; record: BindingAgentRecord | null }) {
  const prefix = role === "From" ? "from" : "to"
  if (!record) {
    return (
      <p className="muted" data-testid={`binding-${prefix}-hashes-empty`}>
        {role} vault hashes appear here after a successful lookup.
      </p>
    )
  }
  return (
    <div data-testid={`binding-${prefix}-hashes`}>
      <p>
        <strong>{role} agent {record.agentId.toString()}</strong>
        {record.bots.tierName ? ` · ${record.bots.tierName}` : null}
        {record.bots.active ? " · active" : " · inactive"}
      </p>
      <HashRow label="botId" value={record.botId} testId={`binding-${prefix}-botId`} />
      <HashRow label="weightHash" value={record.bots.weightHash} testId={`binding-${prefix}-weightHash`} />
      <HashRow label="behaviorSig" value={record.bots.behaviorSig} testId={`binding-${prefix}-behaviorSig`} />
      <HashRow label="promptHash" value={record.bots.promptHash} testId={`binding-${prefix}-promptHash`} />
    </div>
  )
}
