/**
 * Node-only file backend for the Agent BV stamp store.
 * Workers must import stampStore.mjs, not this module.
 * Verify-only: secret key fields are refused on every load and write.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { assertVerifyOnly } from "./botIdentity.mjs";
import { emptyState, parseState, wrapStore } from "./stampStore.mjs";

export function createFileStampStore(filePath) {
  if (!filePath || typeof filePath !== "string") {
    throw Object.assign(new Error("A stamp store file path is required."), { code: "bad_store_path" });
  }
  const backend = {
    async read() {
      try {
        const raw = await readFile(filePath, "utf8");
        return parseState(raw);
      } catch (err) {
        if (err && err.code === "ENOENT") return emptyState();
        throw err;
      }
    },
    async write(state) {
      assertVerifyOnly(state);
      await mkdir(dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await rename(tmp, filePath);
    },
  };
  return wrapStore(backend);
}
