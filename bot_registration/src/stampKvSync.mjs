/**
 * Export the durable Agent BV stamp file store to the Worker KV layout.
 * Writes a wrangler kv bulk put JSON file, or an in-memory KV namespace object.
 * Does not deploy, does not call wrangler, and does not contact Cloudflare.
 * Verify-only: secret key fields are refused.
 */

import { access, writeFile } from "node:fs/promises";
import { assertVerifyOnly } from "./botIdentity.mjs";
import {
  KV_LAYOUT_KEY,
  buildKvLayoutFromRecords,
} from "./stampStore.mjs";
import { createFileStampStore } from "./stampFileStore.mjs";

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

export async function buildStampKvBulkFromStore(store) {
  if (!store || typeof store.listRecords !== "function") {
    refuse("bad_store", "A stamp store with listRecords is required.");
  }
  const records = await store.listRecords();
  assertVerifyOnly(records);
  let denylist = [];
  if (typeof store.loadDenylist === "function") {
    denylist = await store.loadDenylist();
  } else if (typeof store.snapshot === "function") {
    const snapshot = await store.snapshot();
    denylist = snapshot?.denylist;
  }
  assertVerifyOnly(denylist);
  return buildKvLayoutFromRecords(records, denylist);
}

async function requireExistingStoreFile(storePath) {
  try {
    await access(storePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      refuse("stamp_store_missing", "Stamp store file is missing.");
    }
    throw err;
  }
}

export async function exportStampStoreToKvBulkFile(storePath, outPath) {
  if (!storePath || !outPath) {
    refuse("bad_args", "A stamp store path and an output path are required.");
  }
  await requireExistingStoreFile(storePath);
  const store = createFileStampStore(storePath);
  const built = await buildStampKvBulkFromStore(store);
  const bulk = built.entries.map((entry) => ({ key: entry.key, value: entry.value }));
  await writeFile(outPath, `${JSON.stringify(bulk, null, 2)}\n`, "utf8");
  return { layout: built.layout, entries: bulk, outPath };
}

export async function writeStampStoreToKvNamespace(store, kvNamespace) {
  if (!kvNamespace || typeof kvNamespace.put !== "function") {
    refuse("bad_kv", "A KV namespace object with put is required.");
  }
  const built = await buildStampKvBulkFromStore(store);
  for (const entry of built.entries) {
    if (entry.key === KV_LAYOUT_KEY) continue;
    await kvNamespace.put(entry.key, entry.value);
  }
  const marker = built.entries.find((entry) => entry.key === KV_LAYOUT_KEY);
  await kvNamespace.put(KV_LAYOUT_KEY, marker.value);
  return built.layout;
}

export function parseWranglerKvBulk(bulk) {
  const rows = typeof bulk === "string" ? JSON.parse(bulk) : bulk;
  if (!Array.isArray(rows)) {
    refuse("bad_store", "KV bulk JSON must be an array of key/value objects.");
  }
  return rows.map((row) => {
    if (!row || typeof row.key !== "string" || typeof row.value !== "string") {
      refuse("bad_store", "Each KV bulk row must have string key and value.");
    }
    return { key: row.key, value: row.value };
  });
}

export async function populateKvFromBulk(kvNamespace, bulk) {
  if (!kvNamespace || typeof kvNamespace.put !== "function") {
    refuse("bad_kv", "A KV namespace object with put is required.");
  }
  const rows = parseWranglerKvBulk(bulk);
  const marker = rows.find((row) => row.key === KV_LAYOUT_KEY);
  for (const row of rows) {
    if (row.key === KV_LAYOUT_KEY) continue;
    await kvNamespace.put(row.key, row.value);
  }
  if (marker) await kvNamespace.put(KV_LAYOUT_KEY, marker.value);
  return rows.length;
}
