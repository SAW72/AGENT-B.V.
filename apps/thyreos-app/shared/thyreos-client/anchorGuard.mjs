import { THYREOS_NETWORK } from "./network.mjs";
import { checkTxRecovery, checkNonceForRecovery, isStrictNonce, parseU64Nonce } from "./txRecovery.mjs";
/**
 * Cross-tab protection for sending the same anchor once.
 * Reusable by Thyreos browser apps.
 * No application-specific wording beyond the item noun passed by the caller.
 */

export const TESTNET_UNREACHABLE_TEXT =
  "The " + THYREOS_NETWORK.name + " can't be reached right now. Try again in a minute.";

export const DROP_TEXT = Object.freeze({
  notSent:
    "The connection to the " + THYREOS_NETWORK.name + " dropped before the transaction was sent. It is safe to try again.",
  unknown:
    "The connection to the " + THYREOS_NETWORK.name + " dropped. We couldn't confirm whether the transaction was sent. Check your earlier transactions before you try again.",
});

export function dropSentText(tx) {
  return "The connection to the " + THYREOS_NETWORK.name + " dropped, but transaction " + tx + " is on the chain. It was sent once.";
}

const hex64 = /^[0-9a-f]{64}$/;
function norm(value) {
  return String(value ?? "").trim().toLowerCase().replace(/^0x/, "");
}
function fill(template, nouns = {}, extra = {}) {
  const item = nouns.item || "stamp";
  const anchor = nouns.anchor || "anchor";
  const values = {
    item,
    anchor,
    Anchor: anchor.charAt(0).toUpperCase() + anchor.slice(1),
    anchored: nouns.anchored || "anchored",
    ...extra,
  };
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m));
}

export class AnchorGuardStopped extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "AnchorGuardStopped";
    this.code = "anchor_guard_stopped";
    this.friendly = message;
    Object.assign(this, details);
  }
}

/** Check one known transaction and verify its sender and commitment. */
export async function checkAnchorOnChain(client, { wallet, tx, commitment }) {
  const hash = norm(tx);
  if (!hex64.test(hash)) return { state: "unknown", tx: hash || null };
  try {
    const found = await client.getTransaction(hash);
    if (!found) return { state: "unknown", tx: hash };
    const payload = norm(found.payload);
    const sender = payload.length === 240 ? payload.slice(64, 128) : norm(found.sender);
    const foundCommitment = payload.length === 240 ? payload.slice(128, 192) : norm(found.commitment);
    const matches = sender === norm(wallet) && foundCommitment === norm(commitment);
    // Live unknown hashes are HTTP 200 with included false and no sender.
    // That reply means not found now. A matching pending record can still
    // carry included false with its sender and commitment.
    if (found.included === false && !matches) return { state: "not_found", tx: hash, transaction: found };
    if (!matches) {
      return { state: "unknown", tx: hash };
    }
    if (found.included === true) return { state: "included", tx: hash, transaction: found };
    return { state: "pending", tx: hash, transaction: found };
  } catch (err) {
    if (Number(err?.details?.status || err?.status) === 404) return { state: "not_found", tx: hash };
    return { state: "unknown", tx: hash };
  }
}

/**
 * The node API can look up a transaction hash and the sender's confirmed and
 * pending nonces. It cannot search for every transaction of a sender and commitment.
 */
export async function checkAnchorPresence(client, { wallet, record }) {
  let chain = null;
  if (record?.tx) {
    chain = await checkAnchorOnChain(client, { wallet, tx: record.tx, commitment: record.commitment });
    if (chain.state === "included") return chain;
  }
  let pending = null;
  try {
    const nonce = await client.getNonce(wallet);
    const raw = nonce?.raw || nonce || {};
    const pendingNonce = parseU64Nonce(raw.pending);
    const confirmedNonce = parseU64Nonce(raw.confirmed);
    if (pendingNonce != null && confirmedNonce != null) {
      pending = pendingNonce > confirmedNonce;
    }
  } catch {
    pending = null;
  }
  if (chain?.state === "pending") return { ...chain, senderPending: pending };
  if (!record) return { state: pending === null ? "unknown" : pending ? "sender_pending" : "no_known_transaction", tx: null, senderPending: pending };
  return {
    state: chain?.state || "unknown",
    tx: record.tx || null,
    senderPending: pending,
  };
}

const localQueues = new Map();
async function localLock(name) {
  const previous = localQueues.get(name) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  localQueues.set(name, tail);
  await previous;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
    if (localQueues.get(name) === tail) localQueues.delete(name);
  };
}

async function acquire(name, locks) {
  if (locks && typeof locks.request === "function") {
    return new Promise((resolve, reject) => {
      let acquired = false;
      Promise.resolve(locks.request(name, { mode: "exclusive" }, () => new Promise((release) => {
        acquired = true;
        let done = false;
        resolve({
          crossTab: true,
          release() {
            if (!done) { done = true; release(); }
          },
        });
      }))).catch((err) => {
        if (!acquired) reject(err);
      });
    });
  }
  const release = await localLock(name);
  return { crossTab: false, release };
}

export function recoveryApprovalCovers(approved, current) {
  if (!current || current.state === "read_failed") return false;
  if (!approved) return false;
  if (norm(approved.tx) !== norm(current.tx)) return false;
  const before = approved.state;
  const after = current.state;
  if (before === after) {
    if (after === "unknown" && approved.warned === false && (current.waitedEnough || current.savedNonce === null)) return false;
    return true;
  }
  // A warning that both could land also covers a transaction that can no longer land.
  if (before === "unknown" && after === "never_lands") return true;
  return false;
}

export function createAnchorGuard({
  namespace = "thyreos",
  storage,
  locks,
  client,
  confirm = (message) => globalThis.confirm(message),
  nouns = {},
  strictPersistence = false,
  asyncConfirmation = false,
  saveFailedText = "",
  txRecovery = false,
} = {}) {
  const getStorage = () => (storage !== undefined ? storage : globalThis.localStorage);
  const getLocks = () => (locks !== undefined ? locks : globalThis.navigator?.locks);
  const keyFor = (wallet, stamp) => namespace + "-anchor-send:" + norm(wallet) + ":" + String(stamp ?? "");

  const pendingKey = namespace + "-anchor-pending";
  function readPending() {
    try {
      const list = JSON.parse(getStorage().getItem(pendingKey) || "[]");
      return Array.isArray(list) ? list.filter((e) => e && typeof e.key === "string") : [];
    } catch {
      return [];
    }
  }
  function setPending(entryKey, entry) {
    const list = readPending().filter((e) => e.key !== entryKey);
    if (entry) list.push({ key: entryKey, ...entry });
    if (list.length) getStorage().setItem(pendingKey, JSON.stringify(list));
    else getStorage().removeItem(pendingKey);
  }

  function findConsumerTx(wallet, savedNonce, originalTx) {
    if (!isStrictNonce(savedNonce)) return "";
    const owner = norm(wallet);
    const original = norm(originalTx);
    const consider = (record) => {
      if (!record || typeof record !== "object") return "";
      const hash = norm(record.tx || record.anchorTx);
      if (!hex64.test(hash) || hash === original) return "";
      const recordWallet = norm(record.wallet || record.sender || "");
      if (recordWallet && recordWallet !== owner) return "";
      const nonce = record.nonce ?? record.anchorNonce;
      const saved = parseU64Nonce(savedNonce);
      const found = parseU64Nonce(nonce);
      if (saved == null || found == null || found !== saved) return "";
      return hash;
    };
    try {
      for (const entry of readPending()) {
        const found = consider(entry);
        if (found) return found;
      }
    } catch {
      // Other saved records may still name the consuming transaction.
    }
    const storage = getStorage();
    if (storage && typeof storage.key === "function" && Number.isInteger(storage.length)) {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (!key || !String(key).startsWith(namespace + "-anchor-send:")) continue;
        try {
          const found = consider(JSON.parse(storage.getItem(key) || "null"));
          if (found) return found;
        } catch {
          // A damaged record cannot name the consuming transaction.
        }
      }
    }
    try {
      const marker = JSON.parse(storage?.getItem(namespace + "-anchor-marker") || "null");
      const entries = !marker ? [] : Array.isArray(marker)
        ? marker
        : [marker, ...(Array.isArray(marker.otherMarkers) ? marker.otherMarkers : [])];
      for (const entry of entries) {
        const found = consider(entry);
        if (found) return found;
      }
    } catch {
      // A damaged marker cannot name the consuming transaction.
    }
    try {
      const store = JSON.parse(storage?.getItem(namespace + "-rewards-reservations") || "{}");
      if (store && typeof store === "object" && !Array.isArray(store)) {
        for (const [id, record] of Object.entries(store)) {
          let sender = "";
          try { sender = JSON.parse(id)?.sender || ""; } catch { sender = ""; }
          const found = consider({
            ...record,
            wallet: record?.wallet || record?.sender || sender,
            tx: record?.anchorTx,
            nonce: record?.anchorNonce,
          });
          if (found) return found;
        }
      }
    } catch {
      // A damaged reservation store cannot name the consuming transaction.
    }
    return "";
  }

  function read(wallet, stamp) {
    try {
      const raw = getStorage().getItem(keyFor(wallet, stamp));
      if (raw == null) return { ok: true, record: null, raw: null };
      const record = JSON.parse(raw);
      if (!record || typeof record !== "object" || !["sending", "sent", "unknown"].includes(record.status)) {
        return { ok: false, record: null, raw };
      }
      return { ok: true, record, raw };
    } catch {
      return { ok: false, record: null, raw: null };
    }
  }

  /**
   * begin() takes the lock and re-reads shared storage.
   * The caller must call finish(), fail(), or end().
   *
   * approved: the caller already asked the user in this same action.
   * approvedSnapshot: storage snapshot taken before that earlier question;
   *   approval only covers that snapshot.
   */
  async function begin({
    wallet,
    stamp,
    commitment,
    approved = false,
    approvedSnapshot = undefined,
    legacy = null,
    legacyPrompt = "",
    label = "",
    approvedRecovery = null,
  }) {
    const owner = norm(wallet);
    const key = keyFor(owner, stamp);
    let lock;
    try {
      lock = await acquire(key, getLocks());
    } catch {
      const release = await localLock(key);
      lock = { crossTab: false, release };
    }
    let ended = false;
    const end = () => {
      if (!ended) {
        ended = true;
        lock.release();
      }
    };

    try {
      const saved = read(owner, stamp);
      let previous = saved.record;
      const previousRaw = saved.raw;
      if (!previous && saved.ok && legacy) previous = legacy;
      const approvalCovers =
        approved && (approvedSnapshot === undefined || approvedSnapshot === previousRaw);

      let recovery = null;
      let presence;
      if (txRecovery && previous?.tx) {
        recovery = await checkTxRecovery(client, {
          wallet: owner,
          tx: previous.tx,
          commitment: previous.commitment,
          savedNonce: previous.nonce,
          sentAt: previous.sentAt ?? previous.updatedAt,
          consumerTx: findConsumerTx(owner, previous.nonce, previous.tx),
        });
        if (recovery.state === "read_failed") {
          end();
          return { proceed: false, reason: "read_failed", previous, presence: { state: "unknown", tx: previous.tx }, release: end };
        }
        if (recovery.state === "settling") {
          end();
          return {
            proceed: false,
            reason: "settling",
            previous,
            presence: { state: "settling", tx: previous.tx, recovery: "settling", waitedEnough: recovery.waitedEnough, savedNonce: recovery.savedNonce },
            release: end,
          };
        }
        presence = {
          state: recovery.state === "confirmed" ? "included" : recovery.state === "never_lands" ? "never_lands" : "pending",
          tx: recovery.tx,
          transaction: recovery.transaction,
          recovery: recovery.state,
          waitedEnough: recovery.waitedEnough,
          savedNonce: recovery.savedNonce,
        };
      } else {
        presence = await checkAnchorPresence(client, { wallet: owner, record: previous });
      }

      let prompt = "";
      if (!saved.ok) {
        prompt = "This browser couldn't read its saved record of this {item}, so it can't tell whether it was already {anchored}. Check your earlier transactions before you continue. {Anchor} it again? This sends a new transaction. Cancel sends nothing.";
      } else if (previous) {
        if (presence.state === "included") {
          prompt = "This {item} was already {anchored} as transaction {tx}. {Anchor} it again? This sends a new transaction. Cancel sends nothing.";
        } else if (presence.state === "never_lands") {
          prompt = "Transaction {tx} can never land on the " + THYREOS_NETWORK.name + ", because another transaction from this wallet used its transaction number. This {item} was not {anchored} by that transaction. {Anchor} it again? This sends a new transaction. Cancel sends nothing.";
        } else if (presence.state === "pending") {
          prompt = "Transaction {tx} for this {item} is still pending. {Anchor} it again? This sends a new transaction. Cancel sends nothing.";
        } else {
          prompt = "This {item} may already have been sent, and we couldn't confirm its state on the " + THYREOS_NETWORK.name + ". Check your earlier transactions before you continue. {Anchor} it again? This sends a new transaction. Cancel sends nothing.";
        }
      }

      if (recovery && recovery.state === "unknown" && (recovery.waitedEnough || recovery.savedNonce === null)) {
        prompt = "We couldn't confirm whether transaction {tx} for this {item} landed on the " + THYREOS_NETWORK.name + ". It can still land. If you {anchor} it again, both transactions could land. {Anchor} it again? This sends a new transaction. Cancel sends nothing.";
      }
      if (saved.ok && !saved.record && legacy && legacyPrompt && (!recovery || recovery.state === "unknown")) prompt = legacyPrompt;

      let covered = approvalCovers;
      if (recovery && txRecovery && approvedRecovery) {
        covered = approvalCovers && recoveryApprovalCovers(approvedRecovery, recovery);
      }
      const wantsPrompt = Boolean(prompt) && !covered;
      if (wantsPrompt) {
        const text = fill(prompt, nouns, { tx: presence.tx || previous?.tx || "" });
        const answer = asyncConfirmation ? await confirm(text) : confirm(text);
        if (answer !== true) {
          end();
          return { proceed: false, previous, presence, release: end };
        }
        if (asyncConfirmation && read(owner, stamp).raw !== previousRaw) {
          end();
          return { proceed: false, reason: "changed", previous, presence, release: end };
        }
      }

      let storageApproved = false;
      if (!lock.crossTab) {
        const text = fill(
          "This browser can't coordinate with other tabs, so it can't be sure another tab isn't sending this {item}. Check your other tabs. {Anchor} it anyway? This sends a new transaction. Cancel sends nothing.",
          nouns,
        );
        const answer = asyncConfirmation ? await confirm(text) : confirm(text);
        if (answer !== true) {
          end();
          return { proceed: false, previous, presence, release: end };
        }
        if (asyncConfirmation && read(owner, stamp).raw !== previousRaw) {
          end();
          return { proceed: false, reason: "changed", previous, presence, release: end };
        }
      }

      if (txRecovery && previous && !previous.tx) {
        if (await checkNonceForRecovery(client, owner) === "read_failed") {
          end();
          return { proceed: false, reason: "read_failed", previous, presence, release: end };
        }
      }

      const pendingBefore = readPending().find((e) => e.key === key) || null;
      let record = {
        status: "sending",
        wallet: owner,
        commitment: norm(commitment),
        tx: null,
        nonce: null,
        attempt: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random(),
        updatedAt: Date.now(),
      };

      const write = () => {
        getStorage().setItem(key, JSON.stringify(record));
        setPending(key, { ...record, stamp: String(stamp ?? ""), label: String(label || stamp || "") });
      };
      const restore = () => {
        try {
          const current = read(owner, stamp);
          if (current.record && current.record.attempt !== record.attempt) return;
          if (previousRaw == null) getStorage().removeItem(key);
          else getStorage().setItem(key, previousRaw);
          setPending(key, pendingBefore ? { key: undefined, ...pendingBefore } : null);
        } catch {
          // Keep the saved state; a retry will ask.
        }
      };

      try {
        write();
      } catch {
        if (strictPersistence) {
          restore();
          end();
          return { proceed: false, reason: "save", previous, presence, release: end };
        }
        if (!approved) {
          const text = fill(
            "This browser couldn't save that this {item} is being sent. If you continue and the page closes, it may not remember this transaction. {Anchor} it anyway? This sends a new transaction. Cancel sends nothing.",
            nouns,
          );
          if (confirm(text) !== true) {
            end();
            return { proceed: false, previous, presence, release: end };
          }
        }
        storageApproved = true;
      }

      return {
        proceed: true,
        previous,
        presence,
        crossTab: lock.crossTab,
        beforeSubmit({ tx, nonce, commitment: sentCommitment }) {
          record = {
            ...record,
            status: "sending",
            tx: norm(tx),
            nonce: nonce ?? null,
            ...(txRecovery ? { sentAt: Date.now() } : {}),
            commitment: norm(sentCommitment || record.commitment),
            updatedAt: Date.now(),
          };
          try {
            write();
          } catch (err) {
            if (!storageApproved) {
              throw Object.assign(new Error(strictPersistence && saveFailedText
                ? saveFailedText
                : "This browser couldn't save the transaction before sending it. Nothing was sent."), {
                sendState: "not_sent",
                storageFailure: true,
              });
            }
          }
        },
        sent(tx) {
          record = { ...record, status: "sent", tx: norm(tx), updatedAt: Date.now() };
          try { write(); } catch {
            // The earlier "sending" record remains and a retry checks the chain.
          }
          end();
        },
        async failed(err) {
          try {
            if (err?.sendState === "not_sent" || (err?.code === "node_connection_dropped" && err.submitted === "not_sent")) {
              restore();
              return { state: "not_sent", tx: null };
            }
            record = { ...record, status: "unknown", updatedAt: Date.now() };
            try { write(); } catch {
              // Keep "sending".
            }
            return { state: "unknown", tx: record.tx };
          } finally {
            end();
          }
        },
        release: end,
      };
    } catch (err) {
      end();
      throw err;
    }
  }

  /** Classify a failed send by checking the chain. A missing hash never proves it was not sent. */
  async function resolveDrop(err, { wallet, tx, commitment }) {
    const hash = norm(tx || err?.tx || "");
    if (hex64.test(hash)) {
      const found = await checkAnchorOnChain(client, { wallet, tx: hash, commitment });
      if (found.state === "included") {
        return { state: "sent", tx: hash, message: dropSentText(hash), transaction: found.transaction };
      }
    }
    if (err?.sendState === "not_sent") {
      return { state: "not_sent", tx: hash || null, message: DROP_TEXT.notSent };
    }
    return { state: "unknown", tx: hash || null, message: DROP_TEXT.unknown };
  }

  /** Convenience wrapper for other apps. */
  async function run(options, send) {
    const lease = await begin(options);
    if (!lease.proceed) return { sent: false, cancelled: true, previous: lease.previous, presence: lease.presence };
    try {
      const result = await send({ beforeSubmit: lease.beforeSubmit });
      lease.sent(result.tx);
      return { sent: true, ...result };
    } catch (err) {
      await lease.failed(err);
      throw err;
    } finally {
      lease.release();
    }
  }

  function settle(wallet, stamp, tx) {
    try {
      const key = keyFor(wallet, stamp);
      const entry = readPending().find((e) => e.key === key);
      if (entry && (!tx || norm(entry.tx) === norm(tx))) setPending(key, null);
    } catch {
      // Restoring later will check the chain again.
    }
  }

  /** Show and check pending sends without needing an unlocked wallet. */
  async function restorePending(onSaved = () => {}) {
    const pending = readPending();
    onSaved(pending.map((e) => ({ ...e, check: "checking" })));
    const results = [];
    for (const entry of pending) {
      let check = "unknown";
      let transaction = null;
      if (entry.tx) {
        const found = await checkAnchorOnChain(client, {
          wallet: entry.wallet,
          tx: entry.tx,
          commitment: entry.commitment,
        });
        transaction = found.transaction || null;
        if (found.state === "included") check = "confirmed";
        else if (found.state === "pending") check = "waiting";
        else if (found.state === "not_found" && (entry.status === "sent" || entry.status === "sending")) check = "unknown";
      }
      // A known accepted transaction that is not yet visible is still waiting.
      if (check === "unknown" && entry.status === "sent" && entry.tx) {
        let reachable = false;
        try {
          await client.getNonce(entry.wallet);
          reachable = true;
        } catch {
          reachable = false;
        }
        if (reachable) check = "waiting";
      }
      if (check === "confirmed") {
        try {
          const current = JSON.parse(getStorage().getItem(entry.key) || "null");
          if (current && current.attempt === entry.attempt) {
            getStorage().setItem(entry.key, JSON.stringify({ ...current, status: "sent", tx: entry.tx }));
          }
          const still = readPending().find((e) => e.key === entry.key);
          if (still && still.attempt === entry.attempt) setPending(entry.key, null);
        } catch {
          // The chain already confirmed it.
        }
      }
      results.push({ ...entry, check, transaction });
    }
    return results;
  }

  return {
    begin,
    run,
    resolveDrop,
    settle,
    restorePending,
    pending: readPending,
    snapshot(wallet, stamp) {
      return read(wallet, stamp).raw;
    },
    read,
    keyFor,
    findConsumerTx,
  };
}
