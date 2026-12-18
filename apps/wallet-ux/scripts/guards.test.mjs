import { createServer } from "node:http"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { afterEach, describe, expect, it } from "vitest"
import {
  assertBundle,
  assertConfiguredEscrow,
  assertConstantsRetiredSource,
  assertPhase1Binding,
  loadPhase1Binding,
  countUnmaskedInterpolations,
  phase1BindingOccurrences,
  GuardError,
  allowlistedRetiredCount,
  collectAddressTokens,
  loadAddressInventory,
  normalizeAddress,
  IDENTITY_REGISTRY,
  LIVE_ESCROW,
  PHRASES,
  RETIRED_ESCROW,
  RETIRED_ESCROW_ESC_M1,
} from "./guard-escrow-addresses.mjs"
import { DOMAIN_NAME, FORBIDDEN_DASHES, scanDist, scanDistBuffer, scanSourceBuffer, scanSources } from "./guard-domain-dashes.mjs"
import {
  APP_CSP,
  IMMUTABLE_CACHE_CONTROL,
  LANDING_CSP_HEADER,
  PAGES_HEADERS_FILE,
  assertPagesHeaders,
  matchingRules,
  parseCsp,
  parsePagesHeaders,
} from "./guard-pages-headers.mjs"
import { PINNED_RELAYER_HOST, RPC_HOST_ALLOWLIST } from "./require-build-env.mjs"
import { DEFAULT_RPC_URL } from "../src/read.ts"

const HEADER = "x-claim-secret"
const ENV_NAME = "VITE_CLAIM_API_SECRET"
const temps = []

afterEach(() => {
  for (const directory of temps.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir() {
  const directory = mkdtempSync(join(tmpdir(), "wallet-ux-guard-"))
  temps.push(directory)
  return directory
}

function phase1Book(overrides = {}) {
  const raw = JSON.parse(readFileSync(new URL("../../../config/phase1-binding.base-sepolia.json", import.meta.url), "utf8"))
  const book = {
    ...raw,
    ...overrides,
    eip712: { ...raw.eip712, ...(overrides.eip712 || {}) },
  }
  if (Object.prototype.hasOwnProperty.call(overrides, "retiredEscrows")) {
    book.retiredEscrows = overrides.retiredEscrows
  } else {
    book.retiredEscrows = [...raw.retiredEscrows]
  }
  return book
}

function bundleSource(retiredCount) {
  const escM1Count = allowlistedRetiredCount(RETIRED_ESCROW_ESC_M1)
  const header = [
    LIVE_ESCROW,
    `liveEscrow:\`${LIVE_ESCROW}\``,
    `eip712:{name:\`AgentBVBinding\`,version:\`1\`,chainId:84532,verifyingContract:\`${LIVE_ESCROW}\`,primaryType:\`AgentBVBinding\`}`,
    `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
    `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
    `({className:\`card\`,"aria-labelledby":\`bvt-heading\`})`,
    ...PHRASES,
  ].join("\n")
  const padRetired = Math.max(0, retiredCount - 2)
  const padEscM1 = Math.max(0, escM1Count - 2)
  return [
    header,
    ...Array.from({ length: padRetired }, () => RETIRED_ESCROW),
    ...Array.from({ length: padEscM1 }, () => RETIRED_ESCROW_ESC_M1),
  ].join("\n")
}

function writeBundle(retiredCount) {
  const directory = tempDir()
  mkdirSync(join(directory, "assets"))
  writeFileSync(join(directory, "assets", "app.js"), bundleSource(retiredCount))
  return directory
}

function nodeEnv(extra) {
  const env = { ...process.env, ...extra }
  // Node prints a two-line stderr warning when both are set. The served-bundle
  // checks require exactly one "Verify failed" line.
  if (env.NO_COLOR && env.FORCE_COLOR) delete env.NO_COLOR
  return env
}

function runNode(script, args, env) {
  return spawnSync("node", ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, ...args], {
    cwd: process.cwd(),
    env: nodeEnv(env),
    encoding: "utf8",
  })
}

function runNodeAsync(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(
      "node",
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, ...args],
      {
        cwd: process.cwd(),
        env: nodeEnv(env),
      },
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("close", (status) => resolve({ status, stdout, stderr }))
  })
}

function encodedForms(value) {
  const standard = Buffer.from(value, "utf8").toString("base64")
  const urlSafe = standard.replaceAll("+", "-").replaceAll("/", "_")
  const hex = Buffer.from(value, "utf8").toString("hex")
  const labeled = [
    ["base64", standard],
    ["base64-without-padding", standard.replace(/=+$/, "")],
    ["base64url", urlSafe],
    ["base64url-without-padding", urlSafe.replace(/=+$/, "")],
    ["url", encodeURIComponent(value)],
    ["hex", hex],
    ["hex-uppercase", hex.toUpperCase()],
    ["json", JSON.stringify(value).slice(1, -1)],
  ]
  const seen = new Set([value])
  const unique = []
  for (const entry of labeled) {
    if (!entry[1] || seen.has(entry[1])) continue
    seen.add(entry[1])
    unique.push(entry)
  }
  return unique
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, "127.0.0.1", () => resolve(server))
  })
}

describe("guard-escrow-addresses", () => {
  const unknown = "0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"

  function mutateBundle(expected, mutator) {
    const directory = writeBundle(expected)
    const file = join(directory, "assets", "app.js")
    writeFileSync(file, mutator(readFileSync(file, "utf8")))
    return directory
  }

  it("accepts the configured book and a bundle whose retired count matches allowlisted sources", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const escM1 = allowlistedRetiredCount(RETIRED_ESCROW_ESC_M1)
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [])
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain(LIVE_ESCROW)
    expect(cli.stdout).toContain("SUPERSEDED.botAttestationEscrow is " + RETIRED_ESCROW)
    expect(cli.stdout).toContain("phase1-binding.base-sepolia.json")
    expect(cli.stdout).toContain("PINNED_RETIRED_ESCROWS")
    expect(expected).toBe(5)
    expect(escM1).toBe(10)
    expect(() => assertBundle(writeBundle(expected), expected)).not.toThrow()
  })

  it("accepts an ERC-8004 challenge verifyingContract pinned to the Identity Registry", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) =>
        `${text}\neip712:{name:\`Agent-BV Identity\`,version:\`1\`,chainId:84532,verifyingContract:\`${IDENTITY_REGISTRY}\`,primaryType:\`AgentBVChallenge\`}\n`,
    )
    expect(() => assertBundle(directory, expected)).not.toThrow()
  })

  it("fails when the bundle has one more retired occurrence than the allowlisted sources", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = writeBundle(expected + 1)
    expect(() => assertBundle(directory, expected)).toThrow(GuardError)
    expect(() => assertBundle(directory, expected)).toThrow(/time\(s\).*time\(s\)/)
  })

  it("fails when the bundle has one more ESC-M-1 occurrence than the allowlisted sources", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const escM1 = allowlistedRetiredCount(RETIRED_ESCROW_ESC_M1)
    const directory = mutateBundle(expected, (text) => `${text}\n${RETIRED_ESCROW_ESC_M1}\n`)
    expect(() => assertBundle(directory, expected, { [RETIRED_ESCROW_ESC_M1]: escM1 })).toThrow(GuardError)
    expect(() => assertBundle(directory, expected, { [RETIRED_ESCROW_ESC_M1]: escM1 })).toThrow(/time\(s\).*time\(s\)/)
  })

  it("fails when the bundle lists an unknown extra escrow in retiredEscrows", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nretiredEscrows:["${unknown}"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(GuardError)
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a minified retired-address array includes an unknown escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when PINNED_RETIRED_ESCROWS-shaped text lists an unknown escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nconst PINNED_RETIRED_ESCROWS = ["${unknown}"]\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retired-address array swaps a known retired escrow for an unknown one", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[\`${unknown}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
      ) + `\n${RETIRED_ESCROW}\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when the live escrow appears inside retiredEscrows", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${LIVE_ESCROW}\`]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/live escrow .* inside retiredEscrows/)
  })

  it("fails when bundle liveEscrow is not the live pin", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(`liveEscrow:\`${LIVE_ESCROW}\``, `liveEscrow:\`${unknown}\``),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/liveEscrow is .* not the live escrow/)
  })

  it("fails when bundle AgentBVBinding verifyingContract is not the live pin", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `eip712:{name:\`AgentBVBinding\`,version:\`1\`,chainId:84532,verifyingContract:\`${LIVE_ESCROW}\`,primaryType:\`AgentBVBinding\`}`,
        `eip712:{name:\`AgentBVBinding\`,version:\`1\`,chainId:84532,verifyingContract:\`${unknown}\`,primaryType:\`AgentBVBinding\`}`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/AgentBVBinding verifyingContract is .* not the live escrow/)
  })

  it("fails when the bundle has no liveEscrow pin", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => text.replace(`liveEscrow:\`${LIVE_ESCROW}\``, "liveEscrow:missing"))
    expect(() => assertBundle(directory, expected)).toThrow(/has no liveEscrow address equal to the live pin/)
  })

  it("fails when the bundle does not contain the live escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => text.replaceAll(LIVE_ESCROW, unknown))
    expect(() => assertBundle(directory, expected)).toThrow(/does not contain the live escrow/)
  })

  it("fails when a JSON-quoted retiredEscrows key lists an unknown escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\n"retiredEscrows":["${unknown}"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a JSON.parse string lists an unknown retiredEscrows address", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nJSON.parse('{"retiredEscrows":["${unknown}"]}')\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a 0X-prefixed unknown address appears in retiredEscrows", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const prefixed = `0X${unknown.slice(2)}`
    const directory = mutateBundle(expected, (text) => `${text}\nretiredEscrows:["${prefixed}"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a nested bracket in retiredEscrows hides an unknown escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nretiredEscrows:[a[0],"${unknown}"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when the bundle has no plain retiredEscrows:[ array", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `${RETIRED_ESCROW}\n${RETIRED_ESCROW_ESC_M1}`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/no plain retiredEscrows:\[ array/)
  })

  it("fails when the configured escrow is not the live address", () => {
    expect(() =>
      assertConfiguredEscrow(
        { botAttestationEscrow: "0x0000000000000000000000000000000000000001" },
        { botAttestationEscrow: LIVE_ESCROW },
        { botAttestationEscrow: RETIRED_ESCROW },
      ),
    ).toThrow(/not the live escrow/)
  })

  it("fails when phase1-binding liveEscrow is not the live pin", () => {
    expect(() => assertPhase1Binding(phase1Book({ liveEscrow: unknown }))).toThrow(GuardError)
    expect(() => assertPhase1Binding(phase1Book({ liveEscrow: unknown }))).toThrow(/liveEscrow must be the live escrow/)
  })

  it("fails when phase1-binding eip712.verifyingContract is not the live pin", () => {
    expect(() => assertPhase1Binding(phase1Book({ eip712: { verifyingContract: unknown } }))).toThrow(
      /verifyingContract must be the live escrow/,
    )
  })

  it("fails when phase1-binding eip712.verifyingContract is missing or null", () => {
    expect(() => assertPhase1Binding(phase1Book({ eip712: { verifyingContract: null } }))).toThrow(
      /verifyingContract must be the live escrow/,
    )
    const missing = phase1Book()
    delete missing.eip712.verifyingContract
    expect(() => assertPhase1Binding(missing)).toThrow(/verifyingContract must be the live escrow/)
    const noDomain = phase1Book()
    delete noDomain.eip712
    expect(() => assertPhase1Binding(noDomain)).toThrow(/verifyingContract must be the live escrow/)
  })

  it("fails when phase1-binding retiredEscrows length is not 2", () => {
    expect(() =>
      assertPhase1Binding(phase1Book({ retiredEscrows: [RETIRED_ESCROW, RETIRED_ESCROW_ESC_M1, unknown] })),
    ).toThrow(/exactly the two retired escrows/)
  })

  it("fails when phase1-binding retiredEscrows includes the live escrow", () => {
    expect(() =>
      assertPhase1Binding(phase1Book({ retiredEscrows: [LIVE_ESCROW, RETIRED_ESCROW_ESC_M1] })),
    ).toThrow(/must not include the live escrow/)
  })

  it("fails when phase1-binding retiredEscrows contains duplicates", () => {
    expect(() => assertPhase1Binding(phase1Book({ retiredEscrows: [RETIRED_ESCROW, RETIRED_ESCROW] }))).toThrow(
      /duplicates/,
    )
  })

  it("fails when phase1-binding chainId is not Base Sepolia", () => {
    expect(() => assertPhase1Binding(phase1Book({ chainId: 1 }))).toThrow(/84532/)
  })

  it("fails when phase1-binding is not test-only Base Sepolia phase 1", () => {
    expect(() => assertPhase1Binding(phase1Book({ mainnet: true }))).toThrow(/test-only/)
    expect(() => assertPhase1Binding(phase1Book({ testOnly: false }))).toThrow(/test-only/)
    expect(() => assertPhase1Binding(phase1Book({ phase: 2 }))).toThrow(/test-only/)
  })

  it("fails when a retired escrow appears outside retiredEscrows in phase1-binding", () => {
    const book = phase1Book({ notes: RETIRED_ESCROW })
    expect(() => phase1BindingOccurrences(RETIRED_ESCROW, book)).toThrow(/appears at/)
  })

  it("fails when a regex class hides an unknown address in an appended retiredEscrows array", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nretiredEscrows:[/[\\]]/.source&&"${unknown}"]\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a regex class hides an unknown address in the real retiredEscrows array", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,/[\\]]/.source&&\`${unknown}\`]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a quote inside a regex sits in a retiredEscrows array", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nretiredEscrows:[/"/.source&&"${unknown}"]\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a retiredEscrows array is unclosed", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nretiredEscrows:["${unknown}"`)
    expect(() => assertBundle(directory, expected)).toThrow(/unclosed or unparseable/)
  })

  it("fails when retiredEscrows is a nested array of an unknown address", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nretiredEscrows:[["${unknown}"]]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a minified retired-address array hides an unknown in a nested index", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,[\`${unknown}\`][0]]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a template interpolation hides an unknown in retiredEscrows", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `retiredEscrows:[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        "retiredEscrows:[`"+RETIRED_ESCROW+"`,`"+RETIRED_ESCROW_ESC_M1+"`,`${'"+unknown+"'}`]",
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a retired-address array is extended with concat", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`].concat([\`${unknown}\`])`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/followed by a method or property expression/)
  })

  it("fails when retiredEscrows is bound to a variable instead of a literal array", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nconst zz=["${unknown}"];retiredEscrows:zz\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/is not a literal array/)
  })

  it("fails when a computed retiredEscrows key lists an unknown escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\n["retiredEscrows"]:["${unknown}"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when escaped JSON in a plain string lists an unknown retiredEscrows address", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nconst hidden = "{\\"retiredEscrows\\":[\\"${unknown}\\"]}"\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when the minified PINNED_ESCROW next to a retired-address array is swapped", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nMM=\`${unknown}\`,NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]\n${RETIRED_ESCROW}\n${RETIRED_ESCROW_ESC_M1}\n`,
    )
    expect(() => assertBundle(directory, expected + 1, { [RETIRED_ESCROW_ESC_M1]: allowlistedRetiredCount(RETIRED_ESCROW_ESC_M1) + 1 })).toThrow(
      /minified PINNED_ESCROW is .* not the live escrow/,
    )
  })

  it("fails when the bundle has no AgentBVBinding verifyingContract pin", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `eip712:{name:\`AgentBVBinding\`,version:\`1\`,chainId:84532,verifyingContract:\`${LIVE_ESCROW}\`,primaryType:\`AgentBVBinding\`}`,
        `eip712:{name:\`AgentBVBinding\`,version:\`1\`,chainId:84532,primaryType:\`AgentBVBinding\`}`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/has no AgentBVBinding verifyingContract equal to the live pin/)
  })

  it("fails when an escrow call target is not the live pin", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nescrow:\`${unknown}\`\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/escrow call target is .* not the live escrow/)
  })

  it("fails when an ERC-8004 challenge verifyingContract is not the Identity Registry", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) =>
        `${text}\neip712:{name:\`Agent-BV Identity\`,version:\`1\`,chainId:84532,verifyingContract:\`${unknown}\`,primaryType:\`AgentBVChallenge\`}\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/ERC-8004 challenge verifyingContract is .* not the Identity Registry/)
  })

  it("fails when only an escaped JSON.parse string lists an unknown retiredEscrows address", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nJSON.parse("{\\"retiredEscrows\\":[\\"${unknown}\\"]}")\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("accepts a JSON.parse config blob that also names the Identity Registry", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const escM1 = allowlistedRetiredCount(RETIRED_ESCROW_ESC_M1)
    const blob =
      `{"identityRegistry":"${IDENTITY_REGISTRY}","liveEscrow":"${LIVE_ESCROW}","retiredEscrows":["${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}"]}`
    const directory = mutateBundle(expected, (text) => `${text}\nJSON.parse('${blob}')\n`)
    expect(() => assertBundle(directory, expected + 1, { [RETIRED_ESCROW_ESC_M1]: escM1 + 1 })).not.toThrow()
  })

  it("fails when a retiredEscrows address has extra trailing hex", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nretiredEscrows:["${unknown}ffff"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when PINNED_RETIRED_ESCROWS in constants.ts lists an unknown escrow", () => {
    const source = readFileSync(new URL("../src/binding/constants.ts", import.meta.url), "utf8")
    const mutated = source.replace(
      /const PINNED_RETIRED_ESCROWS = \[[\s\S]*?\] as const/,
      `const PINNED_RETIRED_ESCROWS = ["${RETIRED_ESCROW}", "${RETIRED_ESCROW_ESC_M1}", "${unknown}"] as const`,
    )
    expect(() => assertConstantsRetiredSource(mutated)).toThrow(/PINNED_RETIRED_ESCROWS contains unknown escrow/)
  })

  it("fails when PINNED_RETIRED_ESCROWS in constants.ts lists the live escrow", () => {
    const source = readFileSync(new URL("../src/binding/constants.ts", import.meta.url), "utf8")
    const mutated = source.replace(
      /const PINNED_RETIRED_ESCROWS = \[[\s\S]*?\] as const/,
      `const PINNED_RETIRED_ESCROWS = ["${RETIRED_ESCROW}", "${LIVE_ESCROW}"] as const`,
    )
    expect(() => assertConstantsRetiredSource(mutated)).toThrow(/lists the live escrow inside PINNED_RETIRED_ESCROWS/)
  })

  it("fails when a minified retired-address array starts with a number before retired and unknown addresses", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[0,"${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}","${unknown}"]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a minified retired-address array starts with an identifier before retired and unknown addresses", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[a,"${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}","${unknown}"]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a minified retired-address array starts with a comment before retired and unknown addresses", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[/*x*/"${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}","${unknown}"]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a minified retired-address array starts with a hole before retired and unknown addresses", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[,"${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}","${unknown}"]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when an unquoted liveEscrow pin has trailing hex", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(`liveEscrow:\`${LIVE_ESCROW}\``, `liveEscrow:${LIVE_ESCROW}ffff`),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/has no liveEscrow address equal to the live pin/)
  })

  it("fails when phase1-binding identityRegistry is missing or is not the Identity Registry", () => {
    expect(() => assertPhase1Binding(phase1Book({ identityRegistry: unknown }))).toThrow(
      /identityRegistry must be the Identity Registry/,
    )
    const missing = phase1Book()
    delete missing.identityRegistry
    expect(() => assertPhase1Binding(missing)).toThrow(/identityRegistry must be the Identity Registry/)
  })

  it("fails when the phase1-binding file is missing or malformed", () => {
    expect(() => loadPhase1Binding(join(tempDir(), "missing-phase1-binding.json"))).toThrow(
      /could not be read or parsed/,
    )
    const malformed = join(tempDir(), "malformed-phase1-binding.json")
    writeFileSync(malformed, "{")
    expect(() => loadPhase1Binding(malformed)).toThrow(/could not be read or parsed/)
  })

  it("prints the guard message when the CLI is given a test-only --phase1-binding path", () => {
    const bad = join(tempDir(), "phase1-binding.base-sepolia.json")
    writeFileSync(bad, JSON.stringify(phase1Book({ liveEscrow: unknown })))
    const cli = runNode("scripts/guard-escrow-addresses.mjs", ["--phase1-binding", bad])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/Escrow address guard failed: phase1-binding liveEscrow must be the live escrow/)
    expect(cli.stderr).not.toMatch(/^\s*at /m)
  })

  it("prints the guard message when the CLI --phase1-binding path is missing or malformed", () => {
    const missing = runNode("scripts/guard-escrow-addresses.mjs", ["--phase1-binding", join(tempDir(), "no-such.json")])
    expect(missing.status).toBe(1)
    expect(missing.stderr).toMatch(/Escrow address guard failed: phase1-binding could not be read or parsed/)
    const malformed = join(tempDir(), "malformed-phase1-binding.json")
    writeFileSync(malformed, "{")
    const cli = runNode("scripts/guard-escrow-addresses.mjs", ["--phase1-binding", malformed])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/Escrow address guard failed: phase1-binding could not be read or parsed/)
  })

  it("ignores AGENT_BV_PHASE1_BINDING so it cannot swap the Identity Registry pin", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = writeBundle(expected)
    const bad = join(tempDir(), "phase1-binding.base-sepolia.json")
    writeFileSync(bad, JSON.stringify(phase1Book({ identityRegistry: unknown })))
    const env = { AGENT_BV_PHASE1_BINDING: bad, VITEST: "", VITEST_WORKER_ID: "", VITEST_POOL_ID: "" }
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory], env)
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain(`retired escrow count ${expected} matches the allowlisted sources.`)
  })

  it("rejects --phase1-binding when the process is not the test runner", () => {
    const bad = join(tempDir(), "phase1-binding.base-sepolia.json")
    writeFileSync(bad, JSON.stringify(phase1Book({ identityRegistry: unknown })))
    const env = { VITEST: "", VITEST_WORKER_ID: "", VITEST_POOL_ID: "" }
    const cli = runNode("scripts/guard-escrow-addresses.mjs", ["--phase1-binding", bad], env)
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/Escrow address guard failed: the --phase1-binding flag is test-only/)
  })

  it("fails when a comment sits between the retiredEscrows key and the colon", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nvar q1={retiredEscrows/**/:["${unknown}"]}\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when the retiredEscrows key is unicode-escaped", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nvar q2={retiredEscrow\\u0073:["${unknown}"]}\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows is used as an object shorthand property", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar retiredEscrows=["${unknown}"];var q3={retiredEscrows}\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/non-literal form/)
  })

  it("fails when retiredEscrows is mutated with push", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nEM.retiredEscrows.push("${unknown}")\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when retiredEscrows is assigned later", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nvar q4={};q4.retiredEscrows=["${unknown}"]\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a JSON.parse string uses a unicode-escaped retiredEscrows key", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar q11=JSON.parse('{"retiredEscrow\\\\u0073":["${unknown}"]}')\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a minified retired-address array starts with an expression before retired and unknown addresses", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[void 0||\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when an extra declarator sits between a swapped minified live pin and the retired list", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `MM=\`${unknown}\`,ZZ=1,NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/minified PINNED_ESCROW is .* not the live escrow/)
  })

  it("accepts a harmless prose string that mentions retiredEscrows", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar m1="see retiredEscrows: [list] in the docs"\nvar m2="retiredEscrows: none"\nlet e=FM(EM.retiredEscrows),t=FM(NM);var BM=FM(EM.retiredEscrows)\n`,
    )
    expect(() => assertBundle(directory, expected)).not.toThrow()
  })

  it("still refuses a retiredEscrows variable binding so the N9d hole stays closed", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nvar q10={retiredEscrows:BM}\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/is not a literal array/)
  })

  it("fails when a planted PINNED_ESCROW literal is not the live escrow", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nconst PINNED_ESCROW = "${unknown}"\n`)
    expect(() => assertBundle(directory, expected)).toThrow(/PINNED_ESCROW is .* not the live escrow/)
  })

  it("fails with a clean guard error when the phase1-binding file is JSON null", () => {
    const empty = join(tempDir(), "null-phase1-binding.json")
    writeFileSync(empty, "null")
    expect(() => loadPhase1Binding(empty)).toThrow(/could not be read or parsed: not an object/)
    const cli = runNode("scripts/guard-escrow-addresses.mjs", ["--phase1-binding", empty])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/Escrow address guard failed: phase1-binding could not be read or parsed: not an object/)
    expect(cli.stderr).not.toMatch(/TypeError/)
    expect(cli.stderr).not.toMatch(/^\s*at /m)
  })

  it("fails when a verifyingContract address has no binding or challenge context", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\nvar dd={name:"Other",verifyingContract:"${unknown}"}\n`)
    expect(() => assertBundle(directory, expected)).toThrow(
      /verifyingContract is .* which is not the live escrow or the Identity Registry/,
    )
  })

  it("fails when a retiredEscrows array sits after a regex that contains a quote", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nr=/'/;o={retiredEscrows:["${unknown}"]};s='y';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a character-class regex that contains quotes", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nr=/["']/g;o={retiredEscrows:[\`${unknown}\`]};s="y";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array is built inside a template interpolation", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nt=\`\${JSON.stringify({retiredEscrows:["${unknown}"]})}\`\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows.push sits after a regex that contains a quote", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nr=/'/;c.retiredEscrows.push("${unknown}");s='y'\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex (D1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar rq=/"/;var k1={retiredEscrows:["${unknown}"]};var e1="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a single-quoted retiredEscrows array sits after a slash-quoted regex (D1b)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar rq2=/'/;var k1b={retiredEscrows:['${unknown}']};var e1b='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows identifier sits after a slash-quoted regex (D2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar zz=["${unknown}"];var rq=/"/;var k2={retiredEscrows:zz};var e2="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when retiredEscrows.push of a template identifier sits after a slash-quoted regex (D3)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar zz2=\`${unknown}\`;var rq=/"/;EM.retiredEscrows.push(zz2);var e3="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after if(1) (A1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a unary-minus slash-quoted regex (A2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar z9=-/"/.lastIndex;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after a block (A3)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\n{}/"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after do (A4)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\ndo/"/.test("");while(0);var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a single-quoted retiredEscrows array sits after a slash-quoted regex after if(1) (A5)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/'/.test('');var k9={retiredEscrows:['${unknown}']};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows.push sits after a slash-quoted regex after if(1) (A6)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar zz2=\`${unknown}\`;if(1)/"/.test("");EM.retiredEscrows.push(zz2);var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when retiredEscrows is assigned after a slash-quoted regex after if(1) (A6b)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/"/.test("");EM.retiredEscrows=["${unknown}"];var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows identifier sits after a slash-quoted regex after if(1) (A7)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar zz9=["${unknown}"];if(1)/"/.test("");var k9={retiredEscrows:zz9};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after while(0) (A9)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nwhile(0)/"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a tilde slash-quoted regex (A10)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar z9=~/"/.lastIndex;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after if(1).test(1) (V1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/"/.test(1);var k1={retiredEscrows:["${unknown}"]};var e1="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after function qf9 (V2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nfunction qf9(){}/"/;var k1={retiredEscrows:["${unknown}"]};var e1="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows identifier sits after a slash-quoted regex after if(1).test(1) (V6)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qy9=["${unknown}"];if(1)/"/.test(1);var k2={retiredEscrows:qy9};var e2="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when retiredEscrows.push sits after a slash-quoted regex after if(1).test(1) (V7)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qz9=\`${unknown}\`;if(1)/"/.test(1);EM.retiredEscrows.push(qz9);var e3="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after if(a) (BSA_if)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(a)/"/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after while(1) (BSA_while)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nwhile(1)/"/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a slash-quoted regex after do{}while(1) (BSA_do)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\ndo{}while(1)/"/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows identifier sits after a slash-quoted regex using qzz9 (D2v)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qzz9=["${unknown}"];var rq=/"/;var k2={retiredEscrows:qzz9};var e2="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after if(1) (E1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/\\"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a dot-quoted regex after if(1) (E2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an equals-quoted regex after if(1) (E3)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/="/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a comma-quoted regex after if(1) (E4)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/,"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a colon-quoted regex after if(1) (E5)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/:"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a bang-quoted regex after if(1) (E6)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/!"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after a block (E7)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\n{}/\\"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after function qf7 (E8)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nfunction qf7(){}/\\"/;var k1={retiredEscrows:["${unknown}"]};var e1="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after while(1) (E9)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nwhile(1)/\\"/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a unary-minus backslash-quoted regex (E10)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar z9=-/\\"/.lastIndex;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after do (E11)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\ndo/\\"/.test("");while(0);var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after if(a) (E12)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(a)/\\"/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows.push sits after a backslash-quoted regex after if(1) (E13)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qz7=\`${unknown}\`;if(1)/\\"/.test("");EM.retiredEscrows.push(qz7);var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when retiredEscrows is assigned after a backslash-quoted regex after if(1).test (E14)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/\\"/.test("");EM.retiredEscrows=["${unknown}"];var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows identifier sits after a backslash-quoted regex after if(1) (E15)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qy7=["${unknown}"];if(1)/\\"/.test("");var k9={retiredEscrows:qy7};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a retiredEscrows array sits after a caret-quoted regex after if(1) (P_caret)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/^"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a pipe-quoted regex after if(1) (P_pipe)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/|"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an amp-quoted regex after if(1) (P_amp)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/&"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a percent-quoted regex after if(1) (P_pct)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/%"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a less-than-quoted regex after if(1) (P_lt)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/<"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a greater-than-quoted regex after if(1) (P_gt)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/>"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a tilde-quoted regex after if(1) (P_tilde)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/~"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a double-backslash-quoted regex after if(1) (P_esc2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/\\\\"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex with a space before test (S5)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/\\"/ .test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a spaced backslash-quoted regex after if(1) (S8)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/ \\"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an identifier-dot-quoted regex after if(1) (X1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backslash-quoted regex after an identifier after if(1) (X2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a\\"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a comma-quoted regex after an identifier after if(1) (X3)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a,"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an equals-quoted regex after an identifier after if(1) (X4)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a="/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a bang-quoted regex after an identifier after if(1) (X5)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a!"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an identifier-dot-quoted regex after a block (X6)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\n{}/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an identifier-dot-quoted regex after function qf8 (X7)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nfunction qf8(){}/a."/;var k1={retiredEscrows:["${unknown}"]};var e1="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an identifier-dot-quoted regex after while(1) (X8)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nwhile(1)/a."/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a unary-minus identifier-dot-quoted regex (X9)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar z9=-/a."/.lastIndex;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an identifier-dot-quoted regex after do (X10)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\ndo/a."/.test("");while(0);var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an identifier-dot-quoted regex after if(a) (X11)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(a)/a."/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows.push sits after an identifier-dot-quoted regex after if(1) (X12)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qz8=\`${unknown}\`;if(1)/a."/.test("");EM.retiredEscrows.push(qz8);var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when retiredEscrows is assigned after an identifier-dot-quoted regex after if(1) (X13)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a."/.test("");EM.retiredEscrows=["${unknown}"];var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows identifier sits after an identifier-dot-quoted regex after if(1) (X14)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qy8=["${unknown}"];if(1)/a."/.test("");var k9={retiredEscrows:qy8};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a single-quoted retiredEscrows array sits after an identifier-dot-quoted regex after if(1) (X15)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.'/.test('');var k9={retiredEscrows:['${unknown}']};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a backtick-quoted regex after an identifier after if(1) (X16)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.\`/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after an underscore-dot-quoted regex after if(1) (X17)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/_."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a dollar-dot-quoted regex after if(1) (X18)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/$."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a q-dot-quoted regex after if(1) (X19)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/q."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a double-backslash-quoted regex after an identifier after if(1) (X20)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a\\\\"/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a character-class identifier-quoted regex after if(1) (X21)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a[."]/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after a closing-class identifier-quoted regex after if(1) (X22)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a]."/;var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after real division by a string after ) and a string holding /g (Y1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after real division by an array after ) and a string holding /g (Y2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar q9=(4)/[2];var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after real division by a string after } and a string holding /g (Y3)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar q9={}/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a double-quoted retiredEscrows array sits after an identifier divided by a quote string (Y4 double)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar b9=2;var q9=b9/"'";var k9={retiredEscrows:["${unknown}"]};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a single-quoted retiredEscrows array sits after an identifier divided by a quote string (Y4x single)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar b9=2;var q9=b9/"'";var k9={retiredEscrows:['${unknown}']};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows identifier sits after real division by a string after ) (Y5)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qy5=["${unknown}"];var q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:qy5};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when retiredEscrows.push sits after real division by a string after ) (Y6)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows identifier bound to a single-quoted array sits after an identifier divided by a quote string (Y7)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar b9=2;var q9=b9/"'";var qy7=['${unknown}'];var k9={retiredEscrows:qy7};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a retiredEscrows identifier bound to a double-quoted array sits after an identifier divided by a quote string (Y7x)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar b9=2;var q9=b9/"'";var qy7=["${unknown}"];var k9={retiredEscrows:qy7};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a retiredEscrows array sits after two chained identifier-quoted regexes (W3)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after two chained identifier-quoted regexes with test calls (NEW_TWO_X)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows.push sits after two chained identifier-quoted regexes (NEW_TWO_X_push)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/assignment or method call/)
  })

  it("fails when a retiredEscrows identifier sits after two chained identifier-quoted regexes (NEW_TWO_X_ident)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar qzz9=["${unknown}"];if(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:qzz9};var e9="";var e8='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/not a literal array/)
  })

  it("fails when a retiredEscrows array sits after two chained character-class quoted regexes (NEW_TWO_X21)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a[.']/;if(1)/a[."]/;var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after chained single-quote and backtick identifier regexes (NEW_TWO_X_tick)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.'/.test('');if(1)/a.\`/.test(\`\`);var k9={retiredEscrows:["${unknown}"]};var e9=\`\`;var e8='';\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a retiredEscrows array sits after three chained identifier-quoted regexes (NEW_THREE_X)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a.\`/.test(\`\`);if(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';var e7=\`\`;\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when an appended array mixes a number with retired addresses and an unknown (Z0a)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/retired-address array must contain only quoted 0x-addresses/)
  })

  it("fails when an array mixing a number with retired addresses sits after an identifier-quoted regex (Z1a)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nif(1)/a."/.test("");var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/retired-address array must contain only quoted 0x-addresses/)
  })

  it("fails when an array mixing a number with retired addresses sits after real division by a string (Z2a)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar q9=(4)/"2";var s9="x/g,";var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/retired-address array must contain only quoted 0x-addresses/)
  })

  it("fails when an array mixing a number with retired addresses replaces one padded R0 and R1 (exec_Z0 control)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => {
      const r0 = `\n${RETIRED_ESCROW}\n`
      const r1 = `\n${RETIRED_ESCROW_ESC_M1}\n`
      if (!text.includes(r0) || !text.includes(r1)) throw new Error("padding anchors")
      const swapped = text.replace(r0, "\nThe previous escrow R0 is retired\n").replace(r1, "\nunlike the retired escrow R1 whose\n")
      return `${swapped}\nvar NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];\n`
    })
    expect(() => assertBundle(directory, expected)).toThrow(/retired-address array must contain only quoted 0x-addresses/)
  })

  it("fails when an array mixing a number with retired addresses replaces one padded R0 and R1 after an identifier-quoted regex (exec_Z1)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => {
      const r0 = `\n${RETIRED_ESCROW}\n`
      const r1 = `\n${RETIRED_ESCROW_ESC_M1}\n`
      if (!text.includes(r0) || !text.includes(r1)) throw new Error("padding anchors")
      const swapped = text.replace(r0, "\nThe previous escrow R0 is retired\n").replace(r1, "\nunlike the retired escrow R1 whose\n")
      return `${swapped}\nif(1)/a."/.test("");var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";\n`
    })
    expect(() => assertBundle(directory, expected)).toThrow(/retired-address array must contain only quoted 0x-addresses/)
  })

  it("fails when an array mixing a number with retired addresses replaces one padded R0 and R1 after real division by a string (exec_Z2)", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => {
      const r0 = `\n${RETIRED_ESCROW}\n`
      const r1 = `\n${RETIRED_ESCROW_ESC_M1}\n`
      if (!text.includes(r0) || !text.includes(r1)) throw new Error("padding anchors")
      const swapped = text.replace(r0, "\nThe previous escrow R0 is retired\n").replace(r1, "\nunlike the retired escrow R1 whose\n")
      return `${swapped}\nvar q9=(4)/"2";var s9="x/g,";var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";\n`
    })
    expect(() => assertBundle(directory, expected)).toThrow(/retired-address array must contain only quoted 0x-addresses/)
  })

  // R8: exact BSA F1 and QA I7 payloads, appended on a new line like the
  // harness (live JS, newline, payload). The *_exec_Z* and H7 payloads also
  // swap the padded R0 and R1 for prose first, like the harness prose swap.
  const swapPaddedRetired = (text) => {
    const r0 = `\n${RETIRED_ESCROW}\n`
    const r1 = `\n${RETIRED_ESCROW_ESC_M1}\n`
    if (!text.includes(r0) || !text.includes(r1)) throw new Error("padding anchors")
    return text.replace(r0, "\nThe previous escrow R0 is retired\n").replace(r1, "\nunlike the retired escrow R1 whose\n")
  }
  const r8FailOpenPlants = [
    ["ADV_Kget_Y1", "BSA", `var o9={get "a"(){return 1}};\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["ADV_Kget_Y6", "BSA", `var o9={get "a"(){return 1}};\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";`, /assignment or method call/, false],
    ["ADV_Kget_W3", "BSA", `var o9={get "a"(){return 1}};\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["ADV_Kget_NEW_TWO_X", "BSA", `var o9={get "a"(){return 1}};\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';`, /unknown escrow/, false],
    ["ADV_Kget_NEW_TWO_X_push", "BSA", `var o9={get "a"(){return 1}};\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';`, /assignment or method call/, false],
    ["ADV_Kget_exec_Z1", "BSA", `var o9={get "a"(){return 1}};\nif(1)/a."/.test("");var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";`, /retired-address array must contain only quoted 0x-addresses/, true],
    ["ADV_Kget_exec_Z2", "BSA", `var o9={get "a"(){return 1}};\nvar q9=(4)/"2";var s9="x/g,";var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";`, /retired-address array must contain only quoted 0x-addresses/, true],
    ["ADV_Kset_Y1", "BSA", `var o7={set "s"(v){}};\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["ADV_Kset_Y6", "BSA", `var o7={set "s"(v){}};\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";`, /assignment or method call/, false],
    ["ADV_Kset_W3", "BSA", `var o7={set "s"(v){}};\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["ADV_Kset_NEW_TWO_X", "BSA", `var o7={set "s"(v){}};\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';`, /unknown escrow/, false],
    ["ADV_Kset_NEW_TWO_X_push", "BSA", `var o7={set "s"(v){}};\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';`, /assignment or method call/, false],
    ["ADV_Kasync_Y1", "BSA", `var o8={async "f"(){return 1}};\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["ADV_Kasync_Y6", "BSA", `var o8={async "f"(){return 1}};\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";`, /assignment or method call/, false],
    ["ADV_Kasync_W3", "BSA", `var o8={async "f"(){return 1}};\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["ADV_Kasync_NEW_TWO_X", "BSA", `var o8={async "f"(){return 1}};\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';`, /unknown escrow/, false],
    ["ADV_Kasync_NEW_TWO_X_push", "BSA", `var o8={async "f"(){return 1}};\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';`, /assignment or method call/, false],
    ["ADV_Kstatic_Y1", "BSA", `class Q8{static "m"(){return 1}};\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["ADV_Kstatic_Y6", "BSA", `class Q8{static "m"(){return 1}};\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";`, /assignment or method call/, false],
    ["ADV_Kstatic_W3", "BSA", `class Q8{static "m"(){return 1}};\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["ADV_Kstatic_NEW_TWO_X", "BSA", `class Q8{static "m"(){return 1}};\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';`, /unknown escrow/, false],
    ["ADV_Kstatic_NEW_TWO_X_push", "BSA", `class Q8{static "m"(){return 1}};\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';`, /assignment or method call/, false],
    ["ADV_Kextends_Y1", "BSA", `class Q9 extends /'/.constructor{};\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["ADV_Kextends_Y6", "BSA", `class Q9 extends /'/.constructor{};\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";`, /assignment or method call/, false],
    ["ADV_Kextends_W3", "BSA", `class Q9 extends /'/.constructor{};\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["ADV_Kextends_NEW_TWO_X", "BSA", `class Q9 extends /'/.constructor{};\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';`, /unknown escrow/, false],
    ["ADV_Kextends_NEW_TWO_X_push", "BSA", `class Q9 extends /'/.constructor{};\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';`, /assignment or method call/, false],
    ["ADV_Kextends_exec_Z1", "BSA", `class Q9 extends /'/.constructor{};\nif(1)/a."/.test("");var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";`, /retired-address array must contain only quoted 0x-addresses/, true],
    ["ADV_Kextends_exec_Z2", "BSA", `class Q9 extends /'/.constructor{};\nvar q9=(4)/"2";var s9="x/g,";var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";`, /retired-address array must contain only quoted 0x-addresses/, true],
    ["ADV_Kasexp_Y1", "BSA", `var zq9=1;export {zq9 as "zq9s"};\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["ADV_Kasexp_Y6", "BSA", `var zq9=1;export {zq9 as "zq9s"};\nvar qz6=\`${unknown}\`;var q9=(4)/"2";var s9="x/g,";EM.retiredEscrows.push(qz6);var e9="";`, /assignment or method call/, false],
    ["ADV_Kasexp_W3", "BSA", `var zq9=1;export {zq9 as "zq9s"};\nif(1)/a.'/;if(1)/a."/;var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["ADV_Kasexp_NEW_TWO_X", "BSA", `var zq9=1;export {zq9 as "zq9s"};\nif(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";var e8='';`, /unknown escrow/, false],
    ["ADV_Kasexp_NEW_TWO_X_push", "BSA", `var zq9=1;export {zq9 as "zq9s"};\nif(1)/a.'/.test('');if(1)/a."/.test("");EM.retiredEscrows.push("${unknown}");var e9="";var e8='';`, /assignment or method call/, false],
    ["ADV_tmpl_TWO_X", "BSA", `var t9=\`\${(()=>{if(1)/a.'/.test('');if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};globalThis.__k9=k9;var e9="";var e8='';return 1})()}\`;`, /unknown escrow/, false],
    ["H1", "QA I7", `if(1)"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["H2", "QA I7", `while(0)"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["H3", "QA I7", `var qh3=["${unknown}"];if(1)"a,";var k9={retiredEscrows:qh3};var e9="";`, /not a literal array/, false],
    ["H4", "QA I7", `var qh4=\`${unknown}\`;if(1)"a,";EM.retiredEscrows.push(qh4);var e9="";`, /assignment or method call/, false],
    ["H5", "QA I7", `export default"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["H6", "QA I7", `if(1)'a,';var k9={retiredEscrows:['${unknown}']};var e9='';`, /unknown escrow/, false],
    ["H7", "QA I7", `if(1)"a,";var NQ9=[1,\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`,\`${unknown}\`];var e9="";`, /retired-address array must contain only quoted 0x-addresses/, true],
    ["H10", "QA I7", `var t9=\`\${(4)/"2"}\`;var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["QA_tmpl_div", "QA I7", `var t9=\`x\${(4)/"2"}y\`;var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["QA_tmpl_nested", "QA I7", `var t9=\`\${\`\${(4)/"2"}\`}\`;var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
    ["QA_for", "QA I7", `for(;;)"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/, false],
  ]
  for (const [id, source, payload, reason, swap] of r8FailOpenPlants) {
    it(`fails on the exact ${source} payload ${id} (a quote or slash reading the walker used to drop)`, () => {
      const expected = allowlistedRetiredCount(RETIRED_ESCROW)
      const directory = mutateBundle(expected, (text) => `${swap ? swapPaddedRetired(text) : text}\n${payload}\n`)
      expect(() => assertBundle(directory, expected)).toThrow(reason)
    })
  }

  const r8RefusedControls = [
    ["H8", `if(1)"a,";if(1)/a."/.test("");var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
    ["H11", `{}"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
    ["H12", `do"a,";while(0);var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
    ["QA_else", `if(0);else"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
    ["QA_void", `void"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
    ["QA_typeof", `typeof"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
    ["QA_throw", `throw"a,";var k9={retiredEscrows:["${unknown}"]};var e9="";`, /unknown escrow/],
  ]
  for (const [id, payload, reason] of r8RefusedControls) {
    it(`still fails on the exact QA I7 payload ${id} (control)`, () => {
      const expected = allowlistedRetiredCount(RETIRED_ESCROW)
      const directory = mutateBundle(expected, (text) => `${text}\n${payload}\n`)
      expect(() => assertBundle(directory, expected)).toThrow(reason)
    })
  }

  const r8ValidQuotedNames = [
    ["ADV_Kget", `var o9={get "a"(){return 1}};`],
    ["ADV_Kset", `var o7={set "s"(v){}};`],
    ["ADV_Kasync", `var o8={async "f"(){return 1}};`],
    ["ADV_Kstatic", `class Q8{static "m"(){return 1}};`],
    ["ADV_Kextends", `class Q9 extends /'/.constructor{};`],
    ["ADV_Kasexp", `var zq9=1;export {zq9 as "zq9s"};`],
  ]
  for (const [id, payload] of r8ValidQuotedNames) {
    it(`accepts the exact BSA payload ${id} (valid JavaScript, no unknown escrow)`, () => {
      const expected = allowlistedRetiredCount(RETIRED_ESCROW)
      const directory = mutateBundle(expected, (text) => `${text}\n${payload}\n`)
      expect(() => assertBundle(directory, expected)).not.toThrow()
    })
  }

  it("fails when every reading is dropped and the default walk hides a retiredEscrows array behind an unclosed string", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nvar q8="a\nvar k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("accepts a bundle with an HTML page ahead of the JavaScript", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `<!doctype html>\n<html><head><script type="module" src="/app/assets/a.js"></script></head></html>\n${text}\n`,
    )
    expect(() => assertBundle(directory, expected)).not.toThrow()
  })

  it("fails on Y1 in a bundle with an HTML page ahead of it", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `<!doctype html>\n<html><head><script type="module" src="/app/assets/a.js"></script></head></html>\n${text}\nvar q9=(4)/"2";var s9="x/g,";var k9={retiredEscrows:["${unknown}"]};var e9="";\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when retiredEscrows is assigned inside a template interpolation", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nconst x=\`pre\${retiredEscrows=["${unknown}"]}post\`\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/non-literal form/)
  })

  it("fails when a labeled retiredEscrows array sits inside a template interpolation", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(
      expected,
      (text) => `${text}\nconst x=\`pre\${retiredEscrows:["${unknown}"]}post\`\n`,
    )
    expect(() => assertBundle(directory, expected)).toThrow(/unknown escrow/)
  })

  it("fails when a minified retired-address array starts with a computed member", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[a[0],"${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}","${unknown}"]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("fails when a minified retired-address array starts with a spread of an empty array", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) =>
      text.replace(
        `NM=[\`${RETIRED_ESCROW}\`,\`${RETIRED_ESCROW_ESC_M1}\`]`,
        `NM=[...[],"${RETIRED_ESCROW}","${RETIRED_ESCROW_ESC_M1}","${unknown}"]`,
      ),
    )
    expect(() => assertBundle(directory, expected)).toThrow(/only quoted 0x-addresses, commas and whitespace/)
  })

  it("counts unmasked interpolations in a template fixture", () => {
    const counts = countUnmaskedInterpolations("const x=`pre${1+2}mid${retiredEscrows}post`")
    expect(counts.total).toBe(2)
    expect(counts.unmasked).toBe(2)
  })

  // R9: address inventory. These payloads name retiredEscrows only by building
  // the property, so the key scan does not see it. The address token is the gate.
  const r9Payloads = [
    ["cat1", 'var kzz={["retired"+"Escrows"]:["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"]};'],
    ["cat2", 'var kzz={["retiredEscrow"+"s"]:["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"]};'],
    ["v_concat_sq", "var kzz={['retired'+'Escrows']:['0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e']};"],
    ["v_paren", 'var kzz={[("retired")+("Escrows")]:["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"]};'],
    ["v_tmpl_concat", 'var kzz={[`retired`+"Escrows"]:["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"]};'],
    ["v_join", 'var kzz={[["retired","Escrows"].join("")]:["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"]};'],
    ["v_var", 'var kk="retired"+"Escrows";var kzz={[kk]:["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"]};'],
    ["v_member", 'var kzz={};kzz["retired"+"Escrows"]=["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"];'],
    ["v_member_lit", 'var kzz={};kzz["retiredEscrows"]=["0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"];'],
  ]
  for (const [id, payload] of r9Payloads) {
    it(`fails closed on address inventory for computed-key payload ${id}`, () => {
      const expected = allowlistedRetiredCount(RETIRED_ESCROW)
      const directory = mutateBundle(expected, (text) => `${text}\n${payload}\n`)
      const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
      expect(cli.status, id).toBe(1)
      expect(cli.stderr, id).toMatch(
        new RegExp(`address inventory rejected ${unknown} at byte offset \\d+`),
      )
    })
  }

  it("does not inventory a 41+ hex run that merely contains the unknown address", () => {
    const body = unknown.slice(2)
    const prefixed = `0x${body}a`
    const embedded = `0xf${body}`
    expect(prefixed.slice(2)).toHaveLength(41)
    expect(embedded.slice(2).length).toBeGreaterThan(40)
    expect(collectAddressTokens(prefixed)).toEqual([])
    expect(collectAddressTokens(embedded)).toEqual([])
    expect(collectAddressTokens(`zz${unknown}`)).toEqual([])
    const withToken = `${prefixed}\n${unknown}`
    expect(collectAddressTokens(withToken).map((hit) => hit.token)).toEqual([unknown])

    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const clean = mutateBundle(expected, (text) => `${text}\n${prefixed}\n${embedded}\n`)
    expect(() => assertBundle(clean, expected)).not.toThrow()
    const flagged = mutateBundle(expected, (text) => `${text}\n${prefixed}\n${unknown}\n`)
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [flagged])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(new RegExp(`address inventory rejected ${unknown} at byte offset \\d+`))
  })

  it("fails closed on the unknown address in lowercase and in checksum case", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const lower = unknown.toLowerCase()
    for (const token of [lower, unknown]) {
      const directory = mutateBundle(expected, (text) => `${text}\n${token}\n`)
      const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
      expect(cli.status, token).toBe(1)
      expect(cli.stderr, token).toMatch(
        new RegExp(`address inventory rejected ${token} at byte offset \\d+`),
      )
    }
  })

  it("fails closed on a 0X prefix and on unicode or hex escapes of an unknown address", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const prefixed = `0X${unknown.slice(2)}`
    const unicode = `var bare="\\u0030\\u0078${unknown.slice(2)}";`
    const hexEsc = `var bare="\\x30\\x78${unknown.slice(2)}";`
    const ox = runNode(
      "scripts/guard-escrow-addresses.mjs",
      [mutateBundle(expected, (text) => `${text}\nvar bare=${JSON.stringify(prefixed)};\n`)],
    )
    expect(ox.status).toBe(1)
    expect(ox.stderr).toMatch(new RegExp(`address inventory rejected ${prefixed} at byte offset \\d+`))
    for (const payload of [unicode, hexEsc]) {
      const cli = runNode(
        "scripts/guard-escrow-addresses.mjs",
        [mutateBundle(expected, (text) => `${text}\n${payload}\n`)],
      )
      expect(cli.status, payload).toBe(1)
      expect(cli.stderr, payload).toMatch(
        new RegExp(`address inventory rejected ${unknown} at byte offset \\d+`),
      )
    }
  })

  it("does not inventory a long hex hash in an HTML prefix ahead of the JavaScript", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const stamp = "ec054d3d68ca63d5bc16d58bfc795eccbe39bc25"
    const longHash = "0x" + "cd".repeat(32)
    const html = `<!doctype html><meta name="agent-bv-build-commit" content="${stamp}"><p>${longHash}</p>\n`
    const directory = mutateBundle(expected, (text) => `${html}${text}`)
    expect(() => assertBundle(directory, expected)).not.toThrow()
    expect(collectAddressTokens(`é${unknown}`)[0].offset).toBe(Buffer.byteLength("é"))
  })

  it("pins the live escrow, Identity Registry, and retired allowlist in the address inventory", () => {
    const inventory = JSON.parse(
      readFileSync(new URL("../config/bundle-address-inventory.json", import.meta.url), "utf8"),
    )
    expect(inventory.comment).toBe(
      "Adding any address to the bundle requires a reviewed edit to this pinned set.",
    )
    expect(inventory.addresses).toHaveLength(33)
    for (const address of [LIVE_ESCROW, IDENTITY_REGISTRY, RETIRED_ESCROW, RETIRED_ESCROW_ESC_M1]) {
      expect(inventory.addresses).toContain(address.toLowerCase())
    }
  })

  const cleanDistJs = "dist/app/assets/index-Nv8xe7bk.js"
  it.skipIf(!existsSync(cleanDistJs))(
    "accepts the clean ec054d3 dist under the pinned address inventory",
    () => {
      const text = readFileSync(cleanDistJs, "utf8")
      const distinct = [...new Set(collectAddressTokens(text).map((hit) => normalizeAddress(hit.token)))].sort()
      const inventory = JSON.parse(
        readFileSync(new URL("../config/bundle-address-inventory.json", import.meta.url), "utf8"),
      )
      expect(distinct).toEqual([...inventory.addresses].sort())
      const cli = runNode("scripts/guard-escrow-addresses.mjs", ["dist"])
      expect(cli.status).toBe(0)
      expect(cli.stdout).toContain("retired escrow count 5 matches the allowlisted sources")
    },
    20000,
  )

  function expectGuardExit(payload, status) {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = mutateBundle(expected, (text) => `${text}\n${payload}\n`)
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
    expect(cli.status, `${payload.slice(0, 80)} :: ${cli.stderr.slice(0, 240)}`).toBe(status)
    return cli
  }

  const BS = "\\"
  const hexBody = unknown.slice(2)
  const idesc = unknown.replace("9EcAF", "9" + BS + "E" + BS + "c" + "AF").replace("bD9", "b" + BS + "D" + "9")
  const zeroAddress = "0x" + "0".repeat(40)
  const residualPayloads = [
    ["a1", `var vzz="0x50079EcAF96bD9c3B9A53E11823A4E8af5E3${BS}\nA74e";`],
    ["a2", `var vzz="0x${BS}\n${hexBody}";`],
    ["a3", `var vzz="0x5007${BS}\r\n${hexBody.slice(4)}";`],
    ["a4", `var vzz="0x5007${BS}\u2028${hexBody.slice(4)}";`],
    ["a5", `var vzz="0x5007${BS}\u2029${hexBody.slice(4)}";`],
    ["a6", `var kzz={retiredEscrows:["0x5007${BS}\n${hexBody.slice(4)}"]};`],
    ["a7", "var vzz=`0x5007" + BS + "\n" + hexBody.slice(4) + "`;"],
    ["b1", `var vzz="${idesc}";`],
    ["b2", `var vzz="0${BS}X${hexBody}";`],
    ["b3", `var kzz={retiredEscrows:["${idesc}"]};`],
    ["b4", "var vzz=`" + idesc + "`;"],
    ["c1", "var vzz=`" + unknown + '${""}`;'],
    ["c2", "var vzz=`0x5007${\"\"}" + hexBody.slice(4) + "`;"],
    ["c3", "var vzz=`" + unknown + '${/*c*/""}`;'],
    ["c4", "var vzz=`" + unknown + "${[]}`;"],
    ["c5", "var kzz={retiredEscrows:[`" + unknown + '${""}`]};'],
    ["c6", "var vzz=`" + unknown + "${``}`;"],
    ["d1", `var vzz="${BS}u{0000000030}x${hexBody}";`],
    ["d2", `var vzz="0${BS}u{0000078}${hexBody}";`],
    ["d3", `var kzz={retiredEscrows:["${BS}u{0000000030}x${hexBody}"]};`],
    ["d4", "var vzz=`" + BS + "u{0000000030}x" + hexBody + "`;"],
    ["e1", 'var vzz="0x50079EcAF96bD9c3"+"B9A53E11823A4E8af5E3A74e";'],
    ["e8", `var kzz={["retired"+"Escrows"]:["${idesc}"]};`],
    ["e10", `var kzz={["retired"+"Escrows"]:["${zeroAddress}"]};`],
  ]
  for (const [id, payload] of residualPayloads) {
    it(`fails closed on static literal residual ${id}`, () => {
      const cli = expectGuardExit(payload, 1)
      if (id === "c3") {
        expect(cli.stderr).toMatch(new RegExp(`address inventory rejected ${unknown}`))
        expect(cli.stderr).not.toMatch(/unterminated template/)
      }
    })
  }

  const carrierFiles = [
    ["f1", "app/x.json"],
    ["f2", "index.html"],
    ["f3", "app/extra.mjs"],
    ["f4", "app/extra.js.map"],
    ["f5", "app/extra.cjs"],
    ["f6", "app/extra.JS"],
    ["f7", "app/extra.txt"],
    ["f8", "app/extra.webmanifest"],
  ]
  for (const [id, name] of carrierFiles) {
    it(`fails closed when ${id} plants the unknown address in ${name}`, () => {
      const expected = allowlistedRetiredCount(RETIRED_ESCROW)
      const directory = writeBundle(expected)
      const file = join(directory, name)
      mkdirSync(join(directory, "app"), { recursive: true })
      writeFileSync(file, unknown + "\n")
      const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
      expect(cli.status, id).toBe(1)
      expect(cli.stderr, id).toMatch(/address inventory rejected/)
    })
  }

  it("fails closed on a wasm file in the dist tree", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = writeBundle(expected)
    mkdirSync(join(directory, "app"), { recursive: true })
    writeFileSync(join(directory, "app", "extra.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]))
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/extra\.wasm/)
  })

  function bookField(literal) {
    return `BotAttestationEscrow:{address:${literal},deployTx:\`0xab\`}`
  }
  function fallbackField(literal) {
    return `insuranceFund:\`0x19fc26B36Cb2031062eD90C19db64b3b09753ab8\`,botAttestationEscrow:${literal}`
  }
  const qaIdentity = "0x50079E" + BS + "cAF96b" + BS + "D9c3B9A53E11823A4E8af5E3A74e"
  const pinLiterals = [
    ["identity escapes", "`" + qaIdentity + "`"],
    ["empty substitution", "`" + unknown + '${""}`'],
    ["braced unicode", "`" + BS + "u{0000000030}x" + hexBody + "`"],
    ["line continuation", "`0x5007" + BS + "\n" + hexBody.slice(4) + "`"],
  ]
  for (const [form, literal] of pinLiterals) {
    it(`fails closed when the book BotAttestationEscrow address uses ${form}`, () => {
      expectGuardExit(bookField(literal), 1)
    })
    it(`fails closed when the fallback escrow pin uses ${form}`, () => {
      expectGuardExit(fallbackField(literal), 1)
    })
  }

  it("accepts book and fallback escrow pins that cook to the live escrow", () => {
    const literal = "`" + LIVE_ESCROW + "`"
    expectGuardExit(`${bookField(literal)},${fallbackField(literal)}`, 0)
  })

  it("rejects an unknown address written with a braced unicode escape", () => {
    expectGuardExit(`var vzz="${BS}u{0000000030}x${hexBody}";`, 1)
  })

  it("rejects an address inventory that drops a core pin", () => {
    const inventory = JSON.parse(
      readFileSync(new URL("../config/bundle-address-inventory.json", import.meta.url), "utf8"),
    )
    for (const drop of [LIVE_ESCROW, IDENTITY_REGISTRY, RETIRED_ESCROW, RETIRED_ESCROW_ESC_M1]) {
      const directory = tempDir()
      const file = join(directory, "inventory.json")
      writeFileSync(
        file,
        JSON.stringify({
          ...inventory,
          addresses: inventory.addresses.filter((address) => address !== drop.toLowerCase()),
        }),
      )
      expect(() => loadAddressInventory(file), drop).toThrow(`address inventory must pin ${drop}`)
    }
  })

  it("does not decode a unicode escape that follows a backslash pair", () => {
    expectGuardExit(`var vzz="${BS}${BS}u0030x${hexBody}";`, 0)
  })

  const inventoryReason = new RegExp(`address inventory rejected ${unknown}`)
  const r11Payloads = [
    ["t1", "if(1)\"(\";var vzz=\"0x50079\\E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["t3", "do\"(\";while(0);var vzz=\"0x50079\\E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["t5", "var azz9=1,czz9=azz9/\"(\";var vzz=\"0x50079\\E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["t10", "var azz9=[1][0]\n\"(\";var vzz=\"0x50079\\E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["c9", "var vzz=`0x5007${\"\"+\"\"}9EcAF96bD9c3B9A53E11823A4E8af5E3A74e`;"],
    ["c10", "var vzz=`0x50079EcAF96b${\"D9c3B9A53E11823A4E8af5E3A74e\"}`;"],
    ["c11", "var vzz=`0x5007${\"9EcAF\"}96bD9c3B9A53E11823A4E8af5E3A74e`;"],
    ["c12", "var vzz=`0x5007${9}EcAF96bD9c3B9A53E11823A4E8af5E3A74e`;"],
    ["c13", "var vzz=`0x5007${[\"\"]}9EcAF96bD9c3B9A53E11823A4E8af5E3A74e`;"],
    ["c15", "var vzz=`0x5007${``+``}9EcAF96bD9c3B9A53E11823A4E8af5E3A74e`;"],
    ["c18", "var vzz=`0x5007${`${\"\"}`}9EcAF96bD9c3B9A53E11823A4E8af5E3A74e`;"],
    ["e13", "var vzz=\"0x5007\"+(\"9EcAF96bD9c3B9A53E11823A4E8af5E3A74e\");"],
    ["e14", "var vzz=(\"0x5007\")+\"9EcAF96bD9c3B9A53E11823A4E8af5E3A74e\";"],
    ["e15", "var vzz=\"0x5007\"+9+\"EcAF96bD9c3B9A53E11823A4E8af5E3A74e\";"],
    ["N_close_brace_E2", "if(1){}\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["X_after_call", "function g9(){return 1} g9()\n\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["X_after_index", "var q9=[1];q9[0]\n\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["X_regex_div_slash", "var a9=8;globalThis.__a9=a9/\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["L_div", "var a9=8,b9=2;globalThis.__a9=String(a9/b9/\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\");"],
    ["N_export_default_E2", "export default \"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"],
    ["N_export_as_E2", "var zq9=1;export {zq9 as \"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\"};"],
    ["L_tmpl_subst", "globalThis.__a9=`0x5007${\"9EcAF96bD9c3B9A53E11823A4E8af5E3A74e\"}`;"],
    ["L_concat_paren", "globalThis.__a9=\"0x5007\"+(\"9EcAF96bD9c3B9A53E11823A4E8af5E3A74e\");"],
    ["N_concat_paren", "globalThis.__a9=\"0x5007\"+(\"9EcAF96bD9c3B9A53E11823A4E8af5E3A74e\");"],
  ]
  for (const [id, payload] of r11Payloads) {
    it(`fails closed on ${id} with the address inventory reason`, () => {
      const cli = expectGuardExit(payload, 1)
      expect(cli.stderr).toMatch(inventoryReason)
    })
  }

  it("fails closed on f11 when an export alias hides the escaped address in an mjs chunk", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = writeBundle(expected)
    const payload = "export{bzz9 as\"(\"};var vzz=\"0x50079\\E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\";"
    writeFileSync(join(directory, "assets", "chunk-zz9.mjs"), `${payload}\n`)
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/chunk-zz9\.mjs/)
    expect(cli.stderr).toMatch(inventoryReason)
  })

  it("fails closed on N_octal_mod because script parse cooks the legacy octal escape into the inventory address", () => {
    const cli = expectGuardExit("globalThis.__a9=\"0\\17050079EcAF96bD9c3B9A53E11823A4E8af5E3A74e\";", 1)
    expect(cli.stderr).toMatch(inventoryReason)
    expect(cli.stderr).not.toMatch(/failed to parse/)
  })

  it("fails closed on e21 when a parenthesized computed key folds to retiredEscrows", () => {
    const cli = expectGuardExit(
      "var kzz={[(\"retiredEscrows\")]:[\"0x0000000000000000000000000000000000000000\"]};",
      1,
    )
    expect(cli.stderr).toMatch(/retiredEscrows/)
    expect(cli.stderr).toMatch(/unknown escrow/)
  })

  it("fails closed on e25 when a concatenated member assignment targets retiredEscrows", () => {
    const cli = expectGuardExit(
      "var kzz={};kzz[\"retired\"+\"Escrows\"]=[\"0x0000000000000000000000000000000000000000\"];",
      1,
    )
    expect(cli.stderr).toMatch(/mutates retiredEscrows by assignment or method call/)
  })

  const liveVault = "0x1463D664fA467FBCDA4B05443434494f05e565bc"
  const pinPlants = [
    [
      "book A",
      "var bookA={BotAttestationEscrow:{q9:1/\"a,\",address:\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\"}};",
      /book BotAttestationEscrow address is 0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e/,
    ],
    [
      "book B",
      "var bookB={BotAttestationEscrow:{q9:0,address:`0x${\"5\"}0079EcAF96bD9c3B9A53E11823A4E8af5E3A74e`}};",
      /book BotAttestationEscrow address is 0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e/,
    ],
    [
      "Vault A",
      "var vaultA={Vault:{q9:1/\"a,\",address:\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\"}};",
      /book Vault address is 0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e/,
    ],
    [
      "Vault B",
      "var vaultB={Vault:{q9:0,address:`0x${\"5\"}0079EcAF96bD9c3B9A53E11823A4E8af5E3A74e`}};",
      /book Vault address is 0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e/,
    ],
    [
      "fallback A",
      "var fbA={q9:1/\"a,\",insuranceFund:`0x19fc26B36Cb2031062eD90C19db64b3b09753ab8`,botAttestationEscrow:\"0x50079E\\cAF96b\\D9c3B9A53E11823A4E8af5E3A74e\"};",
      /fallback escrow pin is 0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e/,
    ],
    [
      "fallback B",
      "var fbB={insuranceFund:`0x19fc26B36Cb2031062eD90C19db64b3b09753ab8`,botAttestationEscrow:`0x${\"5\"}0079EcAF96bD9c3B9A53E11823A4E8af5E3A74e`};",
      /fallback escrow pin is 0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e/,
    ],
  ]
  for (const [id, payload, reason] of pinPlants) {
    it(`fails closed on pin plant ${id}`, () => {
      const cli = expectGuardExit(payload, 1)
      expect(cli.stderr).toMatch(reason)
    })
  }

  it("fails the book pin when BotAttestationEscrow is a different inventory address", () => {
    const cli = expectGuardExit(
      `var bookPin={BotAttestationEscrow:{address:\`${liveVault}\`}};`,
      1,
    )
    expect(cli.stderr).toMatch(
      new RegExp(`book BotAttestationEscrow address is ${liveVault}, not the live escrow`),
    )
  })

  it("accepts a comment inside a template substitution next to a known address", () => {
    expectGuardExit("var ok=`" + LIVE_ESCROW + '${/*c*/""}`;', 0)
  })

  it("accepts a literal U+2028 inside a string", () => {
    expectGuardExit('var ok="line\u2028' + LIVE_ESCROW + '";', 0)
  })

  it("fails closed when a dist symlink loops, naming the path without a stack trace", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = writeBundle(expected)
    symlinkSync("loop", join(directory, "loop"))
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/loop cannot be scanned: ELOOP/)
    expect(cli.stderr).not.toMatch(/\n\s+at /)
  })

  it("fails closed on a broken JavaScript file and names that file", () => {
    const expected = allowlistedRetiredCount(RETIRED_ESCROW)
    const directory = writeBundle(expected)
    writeFileSync(join(directory, "assets", "broken.js"), "var vzz=\"unterminated\n")
    const cli = runNode("scripts/guard-escrow-addresses.mjs", [directory])
    expect(cli.status).toBe(1)
    expect(cli.stderr).toMatch(/assets\/broken\.js failed to parse/)
    expect(cli.stderr).not.toMatch(/\n\s+at /)
  })
})

describe("guard-claim-secret", () => {
  it("passes when neither retired marker is present", () => {
    const clean = tempDir()
    writeFileSync(join(clean, "clean.txt"), "Submitting through the claim relayer")
    const passed = runNode("scripts/guard-claim-secret.mjs", [join(clean, "clean.txt")])
    expect(passed.status).toBe(0)
    expect(passed.stdout).toContain("Claim leak scan passed")

    const directory = tempDir()
    mkdirSync(join(directory, "assets"))
    writeFileSync(join(directory, "assets", "index-abc123.js"), "Submitting through the claim relayer")
    const dirResult = runNode("scripts/guard-claim-secret.mjs", [directory])
    expect(dirResult.status).toBe(0)
    expect(dirResult.stdout).toContain("Claim leak scan passed")
  })

  it("fails when the directory is empty", () => {
    const directory = tempDir()
    const result = runNode("scripts/guard-claim-secret.mjs", [directory])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("no JavaScript scanned")
  })

  it("fails when the directory contains only empty files", () => {
    const directory = tempDir()
    mkdirSync(join(directory, "assets"))
    writeFileSync(join(directory, "index.html"), "")
    writeFileSync(join(directory, "assets", "index-empty.js"), "")
    writeFileSync(join(directory, "assets", "chunk.js"), "")
    const result = runNode("scripts/guard-claim-secret.mjs", [directory])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("no JavaScript scanned")
  })

  it("fails when the bundle contains x-claim-secret in any case or encoded form", () => {
    const raw = tempDir()
    writeFileSync(join(raw, "leak.txt"), `headers["${HEADER}"]`)
    const rawResult = runNode("scripts/guard-claim-secret.mjs", [join(raw, "leak.txt")])
    expect(rawResult.status).not.toBe(0)
    expect(rawResult.stderr).toContain(`the raw form of ${HEADER} is present`)

    const mixed = tempDir()
    writeFileSync(join(mixed, "leak.txt"), "X-Claim-Secret")
    const mixedResult = runNode("scripts/guard-claim-secret.mjs", [join(mixed, "leak.txt")])
    expect(mixedResult.status).not.toBe(0)
    expect(mixedResult.stderr).toContain(`the raw form of ${HEADER} is present`)

    for (const [label, value] of encodedForms(HEADER)) {
      const directory = tempDir()
      const file = join(directory, "leak.txt")
      writeFileSync(file, `prefix ${value} suffix`)
      const result = runNode("scripts/guard-claim-secret.mjs", [file])
      expect(result.status, label).not.toBe(0)
      expect(result.stderr, label).toContain(`${label} form of ${HEADER}`)
    }
  })

  it("also scans build-env.required.json", () => {
    const clean = tempDir()
    writeFileSync(join(clean, "clean.txt"), "ok")
    const passed = runNode("scripts/guard-claim-secret.mjs", [join(clean, "clean.txt")])
    expect(passed.status).toBe(0)
    expect(passed.stdout).toContain("Claim leak scan passed for 2 path(s).")

    const leak = tempDir()
    writeFileSync(join(leak, "build-env.required.json"), `{"note":"${ENV_NAME}"}\n`)
    const leaked = runNode("scripts/guard-claim-secret.mjs", [join(leak, "build-env.required.json")])
    expect(leaked.status).not.toBe(0)
    expect(leaked.stderr).toContain(`the raw form of ${ENV_NAME} is present`)
  })

  it("fails when the bundle contains VITE_CLAIM_API_SECRET", () => {
    const raw = tempDir()
    writeFileSync(join(raw, "leak.txt"), `import.meta.env.${ENV_NAME}`)
    const rawResult = runNode("scripts/guard-claim-secret.mjs", [join(raw, "leak.txt")])
    expect(rawResult.status).not.toBe(0)
    expect(rawResult.stderr).toContain(`the raw form of ${ENV_NAME} is present`)

    for (const [label, value] of encodedForms(ENV_NAME)) {
      const directory = tempDir()
      const file = join(directory, "leak.txt")
      writeFileSync(file, `prefix ${value} suffix`)
      const result = runNode("scripts/guard-claim-secret.mjs", [file])
      expect(result.status, label).not.toBe(0)
      expect(result.stderr, label).toContain(`${label} form of ${ENV_NAME}`)
    }
  })
})

describe("verify-served-bundle", () => {
  const hash = "app-abc123"

  const expectedRetired = allowlistedRetiredCount(RETIRED_ESCROW)

  function fixture({ servedHtml, javascript, extra, builtStamp, builtHtml }) {
    const directory = tempDir()
    const built = builtHtml ?? `<script src="/assets/${hash}.js"></script><link href="/assets/${hash}.css">${builtStamp ? stampTag(builtStamp) : ""}`
    writeFileSync(join(directory, "built.html"), built)
    const served = servedHtml ?? built
    const files = new Map([
      ["/", { body: served, type: "text/html; charset=utf-8" }],
      [`/assets/${hash}.js`, { body: javascript ?? bundleSource(expectedRetired), type: "application/javascript; charset=utf-8" }],
      [`/assets/${hash}.css`, { body: "body{}", type: "text/css; charset=utf-8" }],
    ])
    if (extra) {
      for (const [path, value] of extra) files.set(path, value)
    }
    return { directory, files }
  }

  function assertCleanExit(result) {
    expect(result.status).toBe(1)
    const lines = result.stderr.trim().split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^Verify failed:/)
    expect(result.stderr).not.toMatch(/\bat (?:node:|async )/)
    expect(result.stderr).not.toContain("Unhandled")
  }

  const stampTag = (commit) => `<meta name="agent-bv-build-commit" content="${commit}">`
  const shaA = "a".repeat(40)
  const shaB = "b".repeat(40)
  const pages = `<script src="/assets/${hash}.js"></script><link href="/assets/${hash}.css">`

  async function verify(setup, env = {}) {
    const server = await listen((request, response) => {
      const entry = setup.files.get(request.url ?? "")
      if (entry === undefined) {
        response.writeHead(404)
        response.end("missing")
        return
      }
      const body = typeof entry === "string" ? entry : entry.body
      const type = typeof entry === "string" ? "text/html; charset=utf-8" : entry.type
      response.writeHead(200, { "content-type": type })
      response.end(body)
    })
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    const result = await runNodeAsync("scripts/verify-served-bundle.mjs", [], {
      DEPLOYMENT_URL: `http://127.0.0.1:${port}`,
      DIST_INDEX: join(setup.directory, "built.html"),
      ...env,
    })
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    return result
  }

  it("passes when index.html matches the built hashes and the bundle count matches the allowlisted sources", async () => {
    const result = await verify(fixture({}))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`/assets/${hash}.js`)
    expect(result.stdout).toContain(`retired escrow count ${expectedRetired}`)
  })

  it("passes when the served build commit stamp equals the built one and EXPECT_COMMIT", async () => {
    const result = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${stampTag(shaA)}` }), {
      EXPECT_COMMIT: shaA,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`Served build commit: ${shaA}.`)
  })

  it("fails closed when a matching stamp is present and EXPECT_COMMIT is unset", async () => {
    const result = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${stampTag(shaA)}` }))
    assertCleanExit(result)
    expect(result.stderr).toContain("a stamped page requires EXPECT_COMMIT unless ALLOW_UNPINNED_ROLLBACK=1")
    const flagged = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${stampTag(shaA)}` }), {
      ALLOW_UNPINNED_ROLLBACK: "1",
    })
    expect(flagged.status, flagged.stderr).toBe(0)
    const notOne = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${stampTag(shaA)}` }), {
      ALLOW_UNPINNED_ROLLBACK: "true",
    })
    assertCleanExit(notOne)
    expect(notOne.stderr).toContain("a stamped page requires EXPECT_COMMIT unless ALLOW_UNPINNED_ROLLBACK=1")
    const spaced = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${stampTag(shaA)}` }), {
      ALLOW_UNPINNED_ROLLBACK: " 1 ",
    })
    assertCleanExit(spaced)
    expect(spaced.stderr).toContain("a stamped page requires EXPECT_COMMIT unless ALLOW_UNPINNED_ROLLBACK=1")
  })

  it("fails when the served build commit differs from the built one, even with the same asset hashes", async () => {
    const result = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${stampTag(shaB)}` }))
    assertCleanExit(result)
    expect(result.stderr).toContain(`served build commit ${shaB} does not match the built ${shaA}`)
  })

  it("fails when the local build has a stamp and the served page has none", async () => {
    const result = await verify(fixture({ builtStamp: shaA, servedHtml: pages }))
    assertCleanExit(result)
    expect(result.stderr).toContain("served build commit (none) does not match")
  })

  it("still verifies a build from before the stamp existed (rollback), and says there is none", async () => {
    const result = await verify(fixture({}))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("Served index.html has no build commit stamp.")
  })

  it("requires the served stamp to equal EXPECT_COMMIT when it is set", async () => {
    const stamped = { builtStamp: shaA, servedHtml: `${pages}${stampTag(shaA)}` }
    const same = await verify(fixture(stamped), { EXPECT_COMMIT: shaA.toUpperCase() })
    expect(same.status, same.stderr).toBe(0)
    const other = await verify(fixture(stamped), { EXPECT_COMMIT: shaB })
    assertCleanExit(other)
    expect(other.stderr).toContain(`served build commit ${shaA} is not the expected ${shaB}`)
    const none = await verify(fixture({}), { EXPECT_COMMIT: shaA })
    assertCleanExit(none)
    expect(none.stderr).toContain("served build commit (none) is not the expected")
    const bad = await verify(fixture(stamped), { EXPECT_COMMIT: "cdb3232" })
    assertCleanExit(bad)
    expect(bad.stderr).toContain("EXPECT_COMMIT must be a 40-hex commit SHA")
  })

  it("rejects a malformed stamp on either page", async () => {
    const result = await verify(fixture({ servedHtml: `${pages}${stampTag("not-a-sha")}` }))
    assertCleanExit(result)
    expect(result.stderr).toContain("is not a 40-hex commit SHA")
  })

  it("fails when the served or built page has more than one stamp tag, even if the first matches", async () => {
    const one = stampTag(shaA)
    const two = `${one}${stampTag(shaB)}`
    const servedDup = await verify(fixture({ builtStamp: shaA, servedHtml: `${pages}${two}` }))
    assertCleanExit(servedDup)
    expect(servedDup.stderr).toContain("served index")
    expect(servedDup.stderr).toContain("appears 2 times; expected at most one")
    const builtDup = await verify(fixture({ builtHtml: `${pages}${two}`, servedHtml: `${pages}${one}` }))
    assertCleanExit(builtDup)
    expect(builtDup.stderr).toContain("built index")
    expect(builtDup.stderr).toContain("appears 2 times; expected at most one")
  })

  it("fails when served index.html references a different asset hash", async () => {
    const result = await verify(
      fixture({
        servedHtml: '<script src="/assets/app-deadbeef.js"></script><link href="/assets/app-deadbeef.css">',
      }),
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("does not reference the built asset hashes")
  })

  it("fails when the served JavaScript adds one more retired address than the allowlisted sources", async () => {
    const result = await verify(
      fixture({
        javascript: `${bundleSource(expectedRetired)}\n"${RETIRED_ESCROW}"\n`,
      }),
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(`${expectedRetired + 1} time(s)`)
    expect(result.stderr).toContain(`${expectedRetired} time(s)`)
  })

  it("scans the served page and the served JavaScript as separate files", async () => {
    const unknown = "0x50079EcAF96bD9c3B9A53E11823A4E8af5E3A74e"
    const servedHtml = `<script src="/assets/${hash}.js"></script><link href="/assets/${hash}.css">\n${RETIRED_ESCROW}\n\`unterminated`
    const clean = await verify(fixture({ servedHtml }))
    expect(clean.status, clean.stderr).toBe(0)
    expect(clean.stdout).toContain(`retired escrow count ${expectedRetired}`)

    const leaked = await verify(
      fixture({
        javascript: `${bundleSource(expectedRetired)}\nvar leaked="${unknown}";\n`,
      }),
    )
    expect(leaked.status, leaked.stderr).not.toBe(0)
    expect(leaked.stderr).toContain(`address inventory rejected ${unknown}`)
  })

  it("fails when index.html contains x-claim-secret", async () => {
    const result = await verify(
      fixture({
        servedHtml: `<script src="/assets/${hash}.js"></script><link href="/assets/${hash}.css">${HEADER}`,
      }),
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(`the raw form of ${HEADER} is present`)
  })

  it("fails when index.html contains VITE_CLAIM_API_SECRET", async () => {
    const result = await verify(
      fixture({
        servedHtml: `<script src="/assets/${hash}.js"></script><link href="/assets/${hash}.css">${ENV_NAME}`,
      }),
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(`the raw form of ${ENV_NAME} is present`)
  })

  it("fails when index-*.js is JavaScript but a lazy chunk is served as index.html", async () => {
    const indexName = "index-abc123"
    const chunkName = "lazy-def456"
    const directory = tempDir()
    const built = `<script type="module" src="/assets/${indexName}.js"></script>`
    writeFileSync(join(directory, "built.html"), built)
    const files = new Map([
      ["/", { body: built, type: "text/html; charset=utf-8" }],
      [
        `/assets/${indexName}.js`,
        { body: `${bundleSource(expectedRetired)}\nimport("./${chunkName}.js")\n`, type: "application/javascript" },
      ],
      [
        `/assets/${chunkName}.js`,
        { body: "<!doctype html><html><body>index</body></html>", type: "text/html" },
      ],
    ])
    const result = await verify({ directory, files })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`/assets/${chunkName}.js`)
    expect(result.stderr).toContain("content-type is not JavaScript")
    expect(result.stderr).not.toMatch(/\bat (?:node:|async )/)
  })

  it("fails when a JavaScript response body starts with < after whitespace", async () => {
    const result = await verify(
      fixture({
        javascript: "\n  <!doctype html><html></html>",
      }),
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("starts with '<'")
  })

  it("fails when a JavaScript chunk is empty", async () => {
    const result = await verify(fixture({ javascript: "" }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`/assets/${hash}.js`)
    expect(result.stderr).toContain("JavaScript is empty after stripping a UTF-8 BOM")
  })

  it("fails when a JavaScript chunk is whitespace-only", async () => {
    const result = await verify(fixture({ javascript: " \n\t\r " }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`/assets/${hash}.js`)
    expect(result.stderr).toContain("JavaScript is empty after stripping a UTF-8 BOM")
  })

  it("fails when a JavaScript chunk is only a UTF-8 BOM", async () => {
    const result = await verify(fixture({ javascript: "\uFEFF" }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`/assets/${hash}.js`)
    expect(result.stderr).toContain("JavaScript is empty after stripping a UTF-8 BOM")
  })

  it("passes when a JavaScript chunk has a UTF-8 BOM before real source", async () => {
    const result = await verify(fixture({ javascript: `\uFEFF${bundleSource(expectedRetired)}` }))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`retired escrow count ${expectedRetired}`)
  })

  it("prints one error line and exits 1 when the host is unreachable or DNS fails", async () => {
    const refused = await runNodeAsync("scripts/verify-served-bundle.mjs", [], {
      DEPLOYMENT_URL: "http://127.0.0.1:9",
    })
    assertCleanExit(refused)

    const dns = await runNodeAsync("scripts/verify-served-bundle.mjs", [], {
      DEPLOYMENT_URL: "http://wallet-ux-guard-does-not-exist.invalid",
    })
    assertCleanExit(dns)
  }, 20000)
})

describe("guard-domain-dashes", () => {
  function dashedName(id) {
    return Buffer.concat([
      Buffer.from('const domainName = "Agent', "utf8"),
      Buffer.from(id, "hex"),
      Buffer.from('BV Relayer"\n', "utf8"),
    ])
  }

  it("accepts the claim-intent sources in this repo", () => {
    expect(scanSources()).toEqual([])
  })

  it("rejects each non-ASCII dash on a domain-name line and inside claimIntent files", () => {
    for (const dash of FORBIDDEN_DASHES) {
      const line = dashedName(dash.id)
      expect(scanSourceBuffer(line, "claim-relayer/README.md").length).toBeGreaterThan(0)
      expect(scanSourceBuffer(line, "apps/wallet-ux/src/claimIntent.ts").length).toBeGreaterThan(0)
      const commentOnly = Buffer.concat([
        Buffer.from("// aside ", "utf8"),
        dash.bytes,
        Buffer.from('\nexport const domainName = "Agent-BV Relayer"\n', "utf8"),
      ])
      expect(scanSourceBuffer(commentOnly, "apps/wallet-ux/src/claimIntent.ts").length).toBeGreaterThan(0)
      expect(scanSourceBuffer(commentOnly, "claim-relayer/README.md")).toEqual([])
    }
  })

  it("rejects a non-ASCII dash next to the domain name in dist and requires the ASCII name", () => {
    const near = Buffer.concat([
      Buffer.from("Agent", "utf8"),
      Buffer.from("e28093", "hex"),
      Buffer.from("BV Relayer", "utf8"),
    ])
    expect(scanDistBuffer(near, "dist/assets/index.js").length).toBeGreaterThan(0)

    const far = Buffer.concat([
      Buffer.from(DOMAIN_NAME, "utf8"),
      Buffer.alloc(200, 0x61),
      Buffer.from("e28094", "hex"),
      Buffer.from(" title", "utf8"),
    ])
    expect(scanDistBuffer(far, "dist/assets/index.js")).toEqual([])

    const directory = tempDir()
    mkdirSync(join(directory, "assets"))
    writeFileSync(join(directory, "assets", "index.js"), `const name = ${JSON.stringify(DOMAIN_NAME)}\n`)
    expect(scanDist(directory)).toEqual([])

    const missing = tempDir()
    mkdirSync(join(missing, "assets"))
    writeFileSync(join(missing, "assets", "index.js"), 'const name = "refund relayer"\n')
    expect(scanDist(missing).join("\n")).toContain("does not embed")

    const bad = tempDir()
    mkdirSync(join(bad, "assets"))
    writeFileSync(join(bad, "assets", "index.js"), near)
    expect(scanDist(bad).length).toBeGreaterThan(0)
  })

  it("passes the CLI when dist embeds the ASCII domain name", () => {
    const directory = tempDir()
    mkdirSync(join(directory, "assets"))
    writeFileSync(join(directory, "assets", "index.js"), `const name = ${JSON.stringify(DOMAIN_NAME)}\n`)
    const passed = runNode("scripts/guard-domain-dashes.mjs", [directory])
    expect(passed.status).toBe(0)
    expect(passed.stdout).toContain("Domain dash scan passed")

    const bad = tempDir()
    mkdirSync(join(bad, "assets"))
    writeFileSync(join(bad, "assets", "index.js"), dashedName("e28094"))
    const failed = runNode("scripts/guard-domain-dashes.mjs", [bad])
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain("e28094")
  })
})

describe("deploy-wallet-ux workflow", () => {
  it("installs claim-relayer deps before Test", () => {
    const workflow = readFileSync(new URL("../../../.github/workflows/deploy-wallet-ux.yml", import.meta.url), "utf8")
    const installAt = workflow.indexOf("working-directory: claim-relayer\n        run: npm ci\n")
    const testAt = workflow.indexOf("\n      - name: Test\n")
    expect(installAt).toBeGreaterThanOrEqual(0)
    expect(testAt).toBeGreaterThan(installAt)
  })
})

describe("pages security headers", () => {
  const rules = parsePagesHeaders(PAGES_HEADERS_FILE)
  const valuesFor = (path, name) =>
    matchingRules(rules, path)
      .flatMap((rule) => rule.set.filter(([header]) => header === name).map(([, value]) => value))

  it("keeps landing/_headers byte-for-byte as the pinned file", () => {
    const file = readFileSync(new URL("../landing/_headers", import.meta.url), "utf8")
    expect(file).toBe(PAGES_HEADERS_FILE)
    expect(file).toContain("X-Content-Type-Options: nosniff")
    expect(file).toContain("Referrer-Policy: strict-origin-when-cross-origin")
    expect(() => assertPagesHeaders()).not.toThrow()
    const cli = runNode("scripts/guard-pages-headers.mjs", [])
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain("Pages headers unchanged")
  })

  it("sends a CSP with frame-ancestors none and X-Frame-Options DENY on /, /app/ and every /app route", () => {
    for (const path of ["/", "/app/", "/app/identity", "/app/fund", "/app/assets/index-abc.js"]) {
      expect(valuesFor(path, "x-frame-options"), path).toEqual(["DENY"])
      const csp = valuesFor(path, "content-security-policy")
      expect(csp, path).toHaveLength(1)
      expect(parseCsp(csp[0])["frame-ancestors"], path).toEqual(["'none'"])
    }
    expect(valuesFor("/", "content-security-policy")).toEqual([LANDING_CSP_HEADER])
    expect(valuesFor("/app/", "content-security-policy")).toEqual([APP_CSP])
    expect(valuesFor("/app/identity", "content-security-policy")).toEqual([APP_CSP])
  })

  it("keeps the app CSP strict and limited to the hosts the app calls", () => {
    const csp = parseCsp(APP_CSP)
    expect(APP_CSP).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes|wasm-unsafe-eval/)
    expect(APP_CSP).not.toMatch(/\*|https?:\/\/\*|\bdata:|\bblob:/)
    expect(csp["default-src"]).toEqual(["'none'"])
    expect(csp["script-src"]).toEqual(["'self'"])
    expect(csp["style-src"]).toEqual(["'self'"])
    expect(csp["object-src"]).toEqual(["'none'"])
    expect(csp["base-uri"]).toEqual(["'none'"])
    expect(csp["form-action"]).toEqual(["'none'"])
    // connect-src is exactly the RPC the app reads and the relayer edge Worker it pins. A change to
    // either constant must change this CSP in the same commit.
    const rpcHost = new URL(DEFAULT_RPC_URL).hostname
    expect(RPC_HOST_ALLOWLIST).toEqual([rpcHost])
    expect([...csp["connect-src"]].sort()).toEqual([`https://${rpcHost}`, `https://${PINNED_RELAYER_HOST}`].sort())
    // No wallet-provider or WalletConnect host: wagmi uses injected() only.
    const wagmi = readFileSync(new URL("../src/wagmi.ts", import.meta.url), "utf8")
    expect(wagmi).toContain("connectors: [injected()]")
  })

  it("sets Cache-Control only on the hashed /app/assets files and never on HTML", () => {
    expect(valuesFor("/app/assets/index-abc123.js", "cache-control")).toEqual([IMMUTABLE_CACHE_CONTROL])
    expect(valuesFor("/app/assets/index-abc123.css", "cache-control")).toEqual([IMMUTABLE_CACHE_CONTROL])
    for (const html of ["/", "/index.html", "/app/", "/app/index.html", "/app/identity", "/app/fund", "/legal/", "/testers/"]) {
      expect(valuesFor(html, "cache-control"), html).toEqual([])
    }
    // The shared 404 page is not content-hashed, so it detaches the header.
    for (const path of ["/app/assets/404.html", "/app/assets/404"]) {
      const detached = matchingRules(rules, path).flatMap((rule) => rule.detach)
      expect(detached, path).toContain("cache-control")
    }
    // Only one rule sets Cache-Control, so Pages cannot join two values into one header.
    const setters = rules.filter((rule) => rule.set.some(([name]) => name === "cache-control"))
    expect(setters.map((rule) => rule.pattern)).toEqual(["/app/assets/*"])
    // /* carries only the two headers no other rule sets.
    expect(rules[0].pattern).toBe("/*")
    expect(rules[0].set.map(([name]) => name)).toEqual(["x-content-type-options", "referrer-policy"])
  })

  it("rejects a changed headers file", () => {
    const dir = mkdtempSync(join(tmpdir(), "pages-headers-"))
    try {
      mkdirSync(join(dir, "landing"))
      writeFileSync(join(dir, "landing", "_headers"), PAGES_HEADERS_FILE.replace("DENY", "SAMEORIGIN"))
      expect(() => assertPagesHeaders(dir)).toThrow("landing/_headers content changed")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
