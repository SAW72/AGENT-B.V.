import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appRoot, "../..");
const hashes = JSON.parse(readFileSync(path.join(appRoot, "vendor/HASHES.json"), "utf8"));

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

describe("vendored stamp and network seam copies", () => {
  it("matches recorded sha256 values and repo originals when present", () => {
    const vendorSeam = path.join(appRoot, "vendor/networkSeam.mjs");
    const vendorStamp = path.join(appRoot, "vendor/stamp_v1.py");
    assert.equal(sha256(vendorSeam), hashes["networkSeam.mjs"]);
    assert.equal(sha256(vendorStamp), hashes["stamp_v1.py"]);

    const repoSeam = path.join(repoRoot, "claim-relayer/networkSeam.mjs");
    const repoStamp = path.join(repoRoot, "cross_chain/stamp_v1.py");
    if (existsSync(repoSeam)) {
      assert.equal(readFileSync(vendorSeam, "utf8"), readFileSync(repoSeam, "utf8"));
    }
    if (existsSync(repoStamp)) {
      assert.equal(readFileSync(vendorStamp, "utf8"), readFileSync(repoStamp, "utf8"));
    }
  });
});
