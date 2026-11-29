// Durable cap. One insert per (bot_id, epoch_index). A second kind in the
// same epoch, or any window whose interval still covers now, is refused.
// Rows are append-only. Nothing in this file accepts an arbitrator override.

import { CHAIN_ID_NUMBER, PENDING_DISPUTE_CAP, PENDING_DISPUTE_HARD_RULE, Phase1BindingError } from "./bindingConfig.mjs";

export const MIGRATION_NAME = "0002_phase1_pending_dispute.sql";

const INSERT_WINDOW = `INSERT INTO phase1_pending_dispute_windows (
  bot_id, epoch_index, epoch_length_seconds, kind, opened_at, chain_id
)
SELECT ?, ?, ?, ?, ?, ?
WHERE NOT EXISTS (
  SELECT 1 FROM phase1_pending_dispute_windows
  WHERE bot_id = ?
    AND ? >= epoch_index * epoch_length_seconds
    AND ? < (epoch_index + 1) * epoch_length_seconds
)`;

const SELECT_BLOCKING = `SELECT kind, epoch_index, epoch_length_seconds, opened_at
FROM phase1_pending_dispute_windows
WHERE bot_id = ?
  AND (
    epoch_index = ?
    OR (
      ? >= epoch_index * epoch_length_seconds
      AND ? < (epoch_index + 1) * epoch_length_seconds
    )
  )
LIMIT 1`;

/**
 * @param {unknown} db
 */
function database(db) {
  if (!db || typeof db !== "object" || typeof /** @type {{ prepare?: unknown }} */ (db).prepare !== "function") {
    throw new Phase1BindingError("D1_UNCONFIGURED", "Pending dispute storage is unset.");
  }
  return /** @type {{ prepare: (sql: string) => { bind: (...args: unknown[]) => { run: () => Promise<unknown>, first: () => Promise<unknown> } } }} */ (db);
}

/**
 * @param {unknown} error
 */
function errorText(error) {
  return String(error && typeof error === "object" && "message" in error ? error.message : error || "");
}

/**
 * @param {unknown} row
 */
function windowFrom(row) {
  if (!row || typeof row !== "object") return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  return {
    kind: String(record.kind),
    epochIndex: String(record.epoch_index),
    epochLengthSeconds: Number(record.epoch_length_seconds),
    openedAt: String(record.opened_at),
  };
}

/**
 * @param {unknown} db
 * @param {string} botId
 * @param {bigint} epochIndex
 * @param {bigint} nowSeconds
 */
async function findBlocking(db, botId, epochIndex, nowSeconds) {
  const store = database(db);
  const epochNumber = Number(epochIndex);
  const nowNumber = Number(nowSeconds);
  const row = await store.prepare(SELECT_BLOCKING).bind(botId, epochNumber, nowNumber, nowNumber).first();
  return windowFrom(row);
}

/**
 * @param {unknown} db
 * @param {{ botId: string, kind: string, epochIndex: bigint, epochLengthSeconds: bigint, nowSeconds: bigint }} input
 */
export async function openPendingDisputeWindow(db, input) {
  const store = database(db);
  const epochNumber = Number(input.epochIndex);
  const lengthNumber = Number(input.epochLengthSeconds);
  const nowNumber = Number(input.nowSeconds);
  if (!Number.isSafeInteger(epochNumber) || !Number.isSafeInteger(lengthNumber) || !Number.isSafeInteger(nowNumber)) {
    throw new Phase1BindingError("INVALID_TIMESTAMP", "Epoch timestamp must be a non-negative unix time in seconds.");
  }
  try {
    const result = await store.prepare(INSERT_WINDOW).bind(
      input.botId,
      epochNumber,
      lengthNumber,
      input.kind,
      nowNumber,
      CHAIN_ID_NUMBER,
      input.botId,
      nowNumber,
      nowNumber,
    ).run();
    const changes = Number(/** @type {{ meta?: { changes?: number } }} */ (result)?.meta?.changes || 0);
    if (changes === 1) {
      return {
        ok: true,
        botId: input.botId,
        epochIndex: input.epochIndex.toString(),
        epochLengthSeconds: lengthNumber,
        kind: input.kind,
        openedAt: input.nowSeconds.toString(),
        cap: PENDING_DISPUTE_CAP,
        used: 1,
        hardRule: PENDING_DISPUTE_HARD_RULE,
      };
    }
  } catch (error) {
    if (!/UNIQUE/i.test(errorText(error))) {
      throw new Phase1BindingError("UPSTREAM_UNAVAILABLE", "Pending dispute cap could not be recorded.");
    }
  }
  const existing = await findBlocking(db, input.botId, input.epochIndex, input.nowSeconds);
  return {
    ok: false,
    code: "PENDING_DISPUTE_CAP",
    message: PENDING_DISPUTE_HARD_RULE,
    hardRule: PENDING_DISPUTE_HARD_RULE,
    cap: PENDING_DISPUTE_CAP,
    botId: input.botId,
    epochIndex: input.epochIndex.toString(),
    existingKind: existing ? existing.kind : null,
    window: existing,
  };
}

/**
 * @param {unknown} db
 * @param {{ botId: string, epochIndex: bigint, epochLengthSeconds: bigint, nowSeconds: bigint }} input
 */
export async function readPendingDisputeWindow(db, input) {
  database(db);
  const existing = await findBlocking(db, input.botId, input.epochIndex, input.nowSeconds);
  return {
    ok: true,
    botId: input.botId,
    epochIndex: input.epochIndex.toString(),
    epochLengthSeconds: Number(input.epochLengthSeconds),
    cap: PENDING_DISPUTE_CAP,
    used: existing ? 1 : 0,
    hardRule: PENDING_DISPUTE_HARD_RULE,
    window: existing,
  };
}
