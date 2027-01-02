import { THYREOS_NETWORK } from "../shared/thyreos-client/network.mjs";
/**
 * One place that decides which rewards message to show.
 * The caller asks the rewards service for the real state first (GET the action,
 * GET the builder), then passes what the service said. Saved browser data is
 * never used to guess a reward's state. If the service could not confirm the
 * state, the message says so.
 *
 * nouns: { item: "stamp", items: "stamps", anchor: "anchor", anchored: "anchored" }
 */

export const AGENT_BV_NOUNS = Object.freeze({
  item: "stamp",
  items: "stamps",
  anchorNoun: "stamp",
});

export const REWARD_MESSAGE_TEXT = Object.freeze({
  RECORDED: "",
  FIRST_REWARD_PROCESSING:
    "Your first reward is still being processed, so this {item} was saved without a reward. Later {items} can earn rewards after it finishes.",
  FIRST_REWARD_EXPIRED_HELD:
    "An earlier reward reservation for this wallet expired, so this {item} was saved without a reward. Wait about 10 minutes, then {anchor} again to earn a reward. It can sometimes take longer.",
  EARLIER_RESERVATION_UNRESOLVED:
    "An earlier reward reservation for this wallet is still open, so this {item} was saved without a reward. To use that reservation, {anchor} the earlier {item} with its original details. Or wait for it to expire, which can take an hour or longer, then {anchor} again to earn a reward.",
  RESERVATION_EXPIRED_NOT_ANCHORED:
    "This reward reservation expired before it was used, so this {item} earned no reward. Wait about 10 minutes, then {anchor} again to earn a reward. It can sometimes take longer.",
  REWARD_LOST_EXPIRED:
    "This reward was lost because its reservation expired. Wait about 10 minutes, then {anchor} again to earn a reward. It can sometimes take longer.",
  REPORT_UNCONFIRMED:
    "{Item} {anchored}. We couldn't confirm the reward. {Anchor} this same {item} again in a minute to check it.",
  REPORT_UNCONFIRMED_SESSION_EXPIRED:
    "We couldn't confirm the reward because your session expired. Sign in again, then {anchor} this same {item} to check it.",
  SESSION_EXPIRED_BEFORE_ANCHOR:
    "Your rewards session expired, so this {item} was {anchored} without a reward. Sign in again, then {anchor} a new {item} to earn a reward.",
  SAVED_WITHOUT_REWARD_NEW:
    "This {item} was saved without a reward. {Anchor} a different {item} to earn a reward.",
  STATE_UNCONFIRMED:
    "We couldn't confirm the reward state with the rewards service. Try again in a minute.",
  STORAGE_FULL:
    "The {item} was {anchored}, but it couldn't be saved in this browser because browser storage is full. Keep this transaction hash: {tx}",
  RECOVERY_NEVER_LANDS_WARNING:
    "Transaction {tx} can never land on the " + THYREOS_NETWORK.name + ", because another transaction from this wallet used its transaction number. This {item} was not {anchored} by that transaction. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  RECOVERY_NEVER_LANDS_STOPPED:
    "Transaction {tx} can never land on the " + THYREOS_NETWORK.name + ", because another transaction from this wallet used its transaction number. This {item} was not {anchored} again.",
  RECOVERY_SETTLING:
    "Transaction {tx} is not found on the " + THYREOS_NETWORK.name + " right now. This wallet's transaction number is spent on the current tip and still settling. This attempt sent nothing. Try again after the chain settles.",
  RECOVERY_UNKNOWN_WARNING:
    "We couldn't confirm whether transaction {tx} for this {item} landed on the " + THYREOS_NETWORK.name + ". It can still land. If you {anchor} it again, both transactions could land. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  RECOVERY_READ_FAILED:
    "This browser couldn't read a valid answer from the " + THYREOS_NETWORK.name + ", so it can't tell whether this {item} was already {anchored}. This attempt sent nothing. Try again when the connection works.",
  RECOVERY_CHANGED:
    "The state of this {item}'s earlier transaction changed before sending. This attempt sent nothing. Check the earlier transaction and try again.",
  SAVE_FAILED_BEFORE_SEND:
    "This browser couldn't save a record of this {item}. This attempt sent nothing.",
  STORAGE_FULL_RETRY_WARNING:
    "This {item} was already {anchored} as transaction {tx}, but it couldn't be saved in this browser. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  FIRST_REWARD_PENDING_WARNING:
    "Your first reward is still being processed, so this {item} will not earn a reward.",
  EARLIER_UNANCHORED_WARNING:
    "An earlier reward reservation for this wallet was never matched to {a} {anchorNoun}. This {item} may be saved without a reward until the rewards service releases that reservation.",
  EARLIER_LOST_PREFIX: "An earlier {item} lost its reward: ",
  RESERVATION_UNCONFIRMED:
    "The rewards service did not confirm a reservation for this {item}. {Anchor} it without a reward?",
  NOT_ANCHORED_UNCONFIRMED:
    "The {item} was not {anchored} because the rewards service did not confirm a reservation. Try again in a minute.",
  UNREWARDED_DEFINITE: "This {item} is unrewarded. {detail}",
  RESERVATION_EXPIRED_THEN_UNREWARDED:
    "This reward reservation expired before it was used. This {item} is unrewarded. {detail}",
  SUBMISSION_NOT_RECORDED:
    "The {item} was {anchored}, but the reward submission was not recorded. {detail}",
  RECORDED_STATUS_NOT_LOADED:
    "The {item} was {anchored} and the reward was recorded, but the current reward status could not be loaded. {detail}",
  NO_REWARD_ACTION: "No reward action yet.",
  ACTION_STATE: "Action state: {status}",
  REWARD_LINE: "{rule}: {status} ({amount})",
  STORAGE_MAYBE_ANCHORED_WARNING:
    "Browser storage is full, so this browser cannot tell whether this {item} was already {anchored}. Check your earlier transactions before you continue. {Anchor} it anyway? This sends a new transaction. Cancel sends nothing.",
  STATE_UNCONFIRMED_ANCHORED:
    "{Item} {anchored}. We couldn't confirm the reward. {Anchor} this same {item} again in a minute to check it.",
  STATE_UNCONFIRMED_PENDING:
    "This transaction is still pending. We couldn't confirm the reward. Check this same {item} again in a minute.",
  ALREADY_ANCHORED_RETRY_WARNING:
    "This {item} was already {anchored} as transaction {tx} without a reward. {Anchor} it again to try for a reward? This sends a new transaction. Cancel sends nothing.",
  RESERVATION_RATE_LIMITED:
    "The rewards service is limiting reward requests. Wait {wait}, then try again. You can still {anchor} this {item} without a reward.",
  RESERVATION_RATE_LIMITED_CONFIRM:
    "The rewards service is limiting reward requests. Wait {wait}, then try again. {Anchor} this {item} without a reward now?",
  RESERVATION_RATE_LIMITED_ANCHORED:
    "This {item} was already {anchored}. The rewards service is limiting reward requests. Wait {wait}, then {anchor} this same {item} again to check it.",
  ALREADY_ANCHORED_UNCONFIRMED_RETRY_WARNING:
    "This {item} was already {anchored} as transaction {tx}. We couldn't confirm whether it earned a reward. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  ALREADY_ANCHORED_NOT_REPEATED:
    "This {item} was already {anchored} as transaction {tx}. It was not {anchored} again.",
  PENDING_UNCONFIRMED_RETRY_WARNING:
    "Transaction {tx} for this {item} is still pending. We couldn't confirm whether it earned a reward. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  PENDING_NOT_REPEATED:
    "Transaction {tx} for this {item} is still pending. This {item} was not {anchored} again.",
  UNKNOWN_MARKER_RETRY_WARNING:
    "This {item} may already have been sent, and we couldn't confirm its state on the " + THYREOS_NETWORK.name + ". Check your earlier transactions before you continue. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  UNREADABLE_DATA_RETRY_WARNING:
    "This browser couldn't read the saved data for this {item}. This {item} may already have been sent, and we couldn't confirm its state on the " + THYREOS_NETWORK.name + ". Check your earlier transactions before you continue. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  UNKNOWN_CHAIN_RETRY_WARNING:
    "This {item} may already have been sent as transaction {tx}, and we couldn't confirm its state on the " + THYREOS_NETWORK.name + ". Check your earlier transactions before you continue. {Anchor} it again? This sends a new transaction. Cancel sends nothing.",
  NONCE_REJECTED:
    "Another transaction from this wallet used the same transaction number. This {item} was not {anchored}, and it is safe to try again.",
  NONCE_REJECTED_REPEAT:
    "Another transaction from this wallet used the same transaction number. This attempt did not {anchor} this {item} again, and its earlier record is unchanged. It is safe to try again.",
  UNKNOWN_CHAIN_NOT_REPEATED:
    "This {item} may already have been sent as transaction {tx}, and we couldn't confirm its state. This {item} was not {anchored} again.",
});

function cap(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function fillNouns(template, nouns = AGENT_BV_NOUNS, extra = {}) {
  const item = nouns.item || "stamp";
  const values = {
    item,
    Item: cap(item),
    items: nouns.items || `${item}s`,
    anchor: nouns.anchor || "anchor",
    Anchor: cap(nouns.anchor || "anchor"),
    anchored: nouns.anchored || "anchored",
    anchorNoun: nouns.anchorNoun || item,
    a: /^[aeiou]/i.test(nouns.anchorNoun || item) ? "an" : "a",
    ...extra,
  };
  return String(template).replace(/\{(\w+)\}/g, (m, key) => (key in values ? String(values[key]) : m));
}

const PROCESSING_STATUSES = new Set(["pending", "review", "approved", "paying", "held"]);

function rewardStatuses(action) {
  return (Array.isArray(action?.rewards) ? action.rewards : []).map((r) => String(r?.status || ""));
}

function pastExpiry(action, nowMs) {
  const at = Date.parse(String(action?.expiresAt || ""));
  return Number.isFinite(at) && nowMs > at;
}

export function actionRecorded(action) {
  return Boolean(action && typeof action.tx === "string" && /^(0x)?[0-9a-f]{64}$/i.test(action.tx));
}

/**
 * Classify the wallet's first reward from actions read from the service.
 * actions: array of action objects from GET /v1/actions/{id}, or null if unreadable.
 * Returns "processing" | "reserved_open" | "expired_held" | "none" | "unknown".
 */
export function classifyFirstReward(actions, nowMs = Date.now()) {
  if (!Array.isArray(actions)) return "unknown";
  let sawReservedOpen = false;
  let sawExpiredHeld = false;
  for (const action of actions) {
    if (!action) return "unknown";
    const statuses = rewardStatuses(action);
    const status = String(action.status || "");
    if (statuses.some((s) => PROCESSING_STATUSES.has(s) && s !== "reserved") || PROCESSING_STATUSES.has(status)) {
      if (actionRecorded(action) || status !== "reserved") return "processing";
    }
    const reserved = statuses.includes("reserved") || status === "reserved";
    // The service derives "pending" when an action has a tx and an unfinished reward.
    if (reserved && actionRecorded(action) && !["paid", "partially_paid", "rejected", "expired"].includes(status)) {
      return "processing";
    }
    if (reserved && !actionRecorded(action)) {
      if (status === "expired" || statuses.includes("expired") || pastExpiry(action, nowMs)) sawExpiredHeld = true;
      else sawReservedOpen = true;
    }
  }
  if (sawReservedOpen) return "reserved_open";
  if (sawExpiredHeld) return "expired_held";
  return "none";
}

/**
 * Pick the message state for a reservation refused with first_action_in_progress.
 */
export function firstActionBlockedState(actions, nowMs = Date.now()) {
  const kind = classifyFirstReward(actions, nowMs);
  if (kind === "processing") return "FIRST_REWARD_PROCESSING";
  if (kind === "expired_held") return "FIRST_REWARD_EXPIRED_HELD";
  if (kind === "reserved_open") return "EARLIER_RESERVATION_UNRESOLVED";
  // The service did not show what caused the refusal, for example because the
  // first reward was released or paid between the two requests.
  return "STATE_UNCONFIRMED";
}

/**
 * Pick the message state for an expired reservation.
 * action: GET /v1/actions/{id} result, or null if unreadable.
 * rewardedAnchor: whether this browser anchored the rewarded commitment for it.
 */
export function expiredReservationState(action, rewardedAnchor, nowMs = Date.now()) {
  if (action && actionRecorded(action)) return "RECORDED";
  if (!action) return "STATE_UNCONFIRMED";
  const expired = String(action.status || "") === "expired";
  if (!expired) return "STATE_UNCONFIRMED";
  return rewardedAnchor ? "REWARD_LOST_EXPIRED" : "RESERVATION_EXPIRED_NOT_ANCHORED";
}

const REWARD_ERROR_DETAILS = new Map([
  ["cap_reached", "The reward limit was reached."],
  ["sample_not_eligible", "Sample data can earn only the one-time A1 reward."],
  ["duplicate_action", "The rewards service already has a record of this action or transaction."],
  ["submission_conflict", "A different transaction is already attached to this action."],
  ["commitment_mismatch", "The transaction does not match the reward reservation."],
  ["app_disabled", "Rewards are not enabled for this app."],
  ["not_rewardable", "The rewards service does not reward this action."],
  ["action_not_allowed", "The rewards service does not allow this action for this app."],
  ["wallet_not_linked", "The wallet or agent is not linked to this rewards account."],
  ["builder_excluded", "This rewards account is excluded from rewards."],
  ["invalid_request", "The rewards service did not accept the details of this request."],
  ["wrong_network", "Rewards are available only on the " + THYREOS_NETWORK.name + "."],
  ["mainnet_refused", "Mainnet source chains are refused. Choose Base Sepolia."],
  ["bot_gate_denied", "The rewards service did not accept the bot check."],
  ["chain_unavailable", "Can't reach the rewards service right now. Try again in a minute."],
  ["service_paused", "The rewards service is paused. Try again later."],
  ["season_closed", "No reward season is currently open."],
  ["pool_insufficient", "The rewards service cannot fund this reward right now."],
]);

// Details shown inside rewards messages. Raw service errors are never displayed.
export function rewardErrorDetail(err) {
  if (err?.rewardsTransport) return "Can't reach the rewards service right now. Try again in a minute.";
  const status = Number(err?.status || 0);
  if (status === 401) return "Sign in to rewards again.";
  if (status === 410 || err?.code === "expired") return "The rewards service says this request expired.";
  if (status === 404 || err?.code === "not_found") return "The rewards service could not find this reward action.";
  if (REWARD_ERROR_DETAILS.has(err?.code)) return REWARD_ERROR_DETAILS.get(err.code);
  if (status >= 500 || err?.code === "request_in_progress") return "Try again in a minute.";
  return "The rewards service did not give a reason. Try again later.";
}

// Only statuses the app understands are shown for an action without reward entries.
export function actionStateMessage(status) {
  const known = ["reserved", "pending", "paid", "partially_paid", "approved", "paying", "held", "review", "rejected", "expired", "cap_reached"];
  if (!known.includes(String(status || "").toLowerCase())) return messageFor("STATE_UNCONFIRMED");
  return null;
}


/**
 * Decide a repeat anchor from classified state, never from displayed text.
 * knowledgeKind: "known" | "uncertain" | "clear"
 * Returns "lost_no_send" | "already_anchored_rewarded" | "ask_retry" | "ask_maybe" | "continue".
 */
/**
 * Classify the reward of an earlier transaction from the service answer.
 * Returns { kind: "current" | "none" | "unconfirmed", rewards }.
 */
export function rewardStateForTx(actions, tx) {
  const want = String(tx || "").toLowerCase().replace(/^0x/, "");
  if (!Array.isArray(actions)) return { kind: "unconfirmed", rewards: [] };
  for (const action of actions) {
    const got = String(action?.tx || "").toLowerCase().replace(/^0x/, "");
    if (got !== want) continue;
    const rewardsList = Array.isArray(action.rewards) ? action.rewards : [];
    if (!rewardsList.length) return { kind: "unconfirmed", rewards: [] };
    const lost = rewardsList.every((r) => ["rejected", "expired"].includes(String(r?.status || "")));
    if (lost) return { kind: "none", rewards: rewardsList };
    return { kind: "current", rewards: rewardsList };
  }
  return { kind: "unconfirmed", rewards: [] };
}

export function decideRepeatAnchor(input = {}) {
  if (!input.rewardsEnabled || input.recoveredAnchorTx) return "continue";
  const previous = input.previousUnrewarded || "";
  if (input.knowledgeKind === "known" && String(input.knownTx || "") !== String(previous)) {
    const heldExpired = input.firstActionBlockedKey === "FIRST_REWARD_EXPIRED_HELD";
    const rewardState = ["current", "none", "unconfirmed"].includes(input.rewardState)
      ? input.rewardState
      : (input.hasCurrentReward ? "current" : "unconfirmed");
    const hasCurrent = rewardState === "current";
    if (!hasCurrent && !input.hasNewReservation && (input.reservationExpiredBeforeAnchor || heldExpired)) {
      return "lost_no_send";
    }
    if (hasCurrent) return "already_anchored_rewarded";
    if (rewardState === "none" || input.savedAsUnrewarded === true) return "ask_retry";
    return "ask_retry_unconfirmed";
  }
  if (input.knowledgeKind === "uncertain" && !previous) return "ask_maybe";
  return "continue";
}

export function messageFor(stateKey, nouns = AGENT_BV_NOUNS, extra = {}) {
  const template = REWARD_MESSAGE_TEXT[stateKey];
  if (template == null) return fillNouns(REWARD_MESSAGE_TEXT.STATE_UNCONFIRMED, nouns, extra);
  return fillNouns(template, nouns, extra);
}
