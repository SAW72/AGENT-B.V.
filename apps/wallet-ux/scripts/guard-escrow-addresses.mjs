import { register } from "node:module"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { extname, join } from "node:path"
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

function blockCommentStart(text, closeSlash) {
  const limit = Math.max(0, closeSlash - 80)
  for (let k = closeSlash - 2; k > limit; k -= 1) {
    if (text[k] === "/" && text[k - 1] === "*") return -1
    if (text[k] === "*" && text[k - 1] === "/") return k - 1
  }
  return -1
}

function lineCommentStart(text, index) {
  const limit = Math.max(0, index - 80)
  for (let k = index; k >= limit; k -= 1) {
    if (text[k] === "\n" || text[k] === "\r") return -1
    if (text[k] === "/" && k > limit && text[k - 1] === "/") return k - 1
  }
  return -1
}

function prevSignificant(text, index) {
  let j = index - 1
  let newline = false
  while (j >= 0) {
    const ch = text[j]
    if (/\s/.test(ch)) {
      if (ch === "\n" || ch === "\r") newline = true
      j -= 1
      continue
    }
    if (ch === "/" && j > 0 && text[j - 1] === "*") {
      const start = blockCommentStart(text, j)
      if (start >= 0) {
        if (/[\n\r]/.test(text.slice(start, j))) newline = true
        j = start - 1
        continue
      }
    }
    const line = lineCommentStart(text, j)
    if (line >= 0) {
      newline = true
      j = line - 1
      continue
    }
    break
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
  for (const key of eachFoldedComputedKey(source)) {
    if (key.value.toLowerCase() !== "retiredescrows") continue
    if (foldedKeyLeftForInventory(source, key.afterColon)) continue
    requireLiteralAddressArray(source, key.afterColon, `${label} computed key`, allowedRetired)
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
// or outside [0-9A-Za-z_$], except that "${" is a boundary so a template
// substitution does not glue onto the hex. A 41+ hex run is not a token.
// The same boundary is applied to the raw file and to the cooked value of
// every string literal and template quasi (line continuations removed,
// identity escapes, hex escapes, unicode escapes with any run of leading
// zeros, and literal "a"+"b" chains folded). The scan reads every file in
// the dist tree. Runtime-assembled addresses (join, slice, fromCharCode,
// BigInt, JSON.parse of escaped text, numeric separators) are not static
// tokens.
const ADDRESS_INVENTORY_URL = new URL("../config/bundle-address-inventory.json", import.meta.url)
const ADDRESS_TOKEN_BODY = /0[xX][0-9a-fA-F]{40}/g
const IMAGE_FONT_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".ttf", ".otf", ".woff", ".woff2"])
const JS_EXT = new Set([".js", ".mjs", ".cjs"])
const JSON_EXT = new Set([".json", ".map", ".webmanifest"])

function boundaryToken(text, start, token) {
  const end = start + token.length
  if (start > 0 && IDENT_CHAR.test(text[start - 1])) return false
  if (end < text.length && IDENT_CHAR.test(text[end])) {
    if (text[end] === "$" && text[end + 1] === "{") return true
    return false
  }
  return true
}

function cookEscape(text, i) {
  if (i + 1 >= text.length) return { error: "unterminated escape" }
  const next = text[i + 1]
  if (next === "\r") return { chars: "", next: text[i + 2] === "\n" ? i + 3 : i + 2 }
  if (next === "\n" || next === "\u2028" || next === "\u2029") return { chars: "", next: i + 2 }
  if (next === "\\") {
    return { chars: "\\", next: i + 2 }
  }
  if (next === "x" && i + 3 < text.length && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
    return { chars: String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 4), 16)), next: i + 4 }
  }
  if (next === "u" && text[i + 2] === "{") {
    const close = text.indexOf("}", i + 3)
    const hex = close > i + 3 ? text.slice(i + 3, close) : ""
    if (close < 0 || !/^[0-9a-fA-F]+$/.test(hex)) return { error: "unterminated unicode escape" }
    const stripped = hex.replace(/^0+/, "") || "0"
    if (stripped.length > 6) return { error: "unicode escape out of range" }
    const cp = Number.parseInt(stripped, 16)
    if (cp > 0x10ffff) return { error: "unicode escape out of range" }
    return { chars: String.fromCodePoint(cp), next: close + 1 }
  }
  if (next === "u" && i + 5 < text.length && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
    return { chars: String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16)), next: i + 6 }
  }
  if (next >= "0" && next <= "9") {
    if (next === "8" || next === "9") return { chars: next, next: i + 2 }
    let k = i + 1
    let val = 0
    let count = 0
    const maxDigits = next <= "3" ? 3 : 2
    while (count < maxDigits && k < text.length && text[k] >= "0" && text[k] <= "7") {
      val = (val * 8) + (text.charCodeAt(k) - 48)
      k += 1
      count += 1
    }
    return { chars: String.fromCharCode(val & 0xff), next: k }
  }
  if (next === "'" || next === '"' || next === "`" || next === "b" || next === "f" || next === "n" || next === "r" || next === "t" || next === "v") {
    const singles = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "'": "'", '"': '"', "`": "`" }
    return { chars: singles[next], next: i + 2 }
  }
  // A backslash that was not taken as a pair is copied, and the next
  // character is scanned again. That keeps "\\uXXXX" from decoding when
  // the pair branch above is the one that should have consumed both.
  if (next === "\\") return { chars: "\\", next: i + 1 }
  return { chars: next, next: i + 2 }
}

function regexAtSlash(text, index) {
  if (text[index] !== "/" || text[index + 1] === "/" || text[index + 1] === "*") return false
  if (shouldTreatAsRegex(text, index)) return true
  const readings = slashReadings(text, index)
  return readings.regex && !readings.division
}

function cookLiteral(text, i, quote) {
  const parts = []
  let j = i + 1
  while (j < text.length) {
    const ch = text[j]
    if (ch === "\\") {
      const esc = cookEscape(text, j)
      if (esc.error) return esc
      parts.push(esc.chars)
      j = esc.next
      continue
    }
    if (quote === "`" && ch === "$" && text[j + 1] === "{") {
      return { kind: "quasi", value: parts.join(""), interpAt: j + 2, end: j }
    }
    if (ch === quote) return { kind: "close", value: parts.join(""), end: j + 1 }
    if (quote !== "`" && (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029")) {
      return { error: "unterminated string literal" }
    }
    parts.push(ch)
    j += 1
  }
  return { error: quote === "`" ? "unterminated template literal" : "unterminated string literal" }
}

function isConstantEmptySubstitution(body) {
  let i = 0
  let out = ""
  while (i < body.length) {
    const ch = body[i]
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === "/" && body[i + 1] === "/") {
      while (i < body.length && body[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && body[i + 1] === "*") {
      const end = body.indexOf("*/", i + 2)
      if (end < 0) return false
      i = end + 2
      continue
    }
    out += ch
    i += 1
  }
  return out === '""' || out === "''" || out === "``" || out === "[]"
}

function walkCode(text, from, to, out) {
  let i = from
  while (i < to) {
    const ch = text[i]
    if (ch === "/" && text[i + 1] === "/") {
      i += 2
      while (i < to && text[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end < 0 || end >= to) {
        i = to
        continue
      }
      i = end + 2
      continue
    }
    if (ch === "/" && regexAtSlash(text, i)) {
      const end = skipRegex(text, i)
      i = end > to ? to : end
      continue
    }
    if ((ch === "'" || ch === '"') && isStringOpener(text, i)) {
      const lit = cookLiteral(text, i, ch)
      if (lit.error || lit.kind !== "close") return lit.error ? lit : { error: "unterminated string literal" }
      if (out) out.push({ value: lit.value, index: i })
      const chained = absorbConcat(text, { value: lit.value, end: lit.end, index: i, constant: true }, to, out)
      if (chained.error) return chained
      if (chained.end <= i) return { error: "unterminated string literal" }
      i = chained.end
      continue
    }
    if (ch === "`") {
      const lit = parseTemplate(text, i, out)
      if (lit.error) return lit
      const chained = absorbConcat(text, lit, to, out)
      if (chained.error) return chained
      if (chained.end <= i) return { error: "unterminated template literal" }
      i = chained.end
      continue
    }
    i += 1
  }
  return { end: to }
}

function parseTemplate(text, i, out) {
  let j = i + 1
  const parts = []
  let constant = true
  while (j < text.length) {
    const quasi = cookQuasi(text, j)
    if (quasi.error) return quasi
    parts.push(quasi.value)
    if (quasi.kind === "close") {
      const value = parts.join("")
      if (out && (constant || value)) out.push({ value, index: i })
      return { value, end: quasi.end, index: i, constant }
    }
    const bodyEnd = findInterpolationEnd(text, quasi.interpAt)
    if (bodyEnd < 0) return { error: "unterminated template substitution" }
    if (isConstantEmptySubstitution(text.slice(quasi.interpAt, bodyEnd))) {
      j = bodyEnd + 1
      continue
    }
    constant = false
    const segment = parts.join("")
    if (out && segment) out.push({ value: segment, index: i })
    parts.length = 0
    const inner = walkCode(text, quasi.interpAt, bodyEnd, out)
    if (inner.error) return inner
    j = bodyEnd + 1
  }
  return { error: "unterminated template literal" }
}

function cookQuasi(text, j) {
  const parts = []
  let i = j
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\") {
      const esc = cookEscape(text, i)
      if (esc.error) return esc
      parts.push(esc.chars)
      i = esc.next
      continue
    }
    if (ch === "$" && text[i + 1] === "{") return { kind: "quasi", value: parts.join(""), interpAt: i + 2, end: i }
    if (ch === "`") return { kind: "close", value: parts.join(""), end: i + 1 }
    parts.push(ch)
    i += 1
  }
  return { error: "unterminated template literal" }
}

function absorbConcat(text, first, limit, out) {
  if (!first.constant) return { end: first.end }
  let joined = first.value
  let cursor = first.end
  let extended = false
  while (cursor < limit) {
    const plus = skipWsAndComments(text, cursor)
    if (plus >= limit || text[plus] !== "+") break
    const nextAt = skipWsAndComments(text, plus + 1)
    if (nextAt >= limit) break
    const ch = text[nextAt]
    if (ch !== "'" && ch !== '"' && ch !== "`") break
    const lit = ch === "`" ? parseTemplate(text, nextAt, out) : cookLiteral(text, nextAt, ch)
    if (lit.error) return lit
    if (ch !== "`" && lit.kind !== "close") return { error: "unterminated string literal" }
    const constant = ch === "`" ? lit.constant : true
    const value = lit.value
    const end = lit.end
    if (!constant) return { end }
    if (ch !== "`" && out) out.push({ value, index: nextAt })
    joined += value
    cursor = end
    extended = true
  }
  if (extended && out) out.push({ value: joined, index: first.index })
  return { end: cursor }
}

function collectCookedLiterals(text, fileLabel) {
  const out = []
  const walked = walkCode(text, 0, text.length, out)
  if (walked.error) fail(`${fileLabel} has an ${walked.error}.`)
  return out
}

function harvestAddressTokens(text, pairs, seen, sourceFor) {
  const tokenBody = new RegExp(ADDRESS_TOKEN_BODY.source, "g")
  for (const match of text.matchAll(tokenBody)) {
    if (!boundaryToken(text, match.index, match[0])) continue
    const source = sourceFor(match.index)
    const key = `${source}\0${match[0]}`
    if (seen.has(key)) continue
    seen.add(key)
    pairs.push([source, match[0]])
  }
}

export function collectAddressTokens(text, fileLabel = "bundle") {
  const pairs = []
  const seen = new Set()
  harvestAddressTokens(text, pairs, seen, (index) => index)
  for (const lit of collectCookedLiterals(text, fileLabel)) {
    harvestAddressTokens(lit.value, pairs, seen, (index) => lit.index + index)
  }
  pairs.sort((a, b) => a[0] - b[0])
  const hits = []
  let byte = 0
  let cursor = 0
  for (const [source, token] of pairs) {
    const at = source < 0 ? 0 : source > text.length ? text.length : source
    if (at >= cursor) {
      byte += Buffer.byteLength(text.slice(cursor, at))
      cursor = at
    }
    hits.push({ token, offset: byte })
  }
  return hits
}

function rejectAddressTokens(hits, label, allowed) {
  for (const hit of hits) {
    if (!allowed.has(normalizeAddress(hit.token))) {
      fail(`${label} address inventory rejected ${hit.token} at byte offset ${hit.offset}.`)
    }
  }
}

function tryFoldComputedKey(text, open) {
  let i = skipWsAndComments(text, open + 1)
  let joined = ""
  let saw = false
  while (i < text.length) {
    const ch = text[i]
    if (ch !== "'" && ch !== '"' && ch !== "`") return null
    const lit = ch === "`" ? parseTemplate(text, i, null) : cookLiteral(text, i, ch)
    if (!lit || lit.error) return null
    if (ch === "`" ? !lit.constant : lit.kind !== "close") return null
    joined += lit.value
    saw = true
    i = skipWsAndComments(text, lit.end)
    if (text[i] === "+") {
      i = skipWsAndComments(text, i + 1)
      continue
    }
    if (text[i] === "]") {
      i = skipWsAndComments(text, i + 1)
      if (!saw || text[i] !== ":") return null
      return { value: joined, afterColon: i + 1, open }
    }
    return null
  }
  return null
}

function eachFoldedComputedKey(text) {
  const found = []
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
    if (text[i] === "/" && shouldTreatAsRegex(text, i)) {
      i = skipRegex(text, i)
      continue
    }
    if (text[i] === "'" || text[i] === '"' || text[i] === "`") {
      i = skipString(text, i)
      continue
    }
    if (text[i] === "[") {
      const folded = tryFoldComputedKey(text, i)
      if (folded) found.push(folded)
    }
    i += 1
  }
  return found
}

function foldedKeyLeftForInventory(text, afterColon) {
  let i = afterColon
  while (i < text.length && /\s/.test(text[i])) i += 1
  if (text[i] !== "[") return false
  const body = extractBalancedArray(text, i)
  const addresses = body ? strictQuotedAddresses(body) : null
  if (!addresses) return false
  const allowed = pinnedAddresses()
  return addresses.some((address) => !allowed.has(normalizeAddress(address)))
}

function strictQuotedAddresses(body) {
  if (body[0] !== "[" || body[body.length - 1] !== "]") return null
  const inner = body.slice(1, -1)
  const item = /(['"`])(0[xX][0-9a-fA-F]{40})(?![0-9a-fA-F])\1/y
  let pos = 0
  const found = []
  const skipWs = () => {
    while (pos < inner.length && /\s/.test(inner[pos])) pos += 1
  }
  skipWs()
  if (pos >= inner.length) return null
  while (pos < inner.length) {
    item.lastIndex = pos
    const matched = item.exec(inner)
    if (!matched || matched.index !== pos) return null
    found.push(matched[2])
    pos = item.lastIndex
    skipWs()
    if (pos >= inner.length) return found
    if (inner[pos] !== ",") return null
    pos += 1
    skipWs()
    if (pos >= inner.length) return found
  }
  return found
}

function readConstantLiteralAt(text, index) {
  const i = skipWsAndComments(text, index)
  const ch = text[i]
  if (ch !== "'" && ch !== '"' && ch !== "`") return { error: "not a string literal" }
  if (ch === "`") {
    const lit = parseTemplate(text, i, null)
    if (lit.error) return lit
    if (!lit.constant) return { error: "not a constant template" }
    return { value: lit.value }
  }
  const lit = cookLiteral(text, i, ch)
  if (lit.error) return lit
  if (lit.kind !== "close") return { error: "unterminated string literal" }
  return { value: lit.value }
}

function previousKeyIs(text, keyIndex, name) {
  let j = keyIndex - 1
  while (j >= 0 && /\s/.test(text[j])) j -= 1
  if (text[j] !== ",") return false
  j -= 1
  while (j >= 0 && /\s/.test(text[j])) j -= 1
  const quote = text[j]
  if (quote !== "'" && quote !== '"' && quote !== "`") return false
  j -= 1
  while (j >= 0) {
    if (text[j] === "\\") {
      j -= 2
      continue
    }
    if (text[j] === quote) {
      j -= 1
      break
    }
    j -= 1
  }
  while (j >= 0 && /\s/.test(text[j])) j -= 1
  if (text[j] !== ":") return false
  const end = j
  j -= 1
  while (j >= 0 && /\s/.test(text[j])) j -= 1
  const start = j - name.length + 1
  if (start < 0 || text.slice(start, j + 1) !== name) return false
  if (start > 0 && IDENT_CHAR.test(text[start - 1])) return false
  return end > start
}

function assertBookAndFallbackEscrowPins(text, target) {
  const book = "BotAttestationEscrow"
  let from = 0
  while (from < text.length) {
    const at = text.indexOf(book, from)
    if (at < 0) break
    from = at + book.length
    if (at > 0 && IDENT_CHAR.test(text[at - 1])) continue
    let j = skipWsAndComments(text, at + book.length)
    if (text[j] !== ":") continue
    j = skipWsAndComments(text, j + 1)
    if (text[j] !== "{") continue
    j = skipWsAndComments(text, j + 1)
    if (!text.startsWith("address", j) || IDENT_CHAR.test(text[j + 7] || "")) continue
    j = skipWsAndComments(text, j + "address".length)
    if (text[j] !== ":") continue
    const before = text.slice(Math.max(0, at - 40), at)
    if (/retired\s*:\s*\{\s*$/.test(before)) continue
    const lit = readConstantLiteralAt(text, j + 1)
    if (lit.error || lit.value.toLowerCase() !== LIVE_ESCROW.toLowerCase()) {
      fail(`${target} book BotAttestationEscrow address is ${lit.value || lit.error}, not the live escrow ${LIVE_ESCROW}.`)
    }
  }
  const pin = "botAttestationEscrow"
  from = 0
  while (from < text.length) {
    const at = text.indexOf(pin, from)
    if (at < 0) break
    from = at + pin.length
    if (at > 0 && IDENT_CHAR.test(text[at - 1])) continue
    if (IDENT_CHAR.test(text[at + pin.length] || "")) continue
    let j = skipWsAndComments(text, at + pin.length)
    if (text[j] !== ":") continue
    if (!previousKeyIs(text, at, "insuranceFund")) continue
    const lit = readConstantLiteralAt(text, j + 1)
    if (lit.error || typeof lit.value !== "string") continue
    if (lit.value.toLowerCase() !== LIVE_ESCROW.toLowerCase()) {
      fail(`${target} fallback escrow pin is ${lit.value}, not the live escrow ${LIVE_ESCROW}.`)
    }
  }
}

function collectJsonStrings(node, into) {
  if (typeof node === "string") into.push(node)
  else if (Array.isArray(node)) for (const item of node) collectJsonStrings(item, into)
  else if (node && typeof node === "object") for (const value of Object.values(node)) collectJsonStrings(value, into)
}

function assertScannableDistFile(file, allowed) {
  const ext = extname(file).toLowerCase()
  if (ext === ".wasm") fail(`${file} cannot be scanned (wasm binary).`)
  const buf = readFileSync(file)
  if (IMAGE_FONT_EXT.has(ext)) {
    rejectAddressTokens(collectRawAddressTokens(buf.toString("latin1")), file, allowed)
    return
  }
  let text
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf)
  } catch {
    fail(`${file} cannot be scanned (not valid UTF-8 text).`)
  }
  if (JSON_EXT.has(ext)) {
    rejectAddressTokens(collectRawAddressTokens(text), file, allowed)
    try {
      const parsed = JSON.parse(text)
      const values = []
      collectJsonStrings(parsed, values)
      for (const value of values) rejectAddressTokens(collectRawAddressTokens(value), file, allowed)
    } catch {
      // Raw text was already scanned. Invalid JSON still cannot hide a raw token.
    }
    return
  }
  if (JS_EXT.has(ext)) {
    rejectAddressTokens(collectAddressTokens(text, file), file, allowed)
    return
  }
  rejectAddressTokens(collectRawAddressTokens(text), file, allowed)
}

function collectRawAddressTokens(text) {
  const pairs = []
  const seen = new Set()
  harvestAddressTokens(text, pairs, seen, (index) => index)
  pairs.sort((a, b) => a[0] - b[0])
  const hits = []
  let byte = 0
  let cursor = 0
  for (const [source, token] of pairs) {
    if (source >= cursor) {
      byte += Buffer.byteLength(text.slice(cursor, source))
      cursor = source
    }
    hits.push({ token, offset: byte })
  }
  return hits
}

function assertDistTreeInventory(target, allowed) {
  const info = statSync(target, { throwIfNoEntry: false })
  if (!info) return
  if (info.isFile()) {
    assertScannableDistFile(target, allowed)
    return
  }
  if (!info.isDirectory()) fail(`${target} cannot be scanned.`)
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const child = join(target, entry.name)
    if (entry.isDirectory()) assertDistTreeInventory(child, allowed)
    else if (entry.isFile()) assertScannableDistFile(child, allowed)
    else {
      const st = statSync(child, { throwIfNoEntry: false })
      if (!st) continue
      if (st.isDirectory()) assertDistTreeInventory(child, allowed)
      else if (st.isFile()) assertScannableDistFile(child, allowed)
      else fail(`${child} cannot be scanned.`)
    }
  }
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
  assertBookAndFallbackEscrowPins(text, target)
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
  assertDistTreeInventory(target, pinnedAddresses())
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
