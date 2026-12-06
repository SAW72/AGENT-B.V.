import { register } from "node:module"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// Cutover: this pin, the wallet book, the relayer book, and the superseded entries
// for both retired escrows change together at the redeploy.
export const LIVE_ESCROW = "0x3d660502D75f1e97b08c110255921b437A3C4C42"
export const IDENTITY_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e"
// Retired addresses are loaded below from config/phase1-binding.base-sepolia.json
// after fail() is defined, so this file does not keep a second copy of that list.
export const PHRASES = [
  "Submitting the refund request",
  "Submit the refund request through the refund service, or send it from your wallet.",
]

const ADDRESS_RE = /0[xX][0-9a-fA-F]{40}(?![0-9a-fA-F])/g

export class GuardError extends Error {
  constructor(message) {
    super(message)
    this.name = "GuardError"
  }
}

function fail(message) {
  throw new GuardError(message)
}

function isDirectCli() {
  const entry = process.argv[1]
  return Boolean(entry && import.meta.url === pathToFileURL(entry).href)
}

const PHASE1_BINDING_URL = new URL("../../../config/phase1-binding.base-sepolia.json", import.meta.url)

export function normalizeAddress(address) {
  return `0x${address.slice(2).toLowerCase()}`
}

function extractAddresses(text) {
  return text.match(ADDRESS_RE) || []
}

export function assertPhase1Binding(book) {
  if (book.chainId !== 84532) fail("Phase 1 binding is Base Sepolia (84532) only.")
  if (book.testOnly !== true || book.mainnet !== false || book.phase !== 1) {
    fail("Phase 1 binding config must stay test-only Base Sepolia, phase 1, no mainnet.")
  }
  if (typeof book.liveEscrow !== "string" || book.liveEscrow.toLowerCase() !== LIVE_ESCROW.toLowerCase()) {
    fail(`phase1-binding liveEscrow must be the live escrow ${LIVE_ESCROW}.`)
  }
  const verifying = book.eip712?.verifyingContract
  if (typeof verifying !== "string" || verifying.toLowerCase() !== LIVE_ESCROW.toLowerCase()) {
    fail(`phase1-binding eip712.verifyingContract must be the live escrow ${LIVE_ESCROW}.`)
  }
  if (
    typeof book.identityRegistry !== "string" ||
    book.identityRegistry.toLowerCase() !== IDENTITY_REGISTRY.toLowerCase()
  ) {
    fail(`phase1-binding identityRegistry must be the Identity Registry ${IDENTITY_REGISTRY}.`)
  }
  const retired = book.retiredEscrows
  if (!Array.isArray(retired) || retired.length !== 2) {
    fail("phase1-binding retiredEscrows must list exactly the two retired escrows.")
  }
  const seen = new Set()
  for (const address of retired) {
    if (typeof address !== "string" || !/^0[xX][0-9a-fA-F]{40}$/.test(address)) {
      fail("phase1-binding retiredEscrows entries must be 20-byte hex addresses.")
    }
    const lower = normalizeAddress(address)
    if (lower === normalizeAddress(LIVE_ESCROW)) {
      fail("phase1-binding retiredEscrows must not include the live escrow.")
    }
    if (seen.has(lower)) fail("phase1-binding retiredEscrows must not contain duplicates.")
    seen.add(lower)
  }
  return book
}

export function loadPhase1Binding(url = PHASE1_BINDING_URL) {
  let book
  try {
    book = JSON.parse(readFileSync(url, "utf8"))
  } catch (error) {
    fail(`phase1-binding could not be read or parsed: ${error.message}`)
  }
  if (!book || typeof book !== "object") fail("phase1-binding could not be read or parsed: not an object.")
  return assertPhase1Binding(book)
}

function loadPhase1BindingOrExit() {
  try {
    return loadPhase1Binding()
  } catch (error) {
    if (error instanceof GuardError && isDirectCli()) {
      console.error(`Escrow address guard failed: ${error.message}`)
      process.exit(1)
    }
    throw error
  }
}

const PHASE1_BINDING = loadPhase1BindingOrExit()
export const RETIRED_ESCROWS = PHASE1_BINDING.retiredEscrows
export const RETIRED_ESCROW = RETIRED_ESCROWS[0]
export const RETIRED_ESCROW_ESC_M1 = RETIRED_ESCROWS[1]

function countAddress(text, address) {
  const matches = text.match(new RegExp(address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"))
  return matches ? matches.length : 0
}

function countRetired(text) {
  return countAddress(text, RETIRED_ESCROW)
}

function walkJson(node, path, hits, address) {
  if (typeof node === "string") {
    const found = countAddress(node, address)
    if (found > 0) hits.push({ path, count: found })
    return
  }
  if (Array.isArray(node)) {
    node.forEach((value, index) => walkJson(value, `${path}[${index}]`, hits, address))
    return
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) walkJson(value, `${path}.${key}`, hits, address)
  }
}

function bookOccurrences(address = RETIRED_ESCROW) {
  const retiredLower = address.toLowerCase()
  const text = readFileSync(new URL("../src/book.ts", import.meta.url), "utf8")
  const block = text.match(/export const SUPERSEDED = \{[\s\S]*?\} as const/)
  if (!block || block.index === undefined) fail("src/book.ts has no SUPERSEDED blocked-address list.")
  const start = block.index
  const end = start + block[0].length
  let from = 0
  let inside = 0
  while (from < text.length) {
    const index = text.toLowerCase().indexOf(retiredLower, from)
    if (index < 0) break
    if (index < start || index >= end) {
      fail(`src/book.ts contains retired escrow ${address} outside the SUPERSEDED blocked-address list.`)
    }
    inside += 1
    from = index + retiredLower.length
  }
  if (inside < 1) fail(`SUPERSEDED does not contain the retired escrow literal ${address}.`)
  return inside
}

function jsonOccurrences(address = RETIRED_ESCROW) {
  const retiredLower = address.toLowerCase()
  const book = JSON.parse(readFileSync(new URL("../src/base-sepolia.json", import.meta.url), "utf8"))
  const hits = []
  walkJson(book, "$", hits, address)
  let count = 0
  for (const hit of hits) {
    const allowed =
      hit.path === "$.notes" || hit.path.startsWith("$.retired.") || hit.path.startsWith("$.superseded.")
    if (!allowed) {
      fail(
        `retired escrow ${address} appears at ${hit.path}. Allowed client book paths are SUPERSEDED, retired.*, superseded.*, and the top-level notes sentence.`,
      )
    }
    count += hit.count
  }
  const liveSlot = book.BotAttestationEscrow?.address
  if (typeof liveSlot === "string" && liveSlot.toLowerCase() === retiredLower) {
    fail(`base-sepolia.json BotAttestationEscrow.address is the retired escrow ${address}.`)
  }
  return { count, paths: hits.map((hit) => `${hit.path} (${hit.count})`) }
}

export function phase1BindingOccurrences(address, book = PHASE1_BINDING) {
  const hits = []
  walkJson(book, "$", hits, address)
  let count = 0
  for (const hit of hits) {
    const allowed = hit.path === "$.retiredEscrows" || hit.path.startsWith("$.retiredEscrows[")
    if (!allowed) {
      fail(
        `retired escrow ${address} appears at ${hit.path} in phase1-binding. Allowed path is retiredEscrows.`,
      )
    }
    count += hit.count
  }
  if (count < 1) fail(`phase1-binding retiredEscrows does not contain ${address}.`)
  return { count, paths: hits.map((hit) => `${hit.path} (${hit.count})`) }
}

export function assertConstantsRetiredSource(text) {
  const block = text.match(/const PINNED_RETIRED_ESCROWS = \[[\s\S]*?\] as const/)
  if (!block || block.index === undefined) fail("src/binding/constants.ts has no PINNED_RETIRED_ESCROWS list.")
  const allowedRetired = new Set(RETIRED_ESCROWS.map((value) => normalizeAddress(value)))
  for (const found of extractAddresses(block[0])) {
    const lower = normalizeAddress(found)
    if (lower === normalizeAddress(LIVE_ESCROW)) {
      fail("src/binding/constants.ts lists the live escrow inside PINNED_RETIRED_ESCROWS.")
    }
    if (!allowedRetired.has(lower)) {
      fail(`src/binding/constants.ts PINNED_RETIRED_ESCROWS contains unknown escrow ${found}.`)
    }
  }
  return block
}

function constantsRetiredOccurrences(address) {
  const retiredLower = address.toLowerCase()
  const text = readFileSync(new URL("../src/binding/constants.ts", import.meta.url), "utf8")
  const block = assertConstantsRetiredSource(text)
  const start = block.index
  const end = start + block[0].length
  let from = 0
  let inside = 0
  while (from < text.length) {
    const index = text.toLowerCase().indexOf(retiredLower, from)
    if (index < 0) break
    if (index < start || index >= end) {
      fail(`src/binding/constants.ts contains retired escrow ${address} outside PINNED_RETIRED_ESCROWS.`)
    }
    inside += 1
    from = index + retiredLower.length
  }
  if (inside < 1) fail(`PINNED_RETIRED_ESCROWS does not contain the retired escrow literal ${address}.`)
  return inside
}

export function allowlistedRetiredCount(address = RETIRED_ESCROW) {
  return (
    bookOccurrences(address) +
    jsonOccurrences(address).count +
    phase1BindingOccurrences(address).count +
    constantsRetiredOccurrences(address)
  )
}

export function assertConfiguredEscrow(addresses, fallbackPin, superseded) {
  if (addresses.botAttestationEscrow !== LIVE_ESCROW) {
    fail(`ADDRESSES.botAttestationEscrow is not the live escrow ${LIVE_ESCROW}.`)
  }
  if (fallbackPin.botAttestationEscrow !== LIVE_ESCROW) {
    fail(`FALLBACK_PIN.botAttestationEscrow is not the live escrow ${LIVE_ESCROW}.`)
  }
  if (superseded.botAttestationEscrow !== RETIRED_ESCROW) {
    fail("SUPERSEDED.botAttestationEscrow is not the retired escrow.")
  }
  if (superseded.botAttestationEscrowEscM1 !== RETIRED_ESCROW_ESC_M1) {
    fail("SUPERSEDED.botAttestationEscrowEscM1 is not the retired ESC-M-1 escrow.")
  }
  for (const retired of RETIRED_ESCROWS) {
    const retiredLower = retired.toLowerCase()
    for (const [key, value] of Object.entries(addresses)) {
      if (typeof value === "string" && value.toLowerCase() === retiredLower) {
        fail(`ADDRESSES.${key} is the retired escrow ${retired}, which is blocked and is not a live slot.`)
      }
    }
  }
}

function javascriptFrom(target) {
  const info = statSync(target, { throwIfNoEntry: false })
  if (!info) fail(`bundle path ${target} does not exist.`)
  if (info.isFile()) return [readFileSync(target, "utf8")]
  const chunks = []
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const child = join(target, entry.name)
    if (entry.isDirectory()) chunks.push(...javascriptFrom(child))
    else if (entry.name.endsWith(".js")) chunks.push(readFileSync(child, "utf8"))
  }
  return chunks
}

function skipString(text, index) {
  const quote = text[index]
  let i = index + 1
  while (i < text.length) {
    const char = text[i]
    if (char === "\\") {
      i += 2
      continue
    }
    if (quote === "`" && char === "$" && text[i + 1] === "{") {
      i += 2
      let depth = 1
      while (i < text.length && depth > 0) {
        const inner = text[i]
        if (inner === "'" || inner === '"' || inner === "`") {
          i = skipString(text, i)
          continue
        }
        if (inner === "/" && shouldTreatAsRegex(text, i)) {
          i = skipRegex(text, i)
          continue
        }
        if (inner === "{") depth += 1
        else if (inner === "}") depth -= 1
        i += 1
      }
      continue
    }
    if (char === quote) return i + 1
    i += 1
  }
  return text.length
}

function extractBalancedArray(text, openIndex) {
  if (text[openIndex] !== "[") return null
  let i = openIndex
  let depth = 0
  while (i < text.length) {
    const char = text[i]
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    if (char === "/" && shouldTreatAsRegex(text, i)) {
      i = skipRegex(text, i)
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      i = skipString(text, i)
      continue
    }
    if (char === "[") {
      depth += 1
      i += 1
      continue
    }
    if (char === "]") {
      depth -= 1
      if (depth === 0) return text.slice(openIndex, i + 1)
      i += 1
      continue
    }
    i += 1
  }
  return null
}

function assertRetiredAddressList(snippet, label, allowedRetired) {
  for (const address of extractAddresses(snippet)) {
    const lower = normalizeAddress(address)
    if (lower === normalizeAddress(LIVE_ESCROW)) {
      fail(`${label} lists the live escrow ${LIVE_ESCROW} inside retiredEscrows.`)
    }
    if (!allowedRetired.has(lower)) {
      fail(`${label} contains unknown escrow ${address}.`)
    }
  }
}

function* keyAddressPairs(text, key) {
  const pattern = new RegExp(
    `(['"\`]?)${key}\\1\\s*:\\s*(?:(['"\`])(0[xX][0-9a-fA-F]{40})(?![0-9a-fA-F])\\2|(0[xX][0-9a-fA-F]{40})(?![0-9a-fA-F]))`,
    "g",
  )
  for (const match of text.matchAll(pattern)) {
    const address = match[3] || match[4]
    if (address) {
      yield { address, index: match.index, end: match.index + match[0].length }
    }
  }
}

function windowAround(text, start, end) {
  return text.slice(Math.max(0, start - 300), Math.min(text.length, end + 220))
}

function assertBundleLivePins(text, target) {
  let liveEscrowHits = 0
  for (const hit of keyAddressPairs(text, "liveEscrow")) {
    liveEscrowHits += 1
    if (normalizeAddress(hit.address) !== normalizeAddress(LIVE_ESCROW)) {
      fail(`${target} liveEscrow is ${hit.address}, not the live escrow ${LIVE_ESCROW}.`)
    }
  }
  if (liveEscrowHits === 0) {
    fail(`${target} has no liveEscrow address equal to the live pin ${LIVE_ESCROW}.`)
  }

  let bindingHits = 0
  for (const hit of keyAddressPairs(text, "verifyingContract")) {
    const context = windowAround(text, hit.index, hit.end)
    const isBinding = context.includes("AgentBVBinding")
    const isChallenge = context.includes("AgentBVChallenge")
    if (isBinding || (!isChallenge && /liveEscrow|retiredEscrows/.test(context))) {
      bindingHits += 1
      if (normalizeAddress(hit.address) !== normalizeAddress(LIVE_ESCROW)) {
        fail(`${target} AgentBVBinding verifyingContract is ${hit.address}, not the live escrow ${LIVE_ESCROW}.`)
      }
    } else if (isChallenge) {
      if (normalizeAddress(hit.address) !== normalizeAddress(IDENTITY_REGISTRY)) {
        fail(
          `${target} ERC-8004 challenge verifyingContract is ${hit.address}, not the Identity Registry.`,
        )
      }
    } else if (
      normalizeAddress(hit.address) !== normalizeAddress(LIVE_ESCROW) &&
      normalizeAddress(hit.address) !== normalizeAddress(IDENTITY_REGISTRY)
    ) {
      fail(
        `${target} verifyingContract is ${hit.address}, which is not the live escrow or the Identity Registry.`,
      )
    }
  }
  if (bindingHits === 0) {
    fail(`${target} has no AgentBVBinding verifyingContract equal to the live pin ${LIVE_ESCROW}.`)
  }

  for (const hit of keyAddressPairs(text, "escrow")) {
    if (normalizeAddress(hit.address) !== normalizeAddress(LIVE_ESCROW)) {
      fail(`${target} escrow call target is ${hit.address}, not the live escrow ${LIVE_ESCROW}.`)
    }
  }
}

function assertStrictQuotedAddressArray(body, label, allowedRetired) {
  if (typeof body !== "string" || body[0] !== "[" || body[body.length - 1] !== "]") {
    fail(`${label} is not a closed array.`)
  }
  const inner = body.slice(1, -1)
  const item = /(['"`])(0[xX][0-9a-fA-F]{40})(?![0-9a-fA-F])\1/y
  let pos = 0
  const skipWs = () => {
    while (pos < inner.length && /\s/.test(inner[pos])) pos += 1
  }
  skipWs()
  if (pos >= inner.length) {
    fail(`${label} must contain only quoted 0x-addresses, commas and whitespace.`)
  }
  while (pos < inner.length) {
    item.lastIndex = pos
    const matched = item.exec(inner)
    if (!matched || matched.index !== pos) {
      fail(`${label} must contain only quoted 0x-addresses, commas and whitespace.`)
    }
    pos = item.lastIndex
    skipWs()
    if (pos >= inner.length) break
    if (inner[pos] !== ",") {
      fail(`${label} must contain only quoted 0x-addresses, commas and whitespace.`)
    }
    pos += 1
    skipWs()
    if (pos >= inner.length) break
  }
  assertRetiredAddressList(body, label, allowedRetired)
}

function assertNoArrayTailExpression(text, end, label) {
  let i = end
  while (i < text.length && /\s/.test(text[i])) i += 1
  if (i < text.length && text[i] === ".") {
    fail(`${label} is followed by a method or property expression.`)
  }
}

function escapedIdentPattern(name) {
  return name
    .split("")
    .map((char) => {
      const hex4 = char.charCodeAt(0).toString(16).padStart(4, "0")
      const hex2 = char.charCodeAt(0).toString(16).padStart(2, "0")
      return `(?:${char}|\\\\u${hex4}|\\\\u\\{0*${hex4}\\}|\\\\x${hex2})`
    })
    .join("")
}

const RETIRED_ESCROWS_IDENT = escapedIdentPattern("retiredEscrows")

function decodeJsEscapes(text) {
  return text
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
}

function skipWsAndComments(text, index) {
  let i = index
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i += 1
      continue
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      i += 2
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    break
  }
  return i
}

function isRegexOpener(text, index) {
  if (text[index] !== "/") return false
  if (text[index + 1] === "/" || text[index + 1] === "*") return false
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  if (i < 0) return true
  const prev = text[i]
  if ("=([,?:;{!~&|+*^%<>,".includes(prev)) return true
  if (prev === ")" || prev === "]" || prev === "}") return false
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = i
    while (start >= 0 && /[A-Za-z0-9_$]/.test(text[start])) start -= 1
    const word = text.slice(start + 1, i + 1)
    return /^(?:return|case|throw|new|void|typeof|delete|in|of|else|await|yield)$/.test(word)
  }
  return false
}

function skipRegex(text, index) {
  let i = index + 1
  let inClass = false
  while (i < text.length) {
    const char = text[i]
    if (char === "\\") {
      i += 2
      continue
    }
    if (char === "[" && !inClass) {
      inClass = true
      i += 1
      continue
    }
    if (char === "]" && inClass) {
      inClass = false
      i += 1
      continue
    }
    if (char === "/" && !inClass) {
      i += 1
      while (i < text.length && /[a-zA-Z]/.test(text[i])) i += 1
      return i
    }
    if (char === "\n") return i
    i += 1
  }
  return text.length
}

function findInterpolationEnd(text, bodyStart) {
  let depth = 1
  let i = bodyStart
  while (i < text.length && depth > 0) {
    if (text[i] === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    if (text[i] === "/" && shouldTreatAsRegex(text, i)) {
      i = skipRegex(text, i)
      continue
    }
    if ((text[i] === "'" || text[i] === '"' || text[i] === "`") && isStringOpener(text, i)) {
      i = skipString(text, i)
      continue
    }
    if (text[i] === "{") depth += 1
    else if (text[i] === "}") {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return -1
}

function isIdentifierTerminatedSlash(text, index) {
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  if (i < 0) return false
  if (!/[A-Za-z0-9_$]/.test(text[i])) return false
  let start = i
  while (start >= 0 && /[A-Za-z0-9_$]/.test(text[start])) start -= 1
  const word = text.slice(start + 1, i + 1)
  return !/^(?:return|case|throw|new|void|typeof|delete|in|of|else|await|yield|do)$/.test(word)
}

function quoteAfterRegexPunctuationPrefix(text, slash, end) {
  let i = slash + 1
  while (i < end) {
    const char = text[i]
    if (char === "\\") {
      i += 1
      if (i < end && (text[i] === "'" || text[i] === '"' || text[i] === "`")) return true
      i += 1
      continue
    }
    if (char === "'" || char === '"' || char === "`") return true
    if (/[A-Za-z0-9_$]/.test(char)) return false
    i += 1
  }
  return false
}

function shouldTreatAsRegex(text, index) {
  if (isRegexOpener(text, index)) return true
  if (text[index] !== "/") return false
  if (text[index + 1] === "/" || text[index + 1] === "*") return false
  if (isIdentifierTerminatedSlash(text, index)) return false
  let i = index + 1
  while (i < text.length && /\s/.test(text[i])) i += 1
  const next = text[i]
  if (next === "'" || next === '"' || next === "`" || next === "[") return true
  return quoteAfterRegexPunctuationPrefix(text, index, skipRegex(text, index))
}

function isStringOpener(text, index) {
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  if (i < 0) return true
  const prev = text[i]
  if (prev === "/") return false
  if ("=([,?:;{!~&|+*^%<>,".includes(prev)) return true
  if (prev === ")" || prev === "]" || prev === "}") return false
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = i
    while (start >= 0 && /[A-Za-z0-9_$]/.test(text[start])) start -= 1
    const word = text.slice(start + 1, i + 1)
    return /^(?:return|case|throw|new|void|typeof|delete|in|of|else|await|yield)$/.test(word)
  }
  return true
}

function buildCodeMask(text, mask = null, from = 0, to = null, opens = null) {
  if (!mask) {
    mask = new Uint8Array(text.length)
    mask.fill(1)
  }
  const end = to == null ? text.length : to
  let i = from
  while (i < end) {
    if (text[i] === "/" && text[i + 1] === "/") {
      const start = i
      i += 2
      while (i < end && text[i] !== "\n") i += 1
      mask.fill(0, start, i)
      continue
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const start = i
      const endComment = text.indexOf("*/", i + 2)
      i = endComment < 0 || endComment >= end ? end : endComment + 2
      mask.fill(0, start, i)
      continue
    }
    if (text[i] === "/" && shouldTreatAsRegex(text, i)) {
      i = Math.min(skipRegex(text, i), end)
      continue
    }
    if ((text[i] === "'" || text[i] === '"' || text[i] === "`") && isStringOpener(text, i)) {
      const start = i
      if (opens) opens.push(start)
      const closed = Math.min(skipString(text, i), end)
      mask.fill(0, start, closed)
      if (text[start] === "`") {
        let j = start + 1
        while (j < closed) {
          if (text[j] === "\\") {
            j += 2
            continue
          }
          if (text[j] === "$" && text[j + 1] === "{") {
            const bodyStart = j + 2
            const bodyEnd = findInterpolationEnd(text, bodyStart)
            if (bodyEnd < 0 || bodyEnd > closed) break
            mask.fill(1, bodyStart, bodyEnd)
            buildCodeMask(text, mask, bodyStart, bodyEnd, opens)
            j = bodyEnd + 1
            continue
          }
          j += 1
        }
      }
      i = closed
      continue
    }
    i += 1
  }
  return mask
}

const IDENT_CHAR = /[A-Za-z0-9_$]/
// Reserved words after which a slash starts a regex (unless read as a
// property after a dot). Division never follows these.
const REGEX_KEYWORDS = /^(?:return|case|throw|new|void|typeof|delete|in|else|do|instanceof|extends|default|break|continue|debugger)$/
// Contextual words that are a keyword in one place and a plain identifier
// in another (await and yield outside async or generator code, of as a
// variable name), so a slash after them is read both ways.
const EITHER_KEYWORDS = /^(?:of|await|yield)$/
// Words that may follow a string, template or regex on the same line:
// operators, and import attributes after a module specifier.
const AFTER_TOKEN_OK = /^(?:in|instanceof|of|with|assert)$/

function prevSignificant(text, index) {
  let j = index - 1
  let newline = false
  while (j >= 0 && /\s/.test(text[j])) {
    if (text[j] === "\n" || text[j] === "\r") newline = true
    j -= 1
  }
  return { j, newline }
}

function wordEndingAt(text, j) {
  let s = j
  while (s >= 0 && IDENT_CHAR.test(text[s])) s -= 1
  return { word: text.slice(s + 1, j + 1), before: s }
}

function slashReadings(text, index) {
  const { j, newline } = prevSignificant(text, index)
  if (j < 0) return { regex: true, division: false }
  const c = text[j]
  if (c === ")" || c === "}") return { regex: true, division: true }
  if (c === "]" || c === "'" || c === '"' || c === "`" || c === ".") return { regex: false, division: true }
  if (IDENT_CHAR.test(c)) {
    const { word, before } = wordEndingAt(text, j)
    if (/^[0-9]/.test(word)) return { regex: false, division: true }
    if (EITHER_KEYWORDS.test(word)) return { regex: true, division: true }
    if (REGEX_KEYWORDS.test(word)) {
      if (before >= 0 && text[before] === ".") return { regex: true, division: true }
      return { regex: true, division: false }
    }
    // A slash on a new line after a word can start a regex after automatic
    // semicolon insertion (a break or continue label), so read it both ways.
    if (newline) return { regex: true, division: true }
    return { regex: false, division: true }
  }
  if (c === "+" || c === "-") {
    if (text[j - 1] === c) return { regex: true, division: true }
    return { regex: true, division: false }
  }
  if (c === "/") return { regex: true, division: true }
  if ("=([,?:;{!~&|^%<>*".includes(c)) return { regex: true, division: false }
  return { regex: true, division: true }
}

function regexEnd(text, index) {
  let i = index + 1
  let inClass = false
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\n" || ch === "\r") return -1
    if (ch === "\\") { i += 2; continue }
    if (ch === "[" && !inClass) inClass = true
    else if (ch === "]" && inClass) inClass = false
    else if (ch === "/" && !inClass) {
      i += 1
      while (i < text.length && /[a-zA-Z]/.test(text[i])) i += 1
      return i
    }
    i += 1
  }
  return -1
}

function plainStringEnd(text, index) {
  const q = text[index]
  let i = index + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\") {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2
      continue
    }
    if (ch === "\n" || ch === "\r") return -1
    if (ch === q) return i + 1
    i += 1
  }
  return -1
}

function validAfterToken(text, end) {
  let k = end
  while (k < text.length && (text[k] === " " || text[k] === "\t")) k += 1
  if (k >= text.length) return true
  const c = text[k]
  if (c === "\n" || c === "\r") return true
  // A template right after a token is a tagged template, which parses.
  if (c === "'" || c === '"') return false
  if (IDENT_CHAR.test(c)) {
    let e = k
    while (e < text.length && IDENT_CHAR.test(text[e])) e += 1
    return AFTER_TOKEN_OK.test(text.slice(k, e))
  }
  return true
}

// Scans template text from index (just after a backtick or after the }
// that closes an interpolation). Returns the index after the closing
// backtick, the start of the next ${ body, or EOF.
function templateTextEnd(text, index) {
  let i = index
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\") { i += 2; continue }
    if (ch === "`") return { kind: "close", at: i + 1 }
    if (ch === "$" && text[i + 1] === "{") return { kind: "interp", at: i + 2 }
    i += 1
  }
  return { kind: "eof", at: text.length }
}

// Fail-closed reading of every ambiguous slash. A worklist explores each
// lexing: a slash after ) or } (or ++, --, a property named like a
// keyword, of, await, yield, or a comment close) is read both as a regex
// and as division, and every later slash in each reading is read both
// ways again. A quote in code always opens a string in every reading (in
// JavaScript only a slash is ambiguous), so a quote after ), ], get, set,
// async, static, as or any other word is never a reason to stop.
// Template ${} bodies are walked by the same worklist, nested templates
// included, with the brace depth of each open body carried in the state.
// The worklist is deduplicated by state (position plus open template
// bodies), so the cost is bounded by the file length, not 2^n.
// A reading is dropped only when it cannot be JavaScript: a regex or
// quoted string with no close on its line, a regex, string or template
// followed on the same line by an identifier (other than in, instanceof,
// of, with, assert) or a quote, an unclosed block comment, template or
// ${} body. These are the only drops, so a reading that is valid
// JavaScript is never dropped. If every reading is dropped before any
// reaches the end of the file, the walker fails closed: the returned mask
// is 1 from the first drop to the end, so every check reads all of that
// text as code. The returned mask is 1 at every position that is code in
// at least one reading. If the work cap is hit the caller fails closed.
function buildReachableCodeMask(text, cap) {
  const n = text.length
  const visited = new Uint8Array(n)
  const mask = new Uint8Array(n)
  const seenNested = new Set()
  const stringOpens = []
  const top = { depths: [], key: "" }
  const stack = [{ p: 0, ctx: top }]
  let work = 0
  let forks = 0
  let drops = 0
  let reachedEnd = false
  let exposedFrom = -1
  let firstDrop = -1
  let lastDrop = -1
  let restarts = 0
  const dropReasons = {}
  const drop = (at, reason) => {
    drops += 1
    if (firstDrop < 0 || at < firstDrop) firstDrop = at
    if (at > lastDrop) lastDrop = at
    dropReasons[reason] = (dropReasons[reason] || 0) + 1
  }
  const withDepths = (depths) => ({ depths, key: depths.join(",") })
  for (;;) {
    if (stack.length === 0) {
      // Every reading so far was dropped or merged into a dropped one, and
      // none lexed through the end of the file. Fail closed: every byte
      // from the first drop to the end is code for every check. Then start
      // a fresh reading at the next line (a page whose HTML or CSS is
      // concatenated ahead of its JavaScript, as verify-served-bundle
      // does) so string opens past the drop are still collected.
      if (reachedEnd || lastDrop < 0) break
      if (exposedFrom < 0) exposedFrom = firstDrop
      const nl = text.indexOf("\n", lastDrop)
      if (nl < 0 || nl + 1 >= n) break
      restarts += 1
      lastDrop = nl + 1
      stack.push({ p: nl + 1, ctx: top })
    }
    let { p, ctx } = stack.pop()
    for (;;) {
      if (p >= n) {
        if (ctx.depths.length === 0) reachedEnd = true
        else drop(p, "unclosed ${} body")
        break
      }
      if (ctx.depths.length === 0) {
        if (visited[p]) break
        visited[p] = 1
      } else {
        const key = `${p}|${ctx.key}`
        if (seenNested.has(key)) break
        seenNested.add(key)
      }
      mask[p] = 1
      work += 1
      if (work > cap) return { capped: true, work, forks, drops, restarts, reachedEnd, exposedFrom, dropReasons }
      const ch = text[p]
      if (ch === "/") {
        if (text[p + 1] === "/") {
          let e = p + 2
          while (e < n && text[e] !== "\n") e += 1
          work += e - p
          p = e
          continue
        }
        if (text[p + 1] === "*") {
          const e = text.indexOf("*/", p + 2)
          if (e < 0) { drop(p, "unclosed block comment"); break }
          work += e - p
          p = e + 2
          continue
        }
        const r = slashReadings(text, p)
        let regexAt = -1
        if (r.regex) {
          const e = regexEnd(text, p)
          if (e >= 0) work += e - p
          if (e >= 0 && validAfterToken(text, e)) regexAt = e
        }
        if (regexAt >= 0 && r.division) {
          stack.push({ p: regexAt, ctx })
          forks += 1
          p += 1
          continue
        }
        if (regexAt >= 0) { p = regexAt; continue }
        if (r.division) { p += 1; continue }
        drop(p, "regex with no valid close")
        break
      }
      let template = null
      if (ch === "'" || ch === '"') {
        const e = plainStringEnd(text, p)
        if (e < 0) { drop(p, "unclosed string"); break }
        work += e - p
        if (!validAfterToken(text, e)) { drop(p, "string followed by a word or quote"); break }
        stringOpens.push(p)
        p = e
        continue
      }
      if (ch === "`") {
        stringOpens.push(p)
        template = templateTextEnd(text, p + 1)
      } else if (ctx.depths.length && (ch === "{" || ch === "}")) {
        const d = ctx.depths
        const last = d[d.length - 1]
        if (ch === "{") {
          ctx = withDepths([...d.slice(0, -1), last + 1])
        } else if (last > 0) {
          ctx = withDepths([...d.slice(0, -1), last - 1])
        } else {
          ctx = withDepths(d.slice(0, -1))
          template = templateTextEnd(text, p + 1)
        }
      }
      if (template) {
        work += template.at - p
        if (template.kind === "eof") { drop(p, "unclosed template"); break }
        if (template.kind === "interp") {
          ctx = withDepths([...ctx.depths, 0])
          p = template.at
          continue
        }
        if (!validAfterToken(text, template.at)) { drop(p, "template followed by a word or quote"); break }
        p = template.at
        continue
      }
      p += 1
    }
  }
  if (!reachedEnd && exposedFrom < 0) exposedFrom = firstDrop < 0 ? 0 : firstDrop
  if (exposedFrom >= 0) mask.fill(1, exposedFrom)
  return { capped: false, mask, stringOpens, work, forks, drops, restarts, reachedEnd, exposedFrom, dropReasons }
}

export function countUnmaskedInterpolations(text) {
  const mask = buildCodeMask(text)
  let total = 0
  let unmasked = 0
  let i = 0
  while (i < text.length) {
    if (text[i] === "$" && text[i + 1] === "{") {
      total += 1
      const bodyStart = i + 2
      const bodyEnd = findInterpolationEnd(text, bodyStart)
      if (bodyEnd >= bodyStart) {
        for (let j = bodyStart; j < bodyEnd; j += 1) {
          if (mask[j] === 1) {
            unmasked += 1
            break
          }
        }
        i = bodyEnd + 1
        continue
      }
    }
    i += 1
  }
  return { total, unmasked }
}

function nearestMinifiedHexPin(prefix) {
  if (!/[A-Za-z_$][\w$]*\s*=\s*$/.test(prefix)) return null
  const pins = [
    ...prefix.matchAll(/=\s*(['"\`])(0[xX][0-9a-fA-F]{40})(?![0-9a-fA-F])\1/g),
  ]
  if (pins.length === 0) return null
  const last = pins[pins.length - 1]
  const after = prefix.slice(last.index + last[0].length)
  if (!/^(?:\s*,\s*[A-Za-z_$][\w$]*\s*=\s*(?!(['"\`])0[xX][0-9a-fA-F]{40})[^,]*)*\s*,\s*[A-Za-z_$][\w$]*\s*=\s*$/.test(after)) {
    return null
  }
  return last[2]
}

function requireLiteralAddressArray(text, afterKey, label, allowedRetired) {
  let i = afterKey
  while (i < text.length && /\s/.test(text[i])) i += 1
  if (text[i] !== "[") {
    fail(`${label} is not a literal array.`)
  }
  const body = extractBalancedArray(text, i)
  if (!body) fail(`${label} is unclosed or unparseable.`)
  assertStrictQuotedAddressArray(body, label, allowedRetired)
  assertNoArrayTailExpression(text, i + body.length, label)
}


function scanRetiredEscrowsKeys(source, label, allowedRetired, codeMask = null) {
  const key = new RegExp(
    `(['"\`]?)${RETIRED_ESCROWS_IDENT}\\1(?:\\s|/\\*[\\s\\S]*?\\*/)*:`,
    "g",
  )
  for (const match of source.matchAll(key)) {
    const tightQuotedKey = Boolean(match[1])
    if (codeMask && !codeMask[match.index] && !tightQuotedKey) continue
    requireLiteralAddressArray(source, match.index + match[0].length, label, allowedRetired)
  }
  const computed = new RegExp(`\\[\\s*(['"\`])${RETIRED_ESCROWS_IDENT}\\1\\s*\\]\\s*:`, "g")
  for (const match of source.matchAll(computed)) {
    requireLiteralAddressArray(source, match.index + match[0].length, `${label} computed key`, allowedRetired)
  }
}

function assertNonLiteralRetiredEscrows(text, target, codeMask) {
  const name = new RegExp(RETIRED_ESCROWS_IDENT, "g")
  for (const match of text.matchAll(name)) {
    if (codeMask && !codeMask[match.index]) continue
    const start = match.index
    const end = start + match[0].length
    let pre = start - 1
    while (pre >= 0 && /\s/.test(text[pre])) pre -= 1
    const after = skipWsAndComments(text, end)
    const dotted = pre >= 0 && text[pre] === "."
    if (dotted) {
      if (text[after] === "." || text[after] === "=") {
        fail(
          `${target} mutates retiredEscrows by assignment or method call; only a literal retiredEscrows:[ array or a property read is allowed.`,
        )
      }
      continue
    }
    if (text[after] === ":") continue
    fail(
      `${target} names retiredEscrows in a non-literal form; only a literal retiredEscrows:[ array or a property read is allowed.`,
    )
  }
}

function scanJsonLikeStrings(text, target, allowedRetired) {
  let i = 0
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    if ((text[i] === "'" || text[i] === '"' || text[i] === "`") && isStringOpener(text, i)) {
      i = checkJsonLikeStringAt(text, i, target, allowedRetired)
      continue
    }
    i += 1
  }
}

function checkJsonLikeStringAt(text, i, target, allowedRetired) {
  const end = skipString(text, i)
  const inner = text.slice(i + 1, end > i + 1 ? end - 1 : end)
  const unescaped = decodeJsEscapes(inner.replace(/\\(['"\`\\])/g, "$1"))
  if (new RegExp(`(['"\`])${RETIRED_ESCROWS_IDENT}\\1\\s*:`).test(unescaped)) {
    scanRetiredEscrowsKeys(unescaped, `${target} escaped retiredEscrows`, allowedRetired)
  }
  return end
}

function* eachCodeArrayOpen(text, from = 0, to = null) {
  const end = to == null ? text.length : to
  let i = from
  while (i < end) {
    if (text[i] === "/" && text[i + 1] === "/") {
      while (i < end && text[i] !== "\n") i += 1
      continue
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2)
      i = close < 0 || close >= end ? end : close + 2
      continue
    }
    if (text[i] === "/" && shouldTreatAsRegex(text, i)) {
      i = Math.min(skipRegex(text, i), end)
      continue
    }
    if ((text[i] === "'" || text[i] === '"' || text[i] === "`") && isStringOpener(text, i)) {
      if (text[i] === "`") {
        const closed = Math.min(skipString(text, i), end)
        let j = i + 1
        while (j < closed) {
          if (text[j] === "\\") {
            j += 2
            continue
          }
          if (text[j] === "$" && text[j + 1] === "{") {
            const bodyStart = j + 2
            const bodyEnd = findInterpolationEnd(text, bodyStart)
            if (bodyEnd < 0 || bodyEnd > closed) break
            yield* eachCodeArrayOpen(text, bodyStart, bodyEnd)
            j = bodyEnd + 1
            continue
          }
          j += 1
        }
        i = closed
        continue
      }
      i = Math.min(skipString(text, i), end)
      continue
    }
    if (text[i] === "[") {
      yield i
      i += 1
      continue
    }
    i += 1
  }
}


function collectUntreatedCodeSlashes(text, codeMask) {
  const slashes = []
  for (let i = 0; i < text.length; i += 1) {
    if (!codeMask[i]) continue
    if (text[i] !== "/") continue
    if (text[i + 1] === "/" || text[i + 1] === "*") continue
    if (shouldTreatAsRegex(text, i)) continue
    slashes.push(i)
  }
  return slashes
}

function buildAltCodeMask(text, slash, defaultMask, opens = null) {
  const mask = new Uint8Array(defaultMask)
  const end = skipRegex(text, slash)
  mask.fill(0, slash, end)
  mask.fill(1, end)
  buildCodeMask(text, mask, end, null, opens)
  return mask
}

const REACH_WORK_CAP_PER_CHAR = 32

function orMaskInto(target, source) {
  for (let i = 0; i < target.length; i += 1) if (source[i]) target[i] = 1
}

function assertBackstopArray(text, open, target, allowedRetired) {
  const body = extractBalancedArray(text, open)
  if (!body) return
  const found = extractAddresses(body)
  const liveLower = normalizeAddress(LIVE_ESCROW)
  const hasRetiredOrLive = found.some(
    (address) => allowedRetired.has(normalizeAddress(address)) || normalizeAddress(address) === liveLower,
  )
  if (!hasRetiredOrLive) return
  assertStrictQuotedAddressArray(body, `${target} retired-address array`, allowedRetired)
  assertNoArrayTailExpression(text, open + body.length, `${target} retired-address array`)
  const prefix = text.slice(Math.max(0, open - 180), open)
  const pinned = nearestMinifiedHexPin(prefix)
  if (pinned && normalizeAddress(pinned) !== normalizeAddress(LIVE_ESCROW)) {
    fail(`${target} minified PINNED_ESCROW is ${pinned}, not the live escrow ${LIVE_ESCROW}.`)
  }
}

function assertRetiredEscrowsOnMask(text, target, allowedRetired, codeMask) {
  scanRetiredEscrowsKeys(text, `${target} retiredEscrows`, allowedRetired, codeMask)
  assertNonLiteralRetiredEscrows(text, target, codeMask)
}

function assertBundleRetiredShapes(text, target, allowedRetired) {
  if (!/retiredEscrows\s*:\s*\[/.test(text)) {
    fail(`${target} has no plain retiredEscrows:[ array.`)
  }

  const codeMask = buildCodeMask(text)
  assertRetiredEscrowsOnMask(text, target, allowedRetired, codeMask)
  // anyCode is 1 wherever some reading of the ambiguous slashes leaves code:
  // the default mask, the per-slash alt masks (each untreated in-code slash
  // forced to a regex, then the default walk resumed), and the reachable
  // mask from buildReachableCodeMask (every ambiguous slash read both ways,
  // chained, treated slashes included). The retiredEscrows scanners, the
  // array backstop and the JSON-like string scan all run on anyCode, so a
  // problem exposed by any one reading refuses. shouldTreatAsRegex is
  // unchanged. The retired-count check stays on the whole text.
  const anyCode = new Uint8Array(codeMask)
  const altStringOpens = []
  for (const slash of collectUntreatedCodeSlashes(text, codeMask)) {
    orMaskInto(anyCode, buildAltCodeMask(text, slash, codeMask, altStringOpens))
  }
  const reach = buildReachableCodeMask(text, REACH_WORK_CAP_PER_CHAR * Math.max(1, text.length))
  if (reach.capped) {
    fail(`${target} has too many ambiguous slashes to check every reading; refusing.`)
  }
  orMaskInto(anyCode, reach.mask)
  assertRetiredEscrowsOnMask(text, target, allowedRetired, anyCode)
  scanJsonLikeStrings(text, target, allowedRetired)
  for (const open of new Set([...altStringOpens, ...reach.stringOpens])) {
    checkJsonLikeStringAt(text, open, target, allowedRetired)
  }

  for (const match of text.matchAll(/PINNED_RETIRED_ESCROWS\s*=\s*\[/g)) {
    const open = match.index + match[0].length - 1
    const body = extractBalancedArray(text, open)
    if (!body) fail(`${target} PINNED_RETIRED_ESCROWS is unclosed or unparseable.`)
    assertStrictQuotedAddressArray(body, `${target} PINNED_RETIRED_ESCROWS`, allowedRetired)
    assertNoArrayTailExpression(text, open + body.length, `${target} PINNED_RETIRED_ESCROWS`)
  }

  const quotedStart = /\[(\s*)(['"`])0[xX][0-9a-fA-F]{40}(?![0-9a-fA-F])\2/g
  for (const match of text.matchAll(quotedStart)) {
    const open = match.index
    const body = extractBalancedArray(text, open)
    if (!body) fail(`${target} has an unclosed address array.`)
    const found = extractAddresses(body)
    if (
      !found.some(
        (address) =>
          allowedRetired.has(normalizeAddress(address)) || normalizeAddress(address) === normalizeAddress(LIVE_ESCROW),
      )
    ) {
      continue
    }
    assertStrictQuotedAddressArray(body, `${target} retired-address array`, allowedRetired)
    assertNoArrayTailExpression(text, open + body.length, `${target} retired-address array`)
    const prefix = text.slice(Math.max(0, open - 180), open)
    const pinned = nearestMinifiedHexPin(prefix)
    if (pinned && normalizeAddress(pinned) !== normalizeAddress(LIVE_ESCROW)) {
      fail(`${target} minified PINNED_ESCROW is ${pinned}, not the live escrow ${LIVE_ESCROW}.`)
    }
  }


  // Backstop: every balanced array in code (including after a computed member
  // or spread) that contains a retired or live address, on the default walk
  // and on every other reading in anyCode.
  const defaultOpens = new Set()
  for (const open of eachCodeArrayOpen(text)) {
    defaultOpens.add(open)
    assertBackstopArray(text, open, target, allowedRetired)
  }
  for (let open = 0; open < text.length; open += 1) {
    if (text[open] !== "[" || !anyCode[open] || defaultOpens.has(open)) continue
    assertBackstopArray(text, open, target, allowedRetired)
  }

  for (const match of text.matchAll(/PINNED_ESCROW\s*=\s*(['"`])(0[xX][0-9a-fA-F]{40})(?![0-9a-fA-F])\1/g)) {
    if (normalizeAddress(match[2]) !== normalizeAddress(LIVE_ESCROW)) {
      fail(`${target} PINNED_ESCROW is ${match[2]}, not the live escrow ${LIVE_ESCROW}.`)
    }
  }

  for (const match of text.matchAll(/JSON\.parse\(\s*(['"`])([\s\S]*?)\1\s*\)/g)) {
    const raw = match[2]
    const jsonText = decodeJsEscapes(raw.replace(/\\(['"\\])/g, "$1"))
    if (!new RegExp(RETIRED_ESCROWS_IDENT, "i").test(jsonText) && !/retiredEscrows/i.test(jsonText)) continue
    const key = new RegExp(`(['"\`]?)${RETIRED_ESCROWS_IDENT}\\1(?:\\s|/\\*[\\s\\S]*?\\*/)*:`, "g")
    let foundKey = false
    for (const km of jsonText.matchAll(key)) {
      foundKey = true
      requireLiteralAddressArray(jsonText, km.index + km[0].length, `${target} JSON.parse retiredEscrows`, allowedRetired)
    }
    if (!foundKey) {
      fail(`${target} JSON.parse string names retiredEscrows but has no array.`)
    }
  }
}

// Adding any address to the bundle requires a reviewed edit to this pinned set.
// Seeded from the ec054d3 bundle dist/app/assets/index-Nv8xe7bk.js. A token is
// 0x or 0X plus exactly 40 hex digits. The character before the 0 is absent or
// outside [0-9A-Za-z_$], and the character after the 40 hex digits is absent
// or outside [0-9A-Za-z_$] (that class includes hex, so a 41+ hex run, such as
// a 32-byte hash or bytecode, is not a token and is not sliced into one).
// The same boundary is applied to the file after decoding \uXXXX, \u{hex}, and
// \xXX, with \\ kept as one backslash so an escaped backslash does not start
// an escape. That covers an address whose prefix or digits are written with
// those escapes, in either 0x or 0X. The scan reads the whole file, including
// the HTML document verify-served-bundle writes ahead of the JavaScript: a
// 40-hex build stamp has no 0x prefix, so that prefix is not an address token.
// An address assembled at runtime from pieces is not a static token.
const ADDRESS_INVENTORY_URL = new URL("../config/bundle-address-inventory.json", import.meta.url)
const ADDRESS_TOKEN_BODY = /0[xX][0-9a-fA-F]{40}/g

function boundaryToken(text, start, token) {
  const end = start + token.length
  if (start > 0 && IDENT_CHAR.test(text[start - 1])) return false
  if (end < text.length && IDENT_CHAR.test(text[end])) return false
  return true
}

function appendCodePoint(parts, map, cp, sourceIndex) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return false
  if (cp >= 0xd800 && cp <= 0xdfff) return false
  const chars = String.fromCodePoint(cp)
  parts.push(chars)
  for (let k = 0; k < chars.length; k += 1) map.push(sourceIndex)
  return true
}

function decodeEscapesWithMap(text) {
  const parts = []
  const map = []
  let i = 0
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      const next = text[i + 1]
      if (next === "\\") {
        parts.push("\\")
        map.push(i)
        i += 2
        continue
      }
      if (next === "u" && text[i + 2] === "{") {
        const close = text.indexOf("}", i + 3)
        const hex = close > i + 3 ? text.slice(i + 3, close) : ""
        if (/^[0-9a-fA-F]{1,6}$/.test(hex) && appendCodePoint(parts, map, Number.parseInt(hex, 16), i)) {
          i = close + 1
          continue
        }
      }
      if (next === "u" && i + 5 < text.length && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        if (appendCodePoint(parts, map, Number.parseInt(text.slice(i + 2, i + 6), 16), i)) {
          i += 6
          continue
        }
      }
      if (next === "x" && i + 3 < text.length && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
        if (appendCodePoint(parts, map, Number.parseInt(text.slice(i + 2, i + 4), 16), i)) {
          i += 4
          continue
        }
      }
    }
    parts.push(text[i])
    map.push(i)
    i += 1
  }
  return { decoded: parts.join(""), map }
}

export function collectAddressTokens(text) {
  const bySource = new Map()
  const tokenBody = () => new RegExp(ADDRESS_TOKEN_BODY.source, "g")
  for (const match of text.matchAll(tokenBody())) {
    if (!boundaryToken(text, match.index, match[0])) continue
    bySource.set(match.index, match[0])
  }
  const { decoded, map } = decodeEscapesWithMap(text)
  for (const match of decoded.matchAll(tokenBody())) {
    if (!boundaryToken(decoded, match.index, match[0])) continue
    const source = map[match.index]
    if (source === undefined || bySource.has(source)) continue
    bySource.set(source, match[0])
  }
  const hits = []
  let byte = 0
  let cursor = 0
  for (const [source, token] of [...bySource.entries()].sort((a, b) => a[0] - b[0])) {
    byte += Buffer.byteLength(text.slice(cursor, source))
    cursor = source
    hits.push({ token, offset: byte })
  }
  return hits
}

export function loadAddressInventory(url = ADDRESS_INVENTORY_URL) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(url, "utf8"))
  } catch (error) {
    fail(`address inventory could not be read or parsed: ${error.message}`)
  }
  const list = parsed && parsed.addresses
  if (!Array.isArray(list)) fail("address inventory must list the pinned addresses.")
  const set = new Set()
  for (const address of list) {
    if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      fail("address inventory entries must be 20-byte hex addresses.")
    }
    const lower = normalizeAddress(address)
    if (set.has(lower)) fail(`address inventory lists ${lower} more than once.`)
    set.add(lower)
  }
  for (const required of [LIVE_ESCROW, IDENTITY_REGISTRY, RETIRED_ESCROW, RETIRED_ESCROW_ESC_M1]) {
    if (!set.has(normalizeAddress(required))) fail(`address inventory must pin ${required}.`)
  }
  return set
}

let cachedAddressInventory = null

function pinnedAddresses() {
  if (!cachedAddressInventory) cachedAddressInventory = loadAddressInventory()
  return cachedAddressInventory
}

function assertAddressInventory(text, target) {
  const allowed = pinnedAddresses()
  for (const hit of collectAddressTokens(text)) {
    if (!allowed.has(normalizeAddress(hit.token))) {
      fail(`${target} address inventory rejected ${hit.token} at byte offset ${hit.offset}.`)
    }
  }
}

export function assertBundle(target, expectedRetired, extraRetired = undefined) {
  const chunks = javascriptFrom(target)
  if (chunks.length === 0) fail(`${target} has no JavaScript bundle.`)
  const text = chunks.join("\n")
  if (!text.toLowerCase().includes(LIVE_ESCROW.toLowerCase())) {
    fail(`${target} does not contain the live escrow ${LIVE_ESCROW}.`)
  }
  const allowedRetired = new Set(RETIRED_ESCROWS.map((address) => normalizeAddress(address)))
  assertBundleLivePins(text, target)
  assertBundleRetiredShapes(text, target, allowedRetired)
  for (const phrase of PHRASES) {
    if (!text.includes(phrase)) fail(`${target} does not contain ${JSON.stringify(phrase)}.`)
  }
  const found = countRetired(text)
  if (found !== expectedRetired) {
    fail(
      `${target} contains the retired escrow ${found} time(s); the allowlisted client sources contain it ${expectedRetired} time(s).`,
    )
  }
  if (extraRetired) {
    for (const [address, expected] of Object.entries(extraRetired)) {
      const extraFound = countAddress(text, address)
      if (extraFound !== expected) {
        fail(
          `${target} contains retired escrow ${address} ${extraFound} time(s); the allowlisted client sources contain it ${expected} time(s).`,
        )
      }
    }
  }
  assertAddressInventory(text, target)
  console.log(
    `${target}: live escrow present, both claim-relayer phrases present, retired escrow count ${found} matches the allowlisted sources.`,
  )
}

function isVitest() {
  return process.env.VITEST === "true" || process.env.VITEST === "1"
}

function takePhase1BindingFlag(argv) {
  const targets = []
  let path = null
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--phase1-binding") {
      const next = argv[i + 1]
      if (!next || next.startsWith("-")) fail("--phase1-binding requires a path.")
      path = next
      i += 1
      continue
    }
    targets.push(argv[i])
  }
  return { path, targets }
}

function runCli(addresses, fallbackPin, superseded) {
  try {
    const parsed = takePhase1BindingFlag(process.argv.slice(2))
    if (parsed.path) {
      if (!isVitest()) fail("the --phase1-binding flag is test-only.")
      loadPhase1Binding(parsed.path)
    }
    assertConfiguredEscrow(addresses, fallbackPin, superseded)
    const expected = {}
    for (const address of RETIRED_ESCROWS) {
      const bookCount = bookOccurrences(address)
      const json = jsonOccurrences(address)
      const phase1 = phase1BindingOccurrences(address)
      const constantsCount = constantsRetiredOccurrences(address)
      const total = bookCount + json.count + phase1.count + constantsCount
      if (bookCount < 1 || json.count < 1) {
        fail(`expected retired escrow ${address} in SUPERSEDED and in the retired book entry.`)
      }
      if (phase1.count < 1 || constantsCount < 1) {
        fail(`expected retired escrow ${address} in phase1-binding retiredEscrows and PINNED_RETIRED_ESCROWS.`)
      }
      expected[address] = total
      console.log(
        `Allowlisted sources for ${address}: src/book.ts SUPERSEDED (${bookCount}); ${json.paths.join(", ")}; config/phase1-binding.base-sepolia.json ${phase1.paths.join(", ")}; src/binding/constants.ts PINNED_RETIRED_ESCROWS (${constantsCount}).`,
      )
    }
    console.log(
      `Configured escrow is ${LIVE_ESCROW}. Blocked list SUPERSEDED.botAttestationEscrow is ${RETIRED_ESCROW}. SUPERSEDED.botAttestationEscrowEscM1 is ${RETIRED_ESCROW_ESC_M1}.`,
    )
    console.log(
      "The top-level book notes sentence also names the retired escrows, so the bundle count is not blocked-list literals alone.",
    )
    const extra = { [RETIRED_ESCROW_ESC_M1]: expected[RETIRED_ESCROW_ESC_M1] }
    for (const target of parsed.targets) assertBundle(target, expected[RETIRED_ESCROW], extra)
  } catch (error) {
    if (error instanceof GuardError) {
      console.error(`Escrow address guard failed: ${error.message}`)
      process.exit(1)
    }
    throw error
  }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(entry).href) {
  register(new URL("./register-wallet-ux-ts.mjs", import.meta.url), pathToFileURL("./"))
  const { ADDRESSES, FALLBACK_PIN, SUPERSEDED } = await import("../src/addresses.ts")
  runCli(ADDRESSES, FALLBACK_PIN, SUPERSEDED)
}
