import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REWARD_MESSAGE_TEXT, AGENT_BV_NOUNS, fillNouns } from "../src/rewardsMessages.mjs";

const ROOT = path.resolve(new URL(".", import.meta.url).pathname, "..");

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full));
    else if (/\.(mjs|js|html)$/.test(name)) out.push(full);
  }
  return out;
}

// A distinctive fragment of each rewards message, with nouns filled for Agent BV.
function fragment(text) {
  const filled = fillNouns(text, AGENT_BV_NOUNS, { tx: "", detail: "", status: "", rule: "", amount: "" });
  return filled.replace(/\s+/g, " ").trim();
}

describe("rewards message texts live only in src/rewardsMessages.mjs", () => {
  it("no rewards message text appears outside the shared module", () => {
    const texts = Object.values(REWARD_MESSAGE_TEXT).map(fragment).filter((t) => t.length >= 12);
    assert.ok(texts.length >= 15, "table has messages");
    const offenders = [];
    for (const file of [...files(path.join(ROOT, "src")), ...files(path.join(ROOT, "public"))]) {
      if (file.endsWith(path.join("src", "rewardsMessages.mjs"))) continue;
      if (file.endsWith(path.join("public", "app.bundle.js"))) continue; // built from src, including the module
      const body = readFileSync(file, "utf8").replace(/\s+/g, " ");
      for (const text of texts) {
        if (body.includes(text)) offenders.push(`${path.relative(ROOT, file)}: ${text}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("the unused saved-without-reward retry text is gone", () => {
    assert.equal("SAVED_WITHOUT_REWARD_RETRY" in REWARD_MESSAGE_TEXT, false);
  });
});
