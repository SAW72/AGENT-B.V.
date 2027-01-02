#!/usr/bin/env node
/**
 * Operator-only upload of a stamp-store KV bulk file to a Cloudflare KV namespace.
 * There is no HTTP write path on the stamp-store Worker; this script is the only
 * upload path. It validates the bulk file, refuses any secret-looking field, and
 * runs `wrangler kv bulk put` only with --upload and the matching confirmation.
 * Without --upload it is a dry run. Testnet only. Never prints tokens.
 */

import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWranglerKvBulk } from "../src/stampKvSync.mjs";
import { KV_LAYOUT_KEY } from "../src/stampStore.mjs";

export const TESTNET_KV_NAMESPACE_ID = "24dee59c82ed4f14bf2d8ea101cc9fc8";
const SECRET_KEY = /secret|private|seed|mnemonic|priv_?key/i;

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

function usage() {
  return `Usage: node scripts/upload-stamp-store-kv.mjs --bulk <bulk.json> --namespace-id <id> [--upload --operator-confirm upload-<namespace-id>]

Validates a wrangler kv bulk put file produced by sync-stamp-store-kv.mjs and,
only with --upload and --operator-confirm upload-<namespace-id>, uploads it with
wrangler kv bulk put --remote. Dry run by default. Refuses --broadcast.`;
}

export function scanForSecrets(value, trail = "$") {
  const hits = [];
  if (Array.isArray(value)) {
    value.forEach((item, i) => hits.push(...scanForSecrets(item, `${trail}[${i}]`)));
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) hits.push(`${trail}.${key}`);
      hits.push(...scanForSecrets(child, `${trail}.${key}`));
    }
  }
  return hits;
}

export function validateBulk(text) {
  const rows = parseWranglerKvBulk(text);
  if (rows.length === 0) refuse("bad_store", "Bulk file is empty.");
  const keys = new Set();
  for (const row of rows) {
    if (keys.has(row.key)) refuse("bad_store", `Duplicate key ${row.key}.`);
    keys.add(row.key);
    if (!/^(layout:agentbv-stamp-kv|denylist:agentbv-stamp-kv|(fp|addr):[0-9a-f]{64}|bot:.+)$/.test(row.key)) {
      refuse("bad_store", `Unexpected key ${row.key}.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      refuse("bad_store", `Value for ${row.key} is not JSON.`);
    }
    const hits = scanForSecrets(parsed);
    if (hits.length > 0) refuse("secret_field_refused", `Secret-looking field in ${row.key}.`);
  }
  if (!keys.has(KV_LAYOUT_KEY)) refuse("bad_store", "Bulk file has no layout marker.");
  if (rows[rows.length - 1].key !== KV_LAYOUT_KEY) refuse("bad_store", "Layout marker must be last.");
  const layout = JSON.parse(rows[rows.length - 1].value);
  if (layout.version !== 2 || layout.layout !== "agentbv-stamp-kv/v2") {
    refuse("bad_store", "Bulk file is not the v2 layout.");
  }
  return { rows, layout };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--upload") out.upload = true;
    else if (arg === "--broadcast") refuse("broadcast_refused", "Refusing --broadcast. This upload is testnet only.");
    else if (["--bulk", "--namespace-id", "--operator-confirm"].includes(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) refuse("bad_args", `Missing value for ${arg}`);
      out[arg.slice(2)] = value;
      i += 1;
    } else refuse("bad_args", `Unknown argument ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.bulk || !args["namespace-id"]) {
    process.stdout.write(`${usage()}\n`);
    process.exit(args.help ? 0 : 1);
  }
  const namespaceId = args["namespace-id"];
  if (namespaceId !== TESTNET_KV_NAMESPACE_ID) {
    refuse(
      "namespace_refused",
      "Refusing upload target: only the testnet KV namespace " + TESTNET_KV_NAMESPACE_ID +
        " (agentbv-stamp-store-testnet) is allowed.",
    );
  }
  const { rows, layout } = validateBulk(await readFile(args.bulk, "utf8"));
  const summary = {
    ok: true,
    dryRun: !args.upload,
    namespaceId,
    keys: rows.length,
    recordCount: layout.recordCount,
    denylistCount: layout.denylistCount,
    generation: layout.generation,
  };
  if (!args.upload) {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return;
  }
  if (args["operator-confirm"] !== `upload-${namespaceId}`) {
    refuse("confirm_required", `Pass --operator-confirm upload-${namespaceId} to upload.`);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const config = path.resolve(here, "../stamp_store_worker/wrangler.jsonc");
  const env = { ...process.env };
  if (env.CLOUDFLARE_WORKERS_TOKEN) {
    env.CLOUDFLARE_API_TOKEN = env.CLOUDFLARE_WORKERS_TOKEN;
  }
  const result = spawnSync(
    "npx",
    ["wrangler", "kv", "bulk", "put", path.resolve(args.bulk), "--namespace-id", namespaceId, "--remote", "--config", config],
    { stdio: "inherit", env },
  );
  if (result.status !== 0) refuse("upload_failed", `wrangler exited with ${result.status}.`);
  process.stdout.write(`${JSON.stringify({ ...summary, dryRun: false, uploaded: true })}\n`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`${err.code || "upload_failed"}: ${err.message}\n`);
    process.exit(1);
  });
}
