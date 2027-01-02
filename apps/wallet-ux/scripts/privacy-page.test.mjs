import { existsSync, readFileSync } from "node:fs"
import { JSDOM } from "jsdom"
import { describe, expect, it } from "vitest"

const landing = new URL("../landing/", import.meta.url)

describe("landing privacy notice", () => {
  it("exists and is linked from the landing page footers", () => {
    expect(existsSync(new URL("legal/privacy/index.html", landing))).toBe(true)
    const page = new JSDOM(readFileSync(new URL("legal/privacy/index.html", landing), "utf8")).window.document
    const notice = page.querySelector("#privacy-notice")
    expect(notice).not.toBeNull()

    const markdown = readFileSync(new URL("../../../PRIVACY.md", import.meta.url), "utf8")
    const expected = markdown
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .split("\n")
      .filter((line) => line.trim() !== "---" && !/^\|[ :|-]+\|$/.test(line.trim()))
      .map((line) => line.replace(/^#{1,6} /, "").replace(/^- /, "").replace(/\*\*/g, ""))
      .map((line) => (line.startsWith("|") ? line.split("|").join(" ") : line))
      .join(" ")
    expect((notice?.textContent ?? "").replace(/\s/g, "")).toBe(expected.replace(/\s/g, ""))

    for (const file of [
      "index.html",
      "testers/index.html",
      "legal/tester-privacy/index.html",
      "legal/tester-terms/index.html",
      "legal/tester-sanctions/index.html",
    ]) {
      const doc = new JSDOM(readFileSync(new URL(file, landing), "utf8")).window.document
      expect(doc.querySelector('footer a[href="/legal/privacy/"]'), file).not.toBeNull()
    }
  })
})
