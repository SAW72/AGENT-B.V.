import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { evaluateServedStamp, isAllowUnpinnedRollback, readBuildCommitStamp } from "./build-stamp.mjs"

class VerifyExit extends Error {
  constructor(status = 1) {
    super("verify exit")
    this.status = status
  }
}

function fail(message) {
  console.error(message)
  throw new VerifyExit(1)
}

function errorLine(error) {
  const seen = new Set()
  function walk(err) {
    if (!err || seen.has(err)) return ""
    seen.add(err)
    if (typeof err === "string") return err.split("\n")[0]
    const code = typeof err.code === "string" ? err.code : ""
    const message = err instanceof Error ? err.message.split("\n")[0].trim() : ""
    if (message && message !== "fetch failed") {
      return code && !message.includes(code) ? `${code} ${message}` : message
    }
    if (Array.isArray(err.errors)) {
      for (const inner of err.errors) {
        const line = walk(inner)
        if (line) return line
      }
    }
    if (err.cause) {
      const line = walk(err.cause)
      if (line) return line
    }
    return code
  }
  return walk(error) || "network error"
}

function isJavaScriptContentType(header) {
  const media = String(header ?? "").split(";")[0].trim().toLowerCase()
  return media === "text/javascript" || media === "application/javascript" || media === "application/x-javascript"
}

function runGuard(args) {
  const result = spawnSync("node", args, { encoding: "utf8" })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) {
    fail(`Verify failed: could not run the bundle guard (${result.error.message}).`)
  }
  if (result.status !== 0) throw new VerifyExit(result.status ?? 1)
}

// The build commit stamp in a page: a 40-hex SHA, or null when the page has none.
function stampOf(html, label) {
  try {
    return readBuildCommitStamp(html)
  } catch (error) {
    fail(`Verify failed: ${label} ${error instanceof Error ? error.message : String(error)}`)
  }
}

function referencedAssets(html) {
  return [...new Set([...html.matchAll(/(?:\/app)?\/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g)].map((match) => match[0]))].sort()
}

// Hashed asset names are unique. A second copy of the same basename gets a
// numeric suffix so one chunk cannot overwrite another.
function servedAssetName(assetPath, used) {
  const base = basename(assetPath) || "served.js"
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  const dot = base.lastIndexOf(".")
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ""
  let name = base
  let n = 2
  while (used.has(name)) {
    name = `${stem}-${n}${ext}`
    n += 1
  }
  used.add(name)
  return name
}

async function fetchChecked(url) {
  try {
    return await fetch(url)
  } catch (error) {
    fail(`Verify failed: could not fetch ${url} (${errorLine(error)}).`)
  }
}

async function readBody(response, label) {
  try {
    return await response.text()
  } catch (error) {
    fail(`Verify failed: could not read ${label} (${errorLine(error)}).`)
  }
}

async function main() {
const deploymentUrl = (process.env.DEPLOYMENT_URL ?? "").trim()
if (!deploymentUrl) {
  fail("Verify failed: deployment URL is empty.")
}

const base = deploymentUrl.replace(/\/$/, "")
// APP_PATH is where the wallet app index lives ("/" by default, "/app/" for the
// landing-at-root layout). The landing page at "/" has no hashed bundle.
const appPath = (process.env.APP_PATH ?? "/").trim() || "/"
const indexResponse = await fetchChecked(`${base}${appPath}`)
if (!indexResponse.ok) {
  fail(`Verify failed: index responded ${indexResponse.status}.`)
}
const html = await readBody(indexResponse, `${base}${appPath}`)
const distIndexPath = process.env.DIST_INDEX ?? "dist/index.html"
let builtHtml = ""
try {
  builtHtml = readFileSync(distIndexPath, "utf8")
} catch {
  fail(`Verify failed: built index ${distIndexPath} is missing.`)
}
const expectedAssets = referencedAssets(builtHtml)
const servedAssets = referencedAssets(html)
if (expectedAssets.length === 0 || expectedAssets.join("\n") !== servedAssets.join("\n")) {
  fail(
    `Verify failed: served index.html does not reference the built asset hashes. Built: ${expectedAssets.join(", ") || "(none)"}. Served: ${servedAssets.join(", ") || "(none)"}.`,
  )
}
console.log(`Served index.html references the built asset hashes: ${servedAssets.join(", ")}.`)

// Build commit stamp (F3).
// - More than one real tag always fails.
// - An unstamped page (and unstamped local index) passes only when
//   EXPECT_COMMIT is unset: that is the rollback to a pre-stamp build
//   (currently 2c57aa1d). ALLOW_UNPINNED_ROLLBACK does not override this.
// - A stamped page (served or built) requires EXPECT_COMMIT, which must equal
//   the served stamp. Leaving EXPECT_COMMIT unset on a stamped page fails,
//   unless the operator sets ALLOW_UNPINNED_ROLLBACK=1 (exact "1" only). That
//   flag is a documented exception for verifying a stamped rollback target
//   without pinning a SHA. It does not waive a stamp mismatch or a wrong
//   EXPECT_COMMIT, and it is not used on a new deploy.
const builtStamp = stampOf(builtHtml, "built index")
const servedStamp = stampOf(html, "served index")
const decision = evaluateServedStamp({
  builtStamp,
  servedStamp,
  expectCommit: process.env.EXPECT_COMMIT,
  allowUnpinnedRollback: isAllowUnpinnedRollback(process.env.ALLOW_UNPINNED_ROLLBACK),
})
if (!decision.ok) fail(`Verify failed: ${decision.message}`)
console.log(servedStamp === null ? "Served index.html has no build commit stamp." : `Served build commit: ${servedStamp}.`)
const pending = servedAssets.filter((assetPath) => assetPath.endsWith(".js"))
if (pending.length === 0) {
  fail("Verify failed: deployed index HTML does not reference /assets/*.js.")
}

const directory = mkdtempSync(join(tmpdir(), "wallet-ux-served-"))
try {
  const seen = new Set()
  const parts = []
  while (pending.length > 0) {
    const assetPath = pending.pop()
    if (!assetPath || seen.has(assetPath)) continue
    seen.add(assetPath)
    console.log(`Fetching ${assetPath}`)
    const response = await fetchChecked(`${base}${assetPath}`)
    if (!response.ok) {
      fail(`Verify failed: could not download ${assetPath} (${response.status}).`)
    }
    const text = await readBody(response, assetPath)
    if (assetPath.endsWith(".js")) {
      const contentType = response.headers.get("content-type") ?? ""
      if (!isJavaScriptContentType(contentType)) {
        fail(`Verify failed: ${assetPath} content-type is not JavaScript (${contentType || "missing"}).`)
      }
      const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
      if (source.trim() === "") {
        fail(`Verify failed: ${assetPath} JavaScript is empty after stripping a UTF-8 BOM.`)
      }
      if (source.trimStart().startsWith("<")) {
        fail(`Verify failed: ${assetPath} body starts with '<' after leading whitespace.`)
      }
    }
    parts.push({ assetPath, text })
    for (const match of text.matchAll(/(?:\/app)?\/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g)) {
      if (!seen.has(match[0])) pending.push(match[0])
    }
    for (const match of text.matchAll(/["'`]\.\/([A-Za-z0-9._-]+\.js)["'`]/g)) {
      const chunkPath = `${appPath === "/" ? "" : appPath.replace(/\/$/, "")}/assets/${match[1]}`
      if (!seen.has(chunkPath)) pending.push(chunkPath)
    }
  }
  // The page and each chunk are separate files. The guard parses every .js
  // file as its own program and raw-scans index.html (and any .css chunk).
  // One combined file is not a program, so the parser falls back to one line
  // at a time and rejects a template that spans lines.
  mkdirSync(join(directory, "assets"))
  writeFileSync(join(directory, "index.html"), html)
  const usedNames = new Set()
  for (const part of parts) {
    writeFileSync(join(directory, "assets", servedAssetName(part.assetPath, usedNames)), part.text)
  }

  runGuard([
    "--experimental-strip-types",
    "--disable-warning=ExperimentalWarning",
    "scripts/guard-escrow-addresses.mjs",
    directory,
  ])
  runGuard(["scripts/guard-claim-secret.mjs", directory])
} finally {
  rmSync(directory, { recursive: true, force: true })
}

console.log(`Served bundle at ${base} passed the escrow, phrase, and claim-secret checks.`)
}

try {
  await main()
} catch (error) {
  if (!(error instanceof VerifyExit)) {
    console.error(`Verify failed: ${errorLine(error)}.`)
  }
  process.exit(error instanceof VerifyExit ? error.status : 1)
}
