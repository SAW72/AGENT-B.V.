/**
 * Phase 1 binding worker client. Agent and Vault lookups go to
 * GET /v1/binding/lookup and POST /v1/binding/verify only.
 * This module does not create a public client or call eth_call.
 * Base Sepolia (84532) test-only.
 */

import { getAddress, isAddress, type Address, type Hex } from "viem"
import { deriveVersionedBotId } from "./botId"
import {
  LIVE_ESCROW_ADDRESS,
  LIVE_IDENTITY_REGISTRY,
  LIVE_VAULT_ADDRESS,
  PHASE1_BINDING_CHAIN_ID_NUMBER,
  assertBotId,
  parseChecksumAddress,
} from "./constants"
import { Phase1BindingError } from "./errors"
import { isRetiredEscrowAddress } from "./escrowAllowlist"
import type { BindingMessage } from "./typedData"

export const BINDING_LOOKUP_PATH = "/v1/binding/lookup"
export const BINDING_VERIFY_PATH = "/v1/binding/verify"
export const BINDING_FETCH_TIMEOUT_MS = 30_000

export class BindingRequestError extends Error {
  readonly status: number | null
  readonly code: string

  constructor(message: string, status: number | null, code: string) {
    super(message)
    this.name = "BindingRequestError"
    this.status = status
    this.code = code
  }
}

export type BindingVaultHashes = {
  weightHash: Hex
  behaviorSig: Hex
  promptHash: Hex
  tier: number
  tierName: string
  active: boolean
  registeredAt: string
}

export type BindingWalletMatch = { ok: true } | { ok: false; code?: string; message?: string }

export type BindingAgentRecord = {
  agentId: bigint
  version: bigint
  botId: Hex
  agentWallet: Address
  owner: Address
  operator: Address
  walletMatch: BindingWalletMatch
  verifiedOnChain: true
  bots: BindingVaultHashes
}

export type BindingLookupResult = {
  ok: true
  testOnly: true
  phase: 1
  chainId: typeof PHASE1_BINDING_CHAIN_ID_NUMBER
  version: bigint
  registry: Address
  vault: Address
  escrow: Address
  truncated: boolean
  agents: BindingAgentRecord[]
}

export type BindingVerifyResult = {
  ok: true
  testOnly: true
  phase: 1
  chainId: typeof PHASE1_BINDING_CHAIN_ID_NUMBER
  signer: Address
  agentId: bigint
  version: bigint
  botId: Hex
  agentWallet: Address
  operator: Address
  vault: Address
  escrow: Address
  issuedAt: bigint
  expiresAt: bigint
  walletMatch: { ok: true }
}

export type BindingLookupQuery = {
  agentId?: bigint | string
  agentWallet?: string
  version?: bigint | string
  chainId?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function bindingRoot(relayerUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(relayerUrl)
  } catch {
    throw new BindingRequestError("VITE_CLAIM_RELAYER_URL is not a valid URL.", null, "invalid_relayer_url")
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new BindingRequestError("VITE_CLAIM_RELAYER_URL must be http or https.", null, "invalid_relayer_url")
  }
  if (parsed.username || parsed.password) {
    throw new BindingRequestError("VITE_CLAIM_RELAYER_URL must not include credentials.", null, "invalid_relayer_url")
  }
  let path = parsed.pathname.replace(/\/$/, "")
  if (path.endsWith("/v1/claims")) path = path.slice(0, -"/v1/claims".length)
  return `${parsed.origin}${path}`
}

export function bindingLookupUrl(root: string, query: BindingLookupQuery): string {
  const url = new URL(`${root}${BINDING_LOOKUP_PATH}`)
  const chainId = query.chainId ?? PHASE1_BINDING_CHAIN_ID_NUMBER
  if (chainId !== PHASE1_BINDING_CHAIN_ID_NUMBER) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  url.searchParams.set("chainId", String(chainId))
  const version = query.version == null || query.version === "" ? "1" : String(query.version)
  url.searchParams.set("version", version)
  const wallet = query.agentWallet?.trim() ?? ""
  const agentId = query.agentId == null || query.agentId === "" ? "" : String(query.agentId)
  if (wallet && agentId) {
    throw new BindingRequestError("Enter an agent id or an agent wallet, not both.", null, "BAD_REQUEST")
  }
  if (wallet) url.searchParams.set("agentWallet", wallet)
  if (agentId) url.searchParams.set("agentId", agentId)
  if (!wallet && !agentId) {
    throw new BindingRequestError("agentWallet or agentId is required.", null, "INVALID_ADDRESS")
  }
  return url.toString()
}

export function bindingVerifyUrl(root: string): string {
  return `${root}${BINDING_VERIFY_PATH}`
}

function requireConfiguredUrl(relayerUrl: string | null | undefined): string {
  const trimmed = String(relayerUrl ?? "").trim()
  if (!trimmed) {
    throw new BindingRequestError(
      "The binding worker URL is not configured. Agent lookup cannot run in this browser.",
      null,
      "invalid_relayer_url",
    )
  }
  return bindingRoot(trimmed)
}

function asHexBytes32(value: unknown, label: string): Hex {
  if (typeof value !== "string") {
    throw new BindingRequestError(`Binding worker returned an invalid ${label}.`, null, "invalid_response")
  }
  return assertBotId(value)
}

function asAddressField(value: unknown, label: string): Address {
  if (typeof value !== "string") {
    throw new BindingRequestError(`Binding worker returned an invalid ${label}.`, null, "invalid_response")
  }
  const address = parseChecksumAddress(value)
  if (!address) {
    throw new BindingRequestError(`Binding worker returned an invalid ${label}.`, null, "invalid_response")
  }
  return address
}

function asUint(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return BigInt(value)
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value)
  throw new BindingRequestError(`Binding worker returned an invalid ${label}.`, null, "invalid_response")
}

function parseWalletMatch(value: unknown): BindingWalletMatch {
  if (!isRecord(value) || value.ok !== true && value.ok !== false) {
    throw new BindingRequestError("Binding worker returned an invalid walletMatch.", null, "invalid_response")
  }
  if (value.ok === true) return { ok: true }
  return {
    ok: false,
    code: typeof value.code === "string" ? value.code : undefined,
    message: typeof value.message === "string" ? value.message : undefined,
  }
}

function parseBots(value: unknown): BindingVaultHashes {
  if (!isRecord(value)) {
    throw new BindingRequestError("Binding worker returned invalid vault hashes.", null, "invalid_response")
  }
  const tier = typeof value.tier === "number" ? value.tier : Number(value.tier)
  if (!Number.isInteger(tier)) {
    throw new BindingRequestError("Binding worker returned an invalid vault tier.", null, "invalid_response")
  }
  if (typeof value.tierName !== "string" || typeof value.active !== "boolean") {
    throw new BindingRequestError("Binding worker returned invalid vault status.", null, "invalid_response")
  }
  if (typeof value.registeredAt !== "string" && typeof value.registeredAt !== "number") {
    throw new BindingRequestError("Binding worker returned an invalid registeredAt.", null, "invalid_response")
  }
  return {
    weightHash: asHexBytes32(value.weightHash, "weightHash"),
    behaviorSig: asHexBytes32(value.behaviorSig, "behaviorSig"),
    promptHash: asHexBytes32(value.promptHash, "promptHash"),
    tier,
    tierName: value.tierName,
    active: value.active,
    registeredAt: String(value.registeredAt),
  }
}

function assertPinnedContracts(input: Record<string, unknown>): void {
  if (Number(input.chainId) !== PHASE1_BINDING_CHAIN_ID_NUMBER) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  const escrow = asAddressField(input.escrow, "escrow")
  if (isRetiredEscrowAddress(escrow)) {
    throw new Phase1BindingError("RETIRED_ESCROW", `Escrow ${escrow} is retired and is excluded from Phase 1 binding.`)
  }
  if (escrow !== LIVE_ESCROW_ADDRESS) {
    throw new Phase1BindingError(
      "UNKNOWN_ESCROW",
      "Only the live Base Sepolia Escrow 0x3d660502D75f1e97b08c110255921b437A3C4C42 is allowed.",
    )
  }
  const vault = asAddressField(input.vault, "vault")
  if (vault !== LIVE_VAULT_ADDRESS) {
    throw new Phase1BindingError(
      "WRONG_VAULT",
      "Phase 1 binding must use the live Base Sepolia Vault 0x1463D664fA467FBCDA4B05443434494f05e565bc.",
    )
  }
  if (input.registry != null) {
    const registry = asAddressField(input.registry, "registry")
    if (registry !== LIVE_IDENTITY_REGISTRY) {
      throw new Phase1BindingError(
        "UNPINNED_REGISTRY",
        "Phase 1 botId derivation must use the pinned Base Sepolia ERC-8004 Identity Registry.",
      )
    }
  }
}

function parseAgent(value: unknown): BindingAgentRecord {
  if (!isRecord(value)) {
    throw new BindingRequestError("Binding worker returned an invalid agent record.", null, "invalid_response")
  }
  if (value.verifiedOnChain !== true) {
    throw new BindingRequestError("Binding worker did not confirm the agent on chain.", null, "invalid_response")
  }
  const agentId = asUint(value.agentId, "agentId")
  const version = asUint(value.version, "version")
  const botId = asHexBytes32(value.botId, "botId")
  const expected = deriveVersionedBotId(agentId, version)
  if (botId !== expected) {
    throw new Phase1BindingError(
      "BOT_ID_MISMATCH",
      "botId must equal deriveVersionedBotId(agentId, version) for the pinned Base Sepolia registry.",
    )
  }
  return {
    agentId,
    version,
    botId,
    agentWallet: asAddressField(value.agentWallet, "agentWallet"),
    owner: asAddressField(value.owner, "owner"),
    operator: asAddressField(value.operator, "operator"),
    walletMatch: parseWalletMatch(value.walletMatch),
    verifiedOnChain: true,
    bots: parseBots(value.bots),
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    throw new BindingRequestError("The binding worker returned a response that was not JSON.", response.status, "invalid_response")
  }
  if (!isRecord(parsed)) {
    throw new BindingRequestError("The binding worker returned a response that was not JSON.", response.status, "invalid_response")
  }
  return parsed
}

function failFromBody(body: Record<string, unknown>, status: number): never {
  const code = typeof body.code === "string" && body.code.length > 0 ? body.code : "UPSTREAM_UNAVAILABLE"
  const message =
    typeof body.message === "string" && body.message.length > 0
      ? body.message
      : "The binding worker could not complete this request."
  if (isRetiredEscrowAddress(message) || code === "RETIRED_ESCROW") {
    throw new Phase1BindingError("RETIRED_ESCROW", message)
  }
  throw new BindingRequestError(message, status, code)
}

async function workerFetch(url: string, init: RequestInit, timeoutMs = BINDING_FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (init.signal) {
    if (init.signal.aborted) controller.abort()
    else init.signal.addEventListener("abort", () => controller.abort(), { once: true })
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal, credentials: "omit" })
  } catch (error) {
    if (error instanceof BindingRequestError || error instanceof Phase1BindingError) throw error
    throw new BindingRequestError("The binding worker could not be reached.", null, "UPSTREAM_UNAVAILABLE")
  } finally {
    clearTimeout(timer)
  }
}

export function parseLookupResponse(body: unknown): BindingLookupResult {
  if (!isRecord(body)) {
    throw new BindingRequestError("The binding worker returned a response that was not JSON.", null, "invalid_response")
  }
  if (body.ok !== true) failFromBody(body, 400)
  if (body.testOnly !== true || body.phase !== 1) {
    throw new BindingRequestError("Binding worker did not confirm Phase 1 test-only mode.", null, "invalid_response")
  }
  assertPinnedContracts(body)
  if (typeof body.truncated !== "boolean" || !Array.isArray(body.agents)) {
    throw new BindingRequestError("Binding worker returned an invalid agent list.", null, "invalid_response")
  }
  return {
    ok: true,
    testOnly: true,
    phase: 1,
    chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
    version: asUint(body.version, "version"),
    registry: asAddressField(body.registry, "registry"),
    vault: asAddressField(body.vault, "vault"),
    escrow: asAddressField(body.escrow, "escrow"),
    truncated: body.truncated,
    agents: body.agents.map(parseAgent),
  }
}

export function parseVerifyResponse(body: unknown): BindingVerifyResult {
  if (!isRecord(body)) {
    throw new BindingRequestError("The binding worker returned a response that was not JSON.", null, "invalid_response")
  }
  if (body.ok !== true) failFromBody(body, 400)
  if (body.testOnly !== true || body.phase !== 1) {
    throw new BindingRequestError("Binding worker did not confirm Phase 1 test-only mode.", null, "invalid_response")
  }
  assertPinnedContracts(body)
  const walletMatch = parseWalletMatch(body.walletMatch)
  if (walletMatch.ok !== true) {
    throw new BindingRequestError(
      walletMatch.message || "The binding worker rejected the wallet-match gate.",
      400,
      walletMatch.code || "AGENT_VAULT_MISMATCH",
    )
  }
  const agentId = asUint(body.agentId, "agentId")
  const version = asUint(body.version, "version")
  const botId = asHexBytes32(body.botId, "botId")
  if (botId !== deriveVersionedBotId(agentId, version)) {
    throw new Phase1BindingError(
      "BOT_ID_MISMATCH",
      "botId must equal deriveVersionedBotId(agentId, version) for the pinned Base Sepolia registry.",
    )
  }
  return {
    ok: true,
    testOnly: true,
    phase: 1,
    chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
    signer: asAddressField(body.signer, "signer"),
    agentId,
    version,
    botId,
    agentWallet: asAddressField(body.agentWallet, "agentWallet"),
    operator: asAddressField(body.operator, "operator"),
    vault: asAddressField(body.vault, "vault"),
    escrow: asAddressField(body.escrow, "escrow"),
    issuedAt: asUint(body.issuedAt, "issuedAt"),
    expiresAt: asUint(body.expiresAt, "expiresAt"),
    walletMatch: { ok: true },
  }
}

export async function lookupBindingAgents(input: {
  relayerUrl: string | null | undefined
  query: BindingLookupQuery
  signal?: AbortSignal
}): Promise<BindingLookupResult> {
  const root = requireConfiguredUrl(input.relayerUrl)
  const url = bindingLookupUrl(root, input.query)
  const response = await workerFetch(url, { method: "GET", headers: { accept: "application/json" }, signal: input.signal })
  const body = await readJson(response)
  if (!response.ok || body.ok !== true) failFromBody(body, response.status)
  return parseLookupResponse(body)
}

export async function verifyBindingOnWorker(input: {
  relayerUrl: string | null | undefined
  message: BindingMessage
  signature: Hex
  connectedWallet?: string | null
  chainId?: number
  signal?: AbortSignal
}): Promise<BindingVerifyResult> {
  const root = requireConfiguredUrl(input.relayerUrl)
  if ((input.chainId ?? PHASE1_BINDING_CHAIN_ID_NUMBER) !== PHASE1_BINDING_CHAIN_ID_NUMBER) {
    throw new Phase1BindingError("WRONG_CHAIN", "Phase 1 binding is Base Sepolia (84532) only.")
  }
  const payload: Record<string, unknown> = {
    chainId: PHASE1_BINDING_CHAIN_ID_NUMBER,
    signature: input.signature,
    message: {
      agentId: input.message.agentId.toString(10),
      version: input.message.version.toString(10),
      botId: input.message.botId,
      vault: input.message.vault,
      escrow: input.message.escrow,
      agentWallet: input.message.agentWallet,
      issuedAt: input.message.issuedAt.toString(10),
      expiresAt: input.message.expiresAt.toString(10),
    },
  }
  if (input.connectedWallet !== undefined) payload.connectedWallet = input.connectedWallet
  const response = await workerFetch(bindingVerifyUrl(root), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: input.signal,
  })
  const body = await readJson(response)
  if (!response.ok || body.ok !== true) failFromBody(body, response.status)
  return parseVerifyResponse(body)
}

export function parseAgentQuery(raw: string): { agentId: string } | { agentWallet: Address } | { error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { error: "Enter a decimal agent id or an agent wallet address." }
  if (trimmed.startsWith("0x") || trimmed.startsWith("0X")) {
    if (!isAddress(trimmed)) return { error: "Enter a decimal agent id or an agent wallet address." }
    return { agentWallet: getAddress(trimmed) }
  }
  if (!/^[0-9]+$/.test(trimmed)) return { error: "Enter a decimal agent id or an agent wallet address." }
  try {
    const value = BigInt(trimmed)
    if (value < 0n || value > (1n << 256n) - 1n) return { error: "That agent id is outside the uint256 range." }
  } catch {
    return { error: "That agent id is outside the uint256 range." }
  }
  return { agentId: trimmed.replace(/^0+(?=\d)/, "") }
}
