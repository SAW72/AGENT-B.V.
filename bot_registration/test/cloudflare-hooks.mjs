import { pathToFileURL } from "node:url";
import path from "node:path";

const testDir = path.dirname(new URL(import.meta.url).pathname);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:sockets") {
    return {
      url: pathToFileURL(path.join(testDir, "cloudflare-sockets-stub.mjs")).href,
      shortCircuit: true,
    };
  }
  if (specifier === "cloudflare:workers") {
    return {
      url: pathToFileURL(path.join(testDir, "cloudflare-workers-stub.mjs")).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
