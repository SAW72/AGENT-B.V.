import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const PINNED_RATE_LIMITER_NAMESPACE_IDS = {
  RELAY_RATE_LIMITER: "1001",
  FAUCET_RATE_LIMITER: "1011",
  SESSION_RATE_LIMITER: "1021",
};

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
    assert.match(raw, /\/\//);
    const config = JSON.parse(stripJsoncComments(raw));
    const mapping = Object.fromEntries(
      (config.ratelimits || []).map((entry) => [entry.name, entry.namespace_id]),
    );
    assert.deepEqual(mapping, PINNED_RATE_LIMITER_NAMESPACE_IDS);
  });
});
