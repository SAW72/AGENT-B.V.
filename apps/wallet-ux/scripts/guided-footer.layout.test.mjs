import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createServer } from "vite"
import { buildBindingTypedData } from "../src/binding/typedData.ts"
import {
  BINDING_PAYEE_ADDRESS,
  BINDING_PAYEE_AGENT_ID,
  BINDING_PAYER,
  BINDING_PAYER_ADDRESS,
  BINDING_PAYER_AGENT_ID,
  BINDING_RELAYER_URL,
  agentFixture,
  bindingMessageFromRpc,
  lookupBody,
  verifyBody,
} from "../src/binding/testKit.test.ts"

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 1 }
const ACCOUNT = BINDING_PAYER_ADDRESS
const PAYEE = "0x6C756dacfEcEeA12D5D39536d2eCC175f18bc5A4"
const CONNECT = "Connect a wallet to continue."
const SWITCH = "Switch your wallet to Base Sepolia to continue."
const AMOUNT = "Enter an amount of test ETH, such as 0.001."

/** A layout attempt may run again only after the document itself was replaced. */
export function layoutAttemptReloaded(startOrigin, currentOrigin) {
  return currentOrigin !== startOrigin
}

/** How many attempts a sequence of timeOrigin samples uses. A same-document failure stops. */
export function layoutAttemptsForOrigins(origins) {
  let origin = origins[0]
  let attempts = 0
  for (let index = 0; index < 3; index += 1) {
    attempts += 1
    const current = origins[index + 1] ?? origin
    if (!layoutAttemptReloaded(origin, current)) break
    origin = current
  }
  return attempts
}

describe("layout reload retry", () => {
  it("retries once after a simulated document reload and not after a same-document failure", () => {
    expect(layoutAttemptsForOrigins([10, 10])).toBe(1)
    expect(layoutAttemptsForOrigins([10, 20, 20])).toBe(2)
  })
})

function chromePath() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH
  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/local/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate
  }
  try {
    return execFileSync(
      "bash",
      ["-lc", "command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser"],
      { encoding: "utf8" },
    ).trim()
  } catch {
    return ""
  }
}

let server
let browser
let base = ""

// Read text in the page and return a boolean. waitForSelector adopts an
// ElementHandle in another world, then DOM.resolveNode throws once a re-render
// replaces that node.
async function waitForReason(page, text) {
  await page.waitForFunction(
    (expected) => {
      const footer = document.querySelector("[data-testid=guided-footer]")
      const reason = document.querySelector("[data-testid=footer-reason]")
      const legal = document.querySelector("footer")
      if (!(footer instanceof HTMLElement) || !footer.isConnected) return false
      if (!(reason instanceof HTMLElement) || !reason.isConnected) return false
      if (!(legal instanceof HTMLElement) || !legal.textContent?.includes("is a product of")) return false
      return reason.textContent === expected
    },
    { timeout: 15_000 },
    text,
  )
}

async function reasonId(page) {
  return page.evaluate(() => {
    const reason = document.querySelector("[data-testid=footer-reason]")
    return reason instanceof HTMLElement && reason.isConnected ? reason.id : ""
  })
}

async function openFund(chainId) {
  // A shared browser context keeps wagmi's localStorage. The next page can
  // reconnect that session and then drop it after Next is already on screen.
  const context = await browser.createBrowserContext()
  let page
  try {
    page = await context.newPage()
  } catch (error) {
    await context.close()
    throw error
  }
  await page.setViewport(VIEWPORT)
  await page.exposeFunction("__signBindingTypedData", async (typedJson) => {
    const parsed = JSON.parse(String(typedJson))
    return BINDING_PAYER.signTypedData(buildBindingTypedData(bindingMessageFromRpc(parsed.message)))
  })
  await page.setRequestInterception(true)
  page.on("request", async (request) => {
    try {
      const url = new URL(request.url())
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type,accept",
      }
      if (request.method() === "OPTIONS" && url.pathname.includes("/v1/binding/")) {
        await request.respond({ status: 204, headers: cors })
        return
      }
      if (url.pathname.endsWith("/v1/binding/lookup")) {
        const agentId = url.searchParams.get("agentId")
        const agents = []
        if (agentId === BINDING_PAYER_AGENT_ID.toString()) {
          agents.push(agentFixture({ agentId: BINDING_PAYER_AGENT_ID, agentWallet: ACCOUNT }))
        } else if (agentId === BINDING_PAYEE_AGENT_ID.toString()) {
          agents.push(agentFixture({ agentId: BINDING_PAYEE_AGENT_ID, agentWallet: PAYEE }))
        }
        await request.respond({
          status: 200,
          contentType: "application/json",
          headers: cors,
          body: JSON.stringify(lookupBody(agents)),
        })
        return
      }
      if (url.pathname.endsWith("/v1/binding/verify")) {
        const payload = JSON.parse(request.postData() || "{}")
        const message = bindingMessageFromRpc((payload.message ?? payload))
        await request.respond({
          status: 200,
          contentType: "application/json",
          headers: cors,
          body: JSON.stringify(verifyBody(message, ACCOUNT)),
        })
        return
      }
      await request.continue()
    } catch {
      await request.abort()
    }
  })
  await page.evaluateOnNewDocument(
    (startChain, account) => {
      try {
        localStorage.clear()
        sessionStorage.clear()
      } catch (error) {
        window.__clearError = error instanceof Error ? error.message : String(error)
      }
      // A background tab clamps setInterval, so the connector chain poll never
      // observes a silent chain change. This page is the one under test.
      try {
        Object.defineProperty(Document.prototype, "hidden", { configurable: true, get: () => false })
        Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get: () => "visible" })
      } catch {
        // The prototype getter is already fixed in this browser.
      }
      const listeners = new Map()
      let chain = startChain
      let accounts = []
      const emit = (event, ...args) => {
        for (const cb of listeners.get(event) ?? []) cb(...args)
      }
      const ethereum = {
        isMetaMask: true,
        request: async ({ method, params }) => {
          if (method === "eth_chainId") return chain
          if (method === "eth_accounts") return accounts.slice()
          if (method === "eth_requestAccounts") {
            accounts = [account]
            return accounts.slice()
          }
          if (method === "wallet_revokePermissions") {
            accounts = []
            return null
          }
          if (method === "wallet_switchEthereumChain") {
            const next = params?.[0]?.chainId
            if (typeof next === "string") {
              chain = next
              emit("chainChanged", chain)
            }
            return null
          }
          if (method === "eth_signTypedData_v4") {
            return window.__signBindingTypedData(String(params?.[1] ?? ""))
          }
          const unsupported = new Error("unsupported")
          unsupported.code = -32601
          throw unsupported
        },
        on(event, cb) {
          const set = listeners.get(event) ?? new Set()
          set.add(cb)
          listeners.set(event, set)
        },
        removeListener(event, cb) {
          listeners.get(event)?.delete(cb)
        },
      }
      Object.defineProperty(window, "ethereum", { configurable: true, value: ethereum })
      window.__wallet = {
        setChain(next, notify) {
          chain = next
          if (notify) emit("chainChanged", chain)
        },
      }
    },
    chainId,
    ACCOUNT,
  )
  try {
    await page.goto(`${base}fund`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.bringToFront()
    try {
      const client = await page.createCDPSession()
      await client.send("Page.setWebLifecycleState", { state: "active" })
    } catch {
      // Older headless builds omit this lifecycle command.
    }
    const clearError = await page.evaluate(() => window.__clearError || "")
    if (clearError) throw new Error(`Could not clear wallet storage: ${clearError}`)
    await waitForReason(page, CONNECT)
    return page
  } catch (error) {
    await context.close()
    throw error
  }
}

async function closeFund(page) {
  const context = page.browserContext()
  await context.close()
}

async function setInput(page, selector, value) {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel)
    return el instanceof HTMLInputElement && el.isConnected
  }, {}, selector)
  const wrote = await page.evaluate((sel, next) => {
    const el = document.querySelector(sel)
    if (!(el instanceof HTMLInputElement) || !el.isConnected) return false
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
    proto?.set?.call(el, next)
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
    return el.value === next
  }, selector, value)
  if (!wrote) throw new Error(`Could not set ${selector}`)
}

async function clickWhen(page, ready) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const clicked = await page.evaluate(ready)
    if (clicked) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error("The button was not ready to click")
}

async function connect(page) {
  await clickWhen(page, () => {
    const button = document.querySelector("[data-testid=journey-connect]")
    if (!(button instanceof HTMLButtonElement) || !button.isConnected || button.disabled) return false
    if (button.textContent !== "Connect wallet") return false
    button.click()
    return true
  })
}

async function clickNext(page) {
  await clickWhen(page, () => {
    const button = document.querySelector("[data-testid=guided-footer] [data-action-button]")
    if (!(button instanceof HTMLButtonElement) || !button.isConnected) return false
    if (button.disabled || button.getAttribute("aria-disabled") === "true" || button.textContent !== "Next") return false
    button.click()
    return true
  })
}

async function completeBinding(page) {
  await setInput(page, "#binding-from-agent", BINDING_PAYER_AGENT_ID.toString())
  await setInput(page, "#binding-to-agent", BINDING_PAYEE_AGENT_ID.toString())
  await clickWhen(page, () => {
    const button = document.querySelector("[data-testid=binding-from-lookup]")
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false
    button.click()
    return true
  })
  await clickWhen(page, () => {
    const button = document.querySelector("[data-testid=binding-to-lookup]")
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false
    button.click()
    return true
  })
  await page.waitForFunction(() => {
    return Boolean(document.querySelector("[data-testid=binding-from-gate]") && document.querySelector("[data-testid=binding-to-gate]"))
  }, { timeout: 15_000 })
  await clickWhen(page, () => {
    const button = document.querySelector("[data-testid=binding-sign]")
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false
    button.click()
    return true
  })
  await page.waitForFunction(() => Boolean(document.querySelector("[data-testid=binding-signed]")), { timeout: 15_000 })
}

async function actionOffset(page) {
  return page.evaluate(() => {
    const footer = document.querySelector("[data-testid=guided-footer]")
    const action = document.querySelector(
      "[data-testid=guided-footer] [data-testid=journey-connect], [data-testid=guided-footer] [data-testid=journey-switch], [data-testid=guided-footer] [data-action-button]",
    )
    if (!(footer instanceof HTMLElement) || !(action instanceof HTMLElement)) return null
    return Math.round(action.getBoundingClientRect().top - footer.getBoundingClientRect().top)
  })
}

async function measure(page) {
  await page.evaluate(() => document.querySelector("[data-testid=guided-footer]")?.scrollIntoView({ block: "center" }))
  return page.evaluate(() => {
    function box(el) {
      if (!el) return null
      const rect = el.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height }
    }
    function hits(a, b) {
      if (!a || !b) return false
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      return overlapY > 0.5 && overlapX > 0.5
    }
    function seen(rect) {
      return (
        rect != null &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.top >= -1 &&
        rect.bottom <= window.innerHeight + 1 &&
        rect.left >= -1 &&
        rect.right <= window.innerWidth + 1
      )
    }
    const reason = document.querySelector("[data-testid=footer-reason]")
    const actions = document.querySelector("[data-testid=guided-footer] .step-actions")
    const action = document.querySelector(
      "[data-testid=guided-footer] [data-testid=journey-connect], [data-testid=guided-footer] [data-testid=journey-switch], [data-testid=guided-footer] [data-action-button]",
    )
    const legal = [...document.querySelectorAll("footer p")].find((el) => el.textContent.includes("is a product of"))
    const reasonBox = box(reason)
    const actionsBox = box(actions)
    const actionBox = box(action)
    const footer = document.querySelector("[data-testid=guided-footer]")
    return {
      reasonText: reason?.textContent ?? "",
      actionText: action?.textContent ?? "",
      reasonSeen: seen(reasonBox),
      actionSeen: seen(actionBox),
      actionsSeen: seen(actionsBox),
      reasonOverlapsActions: hits(reasonBox, actionsBox),
      footerOverlapsLegal: hits(box(footer), box(legal)),
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      footerOverflow: footer ? footer.scrollWidth > footer.clientWidth + 1 : true,
    }
  })
}

describe("guided footer reasons at 390x844", () => {
  beforeAll(async () => {
    const executablePath = chromePath()
    if (!executablePath) throw new Error("Chrome is required for the 390x844 footer layout test")
    server = await createServer({
      configFile: join(appRoot, "vite.config.ts"),
      logLevel: "error",
      define: {
        "import.meta.env.VITE_CLAIM_RELAYER_URL": JSON.stringify(BINDING_RELAYER_URL),
      },
      // Coverage files land while other workers run. A watching dev server
      // would full-reload this page and destroy the puppeteer context.
      server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null },
    })
    await server.listen()
    // Test-only: server.watcher.close() in the layout and footer-overlap test servers depends on Vite internals. A page reload was observed; QA could not confirm the cause, so this keeps the watcher closed.
    await server.watcher.close()
    const address = server.httpServer?.address()
    const port = address && typeof address === "object" ? address.port : 0
    base = `http://127.0.0.1:${port}/app/`
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ],
    })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await server?.close()
  })

  it("keeps Next in place when the footer reason is empty", async () => {
    const page = await openFund("0x14a34")
    try {
      const withReason = await actionOffset(page)
      expect(withReason).toBeGreaterThan(0)
      await connect(page)
      await page.waitForFunction(() => {
        const reason = document.querySelector("[data-testid=footer-reason]")
        const button = document.querySelector("[data-testid=guided-footer] [data-action-button]")
        return reason instanceof HTMLElement && reason.textContent === "" && button instanceof HTMLButtonElement && button.textContent === "Next"
      })
      expect(await actionOffset(page)).toBe(withReason)
    } finally {
      await closeFund(page)
    }
  }, 30_000)

  it("shows Connect and its reason without overlap or overflow", async () => {
    const page = await openFund("0x14a34")
    try {
      const view = await measure(page)
      expect(view.reasonText).toBe(CONNECT)
      expect(view.actionText).toBe("Connect wallet")
      expect(view.reasonSeen).toBe(true)
      expect(view.actionSeen).toBe(true)
      expect(view.actionsSeen).toBe(true)
      expect(view.reasonOverlapsActions).toBe(false)
      expect(view.footerOverlapsLegal).toBe(false)
      expect(view.pageOverflow).toBe(false)
      expect(view.footerOverflow).toBe(false)
    } finally {
      await closeFund(page)
    }
  }, 30_000)

  it("shows Switch and its reason on chain 1 without overlap or overflow", async () => {
    const page = await openFund("0x1")
    try {
      const before = await reasonId(page)
      expect(before).not.toBe("")
      await connect(page)
      await waitForReason(page, SWITCH)
      // The chain change swaps the action. It must not remount the footer.
      expect(await reasonId(page)).toBe(before)
      const step = await page.evaluate(() => document.querySelector("[data-testid=step-count]")?.textContent ?? "")
      expect(step).toBe("Step 1 of 4")
      const view = await measure(page)
      expect(view.reasonText).toBe(SWITCH)
      expect(view.actionText).toBe("Switch to Base Sepolia")
      expect(view.reasonSeen).toBe(true)
      expect(view.actionSeen).toBe(true)
      expect(view.actionsSeen).toBe(true)
      expect(view.reasonOverlapsActions).toBe(false)
      expect(view.footerOverlapsLegal).toBe(false)
      expect(view.pageOverflow).toBe(false)
      expect(view.footerOverflow).toBe(false)
    } finally {
      await closeFund(page)
    }
  }, 30_000)

  it("shows the conflict reason without overlap or overflow", async () => {
    const page = await openFund("0x14a34")
    try {
      await connect(page)
      let before = ""
      let switched = false
      let lastError = "the silent chain change never showed Switch"
      // A document reload clears localStorage and the injected accounts, so the
      // page comes back as Connect after Next was already held. Retry only when
      // performance.timeOrigin changes. A same-document failure stays failed.
      let documentOrigin = await page.evaluate(() => performance.timeOrigin)
      for (let attempt = 0; attempt < 3 && !switched; attempt += 1) {
        try {
          const deadline = Date.now() + 20_000
          let held = 0
          let connectArmed = true
          while (Date.now() < deadline) {
            const settled = await page.evaluate(() => {
              const reason = document.querySelector("[data-testid=footer-reason]")
              const button = document.querySelector("[data-testid=guided-footer] [data-action-button]")
              const connectButton = document.querySelector("[data-testid=journey-connect]")
              if (
                reason instanceof HTMLElement &&
                reason.isConnected &&
                reason.textContent === "" &&
                button instanceof HTMLButtonElement &&
                button.isConnected &&
                button.textContent === "Next"
              ) {
                return "next"
              }
              if (
                connectButton instanceof HTMLButtonElement &&
                connectButton.isConnected &&
                !connectButton.disabled &&
                connectButton.textContent === "Connect wallet"
              ) {
                return "connect"
              }
              return "waiting"
            })
            if (settled === "next") {
              held += 1
              connectArmed = true
            } else {
              held = 0
              if (settled === "connect" && connectArmed) {
                connectArmed = false
                await page.evaluate(() => {
                  const connectButton = document.querySelector("[data-testid=journey-connect]")
                  if (connectButton instanceof HTMLButtonElement && connectButton.isConnected && !connectButton.disabled) {
                    connectButton.click()
                  }
                })
              }
            }
            if (held >= 3) break
            await new Promise((resolve) => setTimeout(resolve, 200))
          }
          if (held < 3) throw new Error("Next did not stay available before the silent chain change")
          before = await reasonId(page)
          if (!before) throw new Error("Footer reason was not mounted")
          await page.bringToFront()
          const armed = await page.evaluate(() => {
            const reason = document.querySelector("[data-testid=footer-reason]")
            const button = document.querySelector("[data-testid=guided-footer] [data-action-button]")
            const ready =
              reason instanceof HTMLElement &&
              reason.isConnected &&
              reason.textContent === "" &&
              button instanceof HTMLButtonElement &&
              button.isConnected &&
              button.textContent === "Next" &&
              typeof window.__wallet?.setChain === "function"
            if (!ready) return false
            window.__wallet.setChain("0x1", false)
            return true
          })
          if (!armed) throw new Error("The wallet dropped before the silent chain change")
          const outcome = await page.waitForFunction(
            (switchText, connectText) => {
              const reason = document.querySelector("[data-testid=footer-reason]")
              if (!(reason instanceof HTMLElement) || !reason.isConnected) return ""
              if (reason.textContent === switchText) return "switch"
              if (reason.textContent === connectText) return "dropped"
              return ""
            },
            { timeout: 15_000 },
            SWITCH,
            CONNECT,
          )
          const value = await outcome.jsonValue()
          if (value === "switch") switched = true
          else throw new Error("Wallet session dropped after the silent chain change")
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error)
          let currentOrigin = documentOrigin
          try {
            currentOrigin = await page.evaluate(() => performance.timeOrigin)
          } catch {
            currentOrigin = documentOrigin
          }
          if (!layoutAttemptReloaded(documentOrigin, currentOrigin)) break
          documentOrigin = currentOrigin
        }
      }
      if (!switched) throw new Error(`Switch sentence did not appear (${lastError})`)
      expect(await reasonId(page)).toBe(before)
      const view = await measure(page)
      expect(view.reasonText).toBe(SWITCH)
      expect(view.actionText).toBe("Switch to Base Sepolia")
      expect(view.reasonSeen).toBe(true)
      expect(view.actionSeen).toBe(true)
      expect(view.reasonOverlapsActions).toBe(false)
      expect(view.footerOverlapsLegal).toBe(false)
      expect(view.pageOverflow).toBe(false)
      expect(view.footerOverflow).toBe(false)
    } finally {
      await closeFund(page)
    }
  }, 45_000)

  it("shows the empty-amount reason without overlap or overflow", async () => {
    const page = await openFund("0x14a34")
    try {
      const before = await reasonId(page)
      expect(before).not.toBe("")
      await connect(page)
      await setInput(page, "#create-payee", PAYEE)
      await clickNext(page)
      await completeBinding(page)
      await clickNext(page)
      await waitForReason(page, AMOUNT)
      expect(await reasonId(page)).toBe(before)
      const disabled = await page.evaluate(() => {
        const el = document.querySelector("[data-testid=guided-footer] [data-action-button]")
        return (
          el instanceof HTMLButtonElement &&
          el.isConnected &&
          el.getAttribute("aria-disabled") === "true" &&
          !el.disabled &&
          el.textContent === "Next"
        )
      })
      expect(disabled).toBe(true)
      const view = await measure(page)
      expect(view.reasonText).toBe(AMOUNT)
      expect(view.actionText).toBe("Next")
      expect(view.reasonSeen).toBe(true)
      expect(view.actionSeen).toBe(true)
      expect(view.actionsSeen).toBe(true)
      expect(view.reasonOverlapsActions).toBe(false)
      expect(view.footerOverlapsLegal).toBe(false)
      expect(view.pageOverflow).toBe(false)
      expect(view.footerOverflow).toBe(false)
    } finally {
      await closeFund(page)
    }
  }, 30_000)
})
