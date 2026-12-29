#!/usr/bin/env node
/**
 * CLI: export the durable stamp JSON store to a wrangler kv bulk put file.
 * Does not deploy, does not run wrangler, and does not contact Cloudflare.
 * Secret keys are never printed, logged, or written.
 */

import { exportStampStoreToKvBulkFile } from "../src/stampKvSync.mjs";

function usage() {
  return `Usage: node scripts/sync-stamp-store-kv.mjs --store <file> --out <bulk.json>

Reads the batch issuer atomic JSON store and writes a wrangler kv bulk put
JSON array with layout:agentbv-stamp-kv, denylist:agentbv-stamp-kv, fp:,
bot:, and addr: keys. The layout marker is last in the file. This command
does not upload to Cloudflare. After an operator later runs wrangler kv
bulk put, wait for KV propagation before serving traffic. A missing source
store, empty file, truncated JSON, inconsistent marker, or corrupt denylist
is refused. A missing source is not exported as an empty roster.`;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--store" || arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw Object.assign(new Error(`Missing value for ${arg}`), { code: "bad_args" });
      }
      out[arg.slice(2)] = value;
      i += 1;
    } else if (arg === "--broadcast") {
      throw Object.assign(new Error("Refusing --broadcast. This sync is testnet only."), {
        code: "broadcast_refused",
      });
    } else {
      throw Object.assign(new Error(`Unknown argument ${arg}`), { code: "bad_args" });
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.store || !args.out) {
  process.stdout.write(`${usage()}\n`);
  process.exit(args.help ? 0 : 1);
}

try {
  const result = await exportStampStoreToKvBulkFile(args.store, args.out);
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      out: result.outPath,
      recordCount: result.layout.recordCount,
      addressCount: result.layout.addressCount,
      generation: result.layout.generation,
    })}\n`,
  );
} catch (err) {
  process.stderr.write(`${err.code || "sync_failed"}: ${err.message}\n`);
  process.exit(1);
}
