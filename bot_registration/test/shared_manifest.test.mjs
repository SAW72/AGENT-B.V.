import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { THYREOS_SHARED_LAYER_VERSION } from "../shared/thyreos-client/version.mjs";

const clientDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "shared",
  "thyreos-client",
);

describe("shared Thyreos client 1.3.0 manifest", () => {
  it("keeps version 1.3.0 and the required manifest hash", () => {
    assert.equal(THYREOS_SHARED_LAYER_VERSION, "1.3.0");
    const hashed = spawnSync("shasum", ["-a", "256", ...readdirSync(clientDir).sort()], {
      cwd: clientDir,
      encoding: "utf8",
    });
    assert.equal(hashed.status, 0, hashed.stderr);
    const manifest = spawnSync("shasum", ["-a", "256"], {
      encoding: "utf8",
      input: hashed.stdout,
    });
    assert.equal(manifest.status, 0, manifest.stderr);
    assert.equal(
      manifest.stdout.trim().split(/\s+/)[0],
      "d611d1ae3f0d591508dfe8d4471aa977d6f5fc7a4f80af7da0f8c9b8278abdae",
    );
    const names = readdirSync(clientDir).sort();
    assert.deepEqual(names, [
      "README.md",
      "client.mjs",
      "index.mjs",
      "relay.mjs",
      "version.mjs",
      "wallet.mjs",
    ]);
    for (const name of names) {
      assert.equal(readFileSync(path.join(clientDir, name)).includes(0), false);
    }
  });
});
