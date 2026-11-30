import { register } from "node:module"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// Cutover: this pin, the wallet book, the relayer book, and the superseded entries
// for both retired escrows change together at the redeploy.
export const LIVE_ESCROW = "0x3d660502D75f1e97b08c110255921b437A3C4C42"
// Retired addresses are loaded below from config/phase1-binding.base-sepolia.json
// after fail() is defined, so this file does not keep a second copy of that list.
export const PHRASES = [
  "Submitting the refund request",
  "Submit the refund request through the refund service, or send it from your wallet.",
]

export class GuardError extends Error {
  constructor(message) {
    super(message)
    this.name = "GuardError"
  }
}

function fail(message) {
  throw new GuardError(message)
}

const PHASE1_BINDING_URL = new URL("../../../config/phase1-binding.base-sepolia.json", import.meta.url)

function loadPhase1Binding() {
  const book = JSON.parse(readFileSync(PHASE1_BINDING_URL, "utf8"))
  if (book.chainId !== 84532) fail("Phase 1 binding is Base Sepolia (84532) only.")
  if (book.testOnly !== true || book.mainnet !== false || book.phase !== 1) {
    fail("Phase 1 binding config must stay test-only Base Sepolia, phase 1, no mainnet.")
  }
  if (typeof book.liveEscrow !== "string" || book.liveEscrow.toLowerCase() !== LIVE_ESCROW.toLowerCase()) {
    fail(`phase1-binding liveEscrow must be the live escrow ${LIVE_ESCROW}.`)
  }
  const verifying = book.eip712?.verifyingContract
  if (typeof verifying === "string" && verifying.toLowerCase() !== LIVE_ESCROW.toLowerCase()) {
    fail(`phase1-binding eip712.verifyingContract must be the live escrow ${LIVE_ESCROW}.`)
  }
  const retired = book.retiredEscrows
  if (!Array.isArray(retired) || retired.length !== 2) {
    fail("phase1-binding retiredEscrows must list exactly the two retired escrows.")
  }
  const seen = new Set()
  for (const address of retired) {
    if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      fail("phase1-binding retiredEscrows entries must be 20-byte hex addresses.")
    }
    const lower = address.toLowerCase()
    if (lower === LIVE_ESCROW.toLowerCase()) {
      fail("phase1-binding retiredEscrows must not include the live escrow.")
    }
    if (seen.has(lower)) fail("phase1-binding retiredEscrows must not contain duplicates.")
    seen.add(lower)
  }
  return book
}

const PHASE1_BINDING = loadPhase1Binding()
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

function phase1BindingOccurrences(address) {
  const hits = []
  walkJson(PHASE1_BINDING, "$", hits, address)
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

function constantsRetiredOccurrences(address) {
  const retiredLower = address.toLowerCase()
  const text = readFileSync(new URL("../src/binding/constants.ts", import.meta.url), "utf8")
  const block = text.match(/const PINNED_RETIRED_ESCROWS = \[[\s\S]*?\] as const/)
  if (!block || block.index === undefined) fail("src/binding/constants.ts has no PINNED_RETIRED_ESCROWS list.")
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

export function assertBundle(target, expectedRetired, extraRetired = undefined) {
  const chunks = javascriptFrom(target)
  if (chunks.length === 0) fail(`${target} has no JavaScript bundle.`)
  const text = chunks.join("\n")
  if (!text.toLowerCase().includes(LIVE_ESCROW.toLowerCase())) {
    fail(`${target} does not contain the live escrow ${LIVE_ESCROW}.`)
  }
  const allowedRetired = new Set(RETIRED_ESCROWS.map((address) => address.toLowerCase()))
  for (const match of text.matchAll(/retiredEscrows\s*:\s*\[([\s\S]*?)\]/g)) {
    const found = match[1].match(/0x[0-9a-fA-F]{40}/g) || []
    for (const address of found) {
      if (address.toLowerCase() === LIVE_ESCROW.toLowerCase()) {
        fail(`${target} lists the live escrow ${LIVE_ESCROW} inside retiredEscrows.`)
      }
      if (!allowedRetired.has(address.toLowerCase())) {
        fail(`${target} retiredEscrows contains unknown escrow ${address}.`)
      }
    }
  }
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
  console.log(
    `${target}: live escrow present, both claim-relayer phrases present, retired escrow count ${found} matches the allowlisted sources.`,
  )
}

function runCli(addresses, fallbackPin, superseded) {
  try {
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
    for (const target of process.argv.slice(2)) assertBundle(target, expected[RETIRED_ESCROW], extra)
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
