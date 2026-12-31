import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const PINNED_RATE_LIMITERS = [
  { name: "RELAY_RATE_LIMITER", namespace_id: "1001", simple: { limit: 1200, period: 60 } },
  { name: "FAUCET_RATE_LIMITER", namespace_id: "1011", simple: { limit: 30, period: 60 } },
  { name: "SESSION_RATE_LIMITER", namespace_id: "1021", simple: { limit: 60, period: 60 } },
];

function stripJsoncComments(text) {
  let out = "";
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

describe("rate limiter namespace ids", () => {
  it("pins each wrangler rate limiter name to its unique namespace_id", () => {
    const raw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    const config = JSON.parse(stripJsoncComments(raw));
    const ratelimits = config.ratelimits || [];
    assert.deepEqual(
      ratelimits.map((entry) => ({
        name: entry.name,
        namespace_id: entry.namespace_id,
        simple: { limit: entry.simple?.limit, period: entry.simple?.period },
      })),
      PINNED_RATE_LIMITERS,
    );
    const namespaceIds = ratelimits.map((entry) => entry.namespace_id);
    assert.equal(new Set(namespaceIds).size, namespaceIds.length);
    const faucet = ratelimits.find((entry) => entry.name === "FAUCET_RATE_LIMITER");
    assert.equal(faucet?.simple?.limit, 30);
    assert.equal(faucet?.simple?.period, 60);
    assert.equal(config.vars?.RELAY_FAUCET_RATE_LIMIT, "30");
  });
});
