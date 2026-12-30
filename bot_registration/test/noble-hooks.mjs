import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const appRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === "@noble/hashes/sha3" ||
    specifier === "@noble/hashes/sha3.js"
  ) {
    const resolved = require.resolve("@noble/hashes/sha3.js", { paths: [appRoot] });
    return { url: pathToFileURL(resolved).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
