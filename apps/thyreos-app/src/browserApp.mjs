import { THYREOS_NETWORK, receiptUrl } from "../shared/thyreos-client/network.mjs";
import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  TESTNET_HTTP_BASE,
  createThrowawayWallet,
  createThyreosClient,
  createAnchorGuard,
  checkAnchorOnChain,
  checkTxRecovery,
  isStrictNonce,
  recoveryApprovalCovers,
  TESTNET_UNREACHABLE_TEXT,
  bytesToHex,
  wipeWallet,
} from "../shared/thyreos-client/index.mjs";
import {
  REFUSED_SOURCE_CHAIN_IDS,
  buildAgentBvStamp,
  createAgentBvSubmitGate,
  parseOptionalErc8004Fields,
} from "./agentBvStamp.mjs";
import { hexFromBytesOrHex, parseAnchorPayload, verifyStampLookup } from "./stamp.mjs";
import {
  AGENT_BV_NOUNS,

  classifyFirstReward,
  expiredReservationState,
  firstActionBlockedState,
  decideRepeatAnchor,
  rewardStateForTx,
  messageFor,
  rewardErrorDetail,
  actionStateMessage,
} from "./rewardsMessages.mjs";
import {
  REWARDS_DISCLAIMER,
  capReachedPartialChoice,
  createRewardsClient,
  formatRewardAmount,
  formatRewardState,
  dropReservationRecord,
  dropReservationRecordById,
  listReservationRecords,
  REWARDS_RESERVATION_STORE_KEY,
  REWARDS_RESERVATION_SET_ASIDE_KEY,
  reservationActionId,
  ensureReservationRecord,
  loadReservationRecord,
  updateReservationRecord,
  hasSavedEncryptedWallet,
  REWARDS_WALLET_STORE_KEY,
  REWARDS_UNLOCK_THROTTLE_KEY,
  UNLOCK_LOCKOUT_MESSAGE,
  decryptEncryptedWalletRecord,
  encryptedWalletBackupJson,
  parseEncryptedWalletBackup,
  readSavedEncryptedWalletRecord,
  saveEncryptedWallet,
  signAgentEvidence,
  signRewardsChallenge,
  unlockEncryptedWallet,
} from "./rewardsClient.mjs";
import {
  actionNeedsRecheck,
  createRewardStatusWatcher,
  fetchCurrentRewardAction,
  isRewardsSessionExpired,
  shouldRefreshBalanceForReward,
  stampActionOwner,
  walletKeyOf,
} from "./rewardsStatus.mjs";

const SESSION_KEY = "thyreos-abv-stamp-history";
const SAMPLE_FINGERPRINT = "22".repeat(32);

const state = {
  wallet: null,
  busy: false,
  faucetBusy: false,
  createBusy: false,
  unlockBusy: false,
  walletSaveBusy: false,
  lastReceipt: null,
  funded: false,
  backedUpAddress: "",
  anchored: false,
  lookedUp: false,
  rewardsEnabled: false,
  rewardsAction: null,
  rewardsWallet: null,
  agentWallet: null,
  agentId: null,
  originalFingerprint: "",
  partialChoice: null,
};

let pinnedSigningWallet = null;
let pinnedSigningAddress = "";

const els = {
  status: document.getElementById("status"),
  error: document.getElementById("error"),
  progress: document.getElementById("progress"),
  createWallet: document.getElementById("create-wallet"),
  walletBox: document.getElementById("wallet-box"),
  walletAddress: document.getElementById("wallet-address"),
  faucet: document.getElementById("faucet"),
  balance: document.getElementById("balance"),
  botId: document.getElementById("bot-id"),
  fingerprint: document.getElementById("fingerprint"),
  fillSample: document.getElementById("fill-sample"),
  sourceChain: document.getElementById("source-chain"),
  erc8004AgentId: document.getElementById("erc8004-agent-id"),
  erc8004Registry: document.getElementById("erc8004-registry"),
  erc8004RewardsNote: document.getElementById("erc8004-rewards-note"),
  chainNote: document.getElementById("chain-note"),
  anchor: document.getElementById("anchor"),
  anchorProgress: document.getElementById("anchor-progress"),
  receiptEmpty: document.getElementById("receipt-empty"),
  receipt: document.getElementById("receipt"),
  receiptTx: document.getElementById("receipt-tx"),
  receiptHeight: document.getElementById("receipt-height"),
  receiptConfirmations: document.getElementById("receipt-confirmations"),
  receiptFinality: document.getElementById("receipt-finality"),
  receiptFinalityHelp: document.getElementById("receipt-finality-help"),
  receiptCommitment: document.getElementById("receipt-commitment"),
  receiptErc8004: document.getElementById("receipt-erc8004"),
  receiptLink: document.getElementById("receipt-link"),
  sessionList: document.getElementById("session-list"),
  lookupTx: document.getElementById("lookup-tx"),
  lookupJson: document.getElementById("lookup-json"),
  lookupBot: document.getElementById("lookup-bot"),
  lookupFingerprint: document.getElementById("lookup-fingerprint"),
  lookup: document.getElementById("lookup"),
  lookupResult: document.getElementById("lookup-result"),
  step1: document.getElementById("step-1"),
  step2: document.getElementById("step-2"),
  step3: document.getElementById("step-3"),
  step4: document.getElementById("step-4"),
  rewardsPanel: document.getElementById("rewards-panel"),
  rewardsDisclaimer: document.getElementById("rewards-disclaimer"),
  rewardsSignIn: document.getElementById("rewards-sign-in"),
  rewardsAllowance: document.getElementById("rewards-allowance"),
  rewardsState: document.getElementById("rewards-state"),
  walletPassword: document.getElementById("wallet-password"),
  saveWallet: document.getElementById("save-wallet"),
  unlockWallet: document.getElementById("unlock-wallet"),
  exportWallet: document.getElementById("export-wallet"),
  importWallet: document.getElementById("import-wallet"),
  importWalletFile: document.getElementById("import-wallet-file"),
  walletUnsavedStatus: document.getElementById("wallet-unsaved-status"),
  persistBox: document.getElementById("persist-box"),
  persistRewardsNote: document.getElementById("persist-rewards-note"),
  persistNote: document.getElementById("persist-note"),
  rewardsFingerprint: document.getElementById("rewards-fingerprint"),
  rewardsPartial: document.getElementById("rewards-partial"),
  rewardsPartialText: document.getElementById("rewards-partial-text"),
  rewardsAcceptPartial: document.getElementById("rewards-accept-partial"),
  rewardsSkipPartial: document.getElementById("rewards-skip-partial"),
  rewardsLinkWallet: document.getElementById("rewards-link-wallet"),
  rewardsRegisterAgent: document.getElementById("rewards-register-agent"),
  rewardsAgent: document.getElementById("rewards-agent"),
  rewardsMilestoneB3: document.getElementById("rewards-milestone-b3"),
  rewardsEvidence: document.getElementById("rewards-evidence"),
  rewardsToolHash: document.getElementById("rewards-tool-hash"),
  rewardsArtifactHash: document.getElementById("rewards-artifact-hash"),
  rewardsDemoUrl: document.getElementById("rewards-demo-url"),
  rewardsChangeSummary: document.getElementById("rewards-change-summary"),
  rewardsSubmitEvidence: document.getElementById("rewards-submit-evidence"),
};

function rewriteUrl(url) {
  const text = String(url);
  if (text === `${TESTNET_HTTP_BASE}/v1/height` || text === "/v1/height") {
    return "/api/thyreos/height";
  }
  const balance = text.match(/\/v1\/balance\/([0-9a-fA-F]+)$/);
  if (balance) return `/api/thyreos/balance/${balance[1]}`;
  const nonce = text.match(/\/v1\/nonce\/([0-9a-fA-F]+)$/);
  if (nonce) return `/api/thyreos/nonce/${nonce[1]}`;
  const tx = text.match(/\/v1\/tx\/([0-9a-fA-F]+)$/);
  if (tx) return `/api/thyreos/tx/${tx[1]}`;
  const finality = text.match(/\/v1\/finality\/([0-9a-fA-F]+)$/);
  if (finality) return `/api/thyreos/finality/${finality[1]}`;
  if (text === FAUCET_DRIP_URL || text.endsWith("/api/drip")) {
    return "/api/faucet/drip";
  }
  return text;
}

const CHAIN_REQUEST_TIMEOUT_MS = (() => {
  const override = Number(globalThis.THYREOS_CHAIN_REQUEST_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : 15000;
})();

function appFetch(input, init) {
  const url = typeof input === "string" ? input : input.url;
  return fetch(rewriteUrl(url), init);
}

const client = createThyreosClient({
  apiBase: TESTNET_HTTP_BASE,
  relayBase: "",
  faucetUrl: FAUCET_DRIP_URL,
  fetchImpl: appFetch,
  requestTimeoutMs: CHAIN_REQUEST_TIMEOUT_MS,
});

const rewards = createRewardsClient({ fetchImpl: appFetch, getWaitScope: () => state.wallet?.addressHex || "" });
const submitGate = createAgentBvSubmitGate();
let cancelActiveAnchorQuestion = null;

function removeShownAnchorQuestion() {
  if (cancelActiveAnchorQuestion) cancelActiveAnchorQuestion();
}

function askAnchorQuestion(text) {
  const dialog = document.getElementById("anchor-question");
  const label = document.getElementById("anchor-question-text");
  const yes = document.getElementById("anchor-question-yes");
  const cancel = document.getElementById("anchor-question-cancel");
  // Without the app's own dialog, cancel. Never fall back to a native question.
  if (!dialog || typeof dialog.showModal !== "function" || !label || !yes || !cancel) {
    return Promise.resolve(false);
  }
  label.textContent = text;
  return new Promise((resolve) => {
    let done = false;
    const listeners = [];
    const listen = (target, type, handler) => {
      if (target && typeof target.addEventListener === "function") {
        target.addEventListener(type, handler);
        listeners.push([target, type, handler]);
      }
    };
    const finish = (answer) => {
      if (done) return;
      done = true;
      if (cancelActiveAnchorQuestion === cancelThis) cancelActiveAnchorQuestion = null;
      for (const [target, type, handler] of listeners) target.removeEventListener(type, handler);
      try {
        if (typeof dialog.close === "function") dialog.close();
      } catch {
        // The answer still resolves and the caller releases its lock.
      }
      resolve(answer);
    };
    const onEscape = (event) => {
      if (event?.key === "Escape" || event?.key === "Esc") {
        event.preventDefault?.();
        finish(false);
      }
    };
    const cancelThis = () => finish(false);
    cancelActiveAnchorQuestion = cancelThis;
    listen(yes, "click", () => finish(true));
    listen(cancel, "click", () => finish(false));
    listen(dialog, "cancel", (event) => {
      event?.preventDefault?.();
      finish(false);
    });
    listen(dialog, "close", () => {
      // A queued close event from an earlier question must not cancel a new one.
      if (dialog.open === true) return;
      finish(false);
    });
    listen(dialog, "keydown", onEscape);
    listen(document, "keydown", onEscape);
    listen(globalThis, "pagehide", () => finish(false));
    try {
      dialog.showModal();
    } catch {
      finish(false);
    }
  });
}

const anchorGuard = createAnchorGuard({
  namespace: "thyreos-abv",
  client,
  confirm: (message) => askAnchorQuestion(message),
  strictPersistence: true,
  asyncConfirmation: true,
  txRecovery: true,
  saveFailedText: messageFor("SAVE_FAILED_BEFORE_SEND"),
});

const rewardWatcher = createRewardStatusWatcher({
  isEnabled: () => state.rewardsEnabled === true,
  hasSession: () => rewards.hasSession(),
  getWalletKey: () => walletKeyOf(state.wallet),
  getActionId: () => String(state.rewardsAction?.actionId || ""),
  fetchAction: (actionId) => rewards.getAction(actionId),
  applyAction: async (action) => {
    const previous = state.rewardsAction;
    const walletKey = walletKeyOf(state.wallet);
    if (previous?.ownerWalletKey && walletKey && previous.ownerWalletKey !== walletKey) {
      return previous;
    }
    rememberRewardsAction({ ...previous, ...action });
    renderRewardsAction(state.rewardsAction);
    return previous;
  },
  refreshBalance: () => refreshWalletBalanceQuietly(),
  onSessionExpired: () => {
    rewards.clearSession();
    state.rewardsWallet = null;
    updateErc8004RewardsNote();
  },
  isHidden: () => Boolean(globalThis.document?.hidden),
  subscribeVisibility: (handler) => {
    if (!globalThis.document?.addEventListener) return () => {};
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  },
});

function setError(message) {
  if (!message) {
    els.error.hidden = true;
    els.error.textContent = "";
    return;
  }
  els.error.hidden = false;
  els.error.textContent = message;
}

function setStatus(message) {
  els.status.textContent = message;
}

const localWalletSendQueues = new Map();

// Different stamps still share one wallet nonce. Always take this lock after
// the per-stamp guard, and release it before waiting for block inclusion.
async function withWalletSendLock(address, operation) {
  const key = "thyreos-abv-wallet-send:" + String(address || "").trim().toLowerCase().replace(/^0x/, "");
  const locks = globalThis.navigator?.locks;
  if (locks && typeof locks.request === "function") {
    let started = false;
    try {
      return await locks.request(key, { mode: "exclusive" }, async () => {
        started = true;
        return await operation();
      });
    } catch (err) {
      if (!started && err && typeof err === "object") err.sendState = "not_sent";
      throw err;
    }
  }
  // Without Web Locks, the per-stamp guard has already asked the user first.
  const previous = localWalletSendQueues.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  localWalletSendQueues.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (localWalletSendQueues.get(key) === tail) localWalletSendQueues.delete(key);
  }
}

function isNonceRejection(err) {
  if (err?.name !== "SubmitRejectedError" || err?.sendState !== "not_sent") return false;
  const body = err.details?.body || {};
  return [body.code, body.error].some((value) => /^ERR\s+Nonce\b/i.test(String(value || "").trim()));
}

function friendlyError(err) {
  if (!err) return "Something went wrong.";
  if (err.friendly) return err.friendly;
  if (isBrowserNetworkFetchFailure(err)) {
    return "The network request failed. Check your connection and try again.";
  }
  if (err.code === "mainnet_refused") {
    return "Mainnet source chains are refused. Choose Base Sepolia.";
  }
  if (err.code === "chain_mismatch") {
    return "The network chain id did not match the pinned " + THYREOS_NETWORK.name + ".";
  }
  if (err.code === "network_failure") {
    if (err.nodeConnectionFailed || err.connectionFailed) return TESTNET_UNREACHABLE_TEXT;
    return "The " + THYREOS_NETWORK.name + " could not be reached. Check your connection and try again.";
  }
  if (err.connectionFailed) {
    return TESTNET_UNREACHABLE_TEXT;
  }
  if (err.code === "not_found" || err.status === 404) {
    return "That rewards challenge or action was not found. It may have expired. Start sign-in again.";
  }
  if (
    err.status === 410 &&
    err.code === "expired" &&
    err.rewardsMethod === "POST" &&
    /^\/api\/rewards\/actions\/[^/]+\/submission$/.test(String(err.rewardsPath || ""))
  ) {
    return messageFor("RESERVATION_EXPIRED_NOT_ANCHORED");
  }
  if (err.code === "expired" || err.status === 410) {
    return "That rewards challenge expired. Sign in again.";
  }
  return err.message || String(err);
}

function isBrowserNetworkFetchFailure(err) {
  const message = String(err?.message || "");
  return (
    message === "Failed to fetch" ||
    message === "Load failed" ||
    message === "NetworkError when attempting to fetch resource."
  );
}

function rewardsSignInError(err) {
  if (err?.rewardsTransport === true) {
    return "Can't reach the rewards service right now. Try again in a minute.";
  }
  return friendlyError(err);
}

function currentProgressStep() {
  const history = loadHistory();
  if (!state.wallet) {
    if (history.length === 0) return 1;
    return state.lookedUp ? 4 : 3;
  }
  if (!state.funded) return 1;
  if (!state.anchored && history.length === 0) return 2;
  if (!state.lookedUp) return 3;
  return 4;
}

function setNextStep() {
  const step = currentProgressStep();
  const history = loadHistory();
  const done = {
    1: Boolean((state.wallet && state.funded) || history.length > 0),
    2: Boolean(state.anchored || history.length > 0),
    3: Boolean(state.anchored || history.length > 0),
    4: Boolean(state.lookedUp),
  };
  for (const item of els.progress.querySelectorAll("li")) {
    const n = Number(item.dataset.step);
    item.classList.toggle("current", n === step);
    item.classList.toggle("done", Boolean(done[n]) && n !== step);
  }
  for (const card of [els.step1, els.step2, els.step3, els.step4]) {
    card.classList.remove("next");
  }
  const current = document.getElementById(`step-${step}`);
  if (current) current.classList.add("next");
}

function failStatus(message) {
  setStatus(message);
}

function clearLookupUi() {
  els.lookupResult.hidden = true;
  els.lookupResult.textContent = "";
  els.lookupResult.className = "lookup-result";
}

function explainFinalityLabel(label) {
  const text = String(label || "").trim();
  const lower = text.toLowerCase();
  if (!text) return "Finality is not available yet.";
  if (lower.includes("final")) {
    return "Finalized: the network treats this transaction as settled.";
  }
  if (lower.includes("includ") || lower.includes("probabilistic") || lower.includes("confirm")) {
    return "Included: the transaction is in a block. More confirmations can still arrive.";
  }
  if (lower.includes("submit") || lower.includes("pending") || lower.includes("seen")) {
    return "Submitted: the node accepted the transaction. It is not in a block yet.";
  }
  return `${text}: this is the latest finality label reported by the testnet.`;
}

function setFinalityDisplay(label) {
  const text = String(label || "");
  els.receiptFinality.textContent = text;
  if (els.receiptFinalityHelp) {
    els.receiptFinalityHelp.textContent = explainFinalityLabel(text);
  }
}

function loadHistoryRaw() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function fingerprintHex(value, fallback = "") {
  if (typeof value === "string" && value.trim()) {
    return value.trim().toLowerCase().replace(/^0x/, "");
  }
  return hexFromBytesOrHex(value, 32) || fallback;
}

function erc8004LinkFromStamp(stamp) {
  const link = stamp?.erc8004;
  if (!link || typeof link !== "object") return null;
  const registry = hexFromBytesOrHex(link.registry, 20) || String(link.registry || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  if (!registry) return null;
  return {
    agentId: link.agentId ?? link.agent_id,
    registry,
  };
}

function normalizeHistoryPreimage(preimage) {
  if (!preimage || typeof preimage !== "object") return preimage;
  const next = { ...preimage };
  const chainHex = hexFromBytesOrHex(next.thyreosChainId, 32);
  if (chainHex) next.thyreosChainId = chainHex;
  const attestorHex =
    hexFromBytesOrHex(next.attestorHex, 32) || hexFromBytesOrHex(next.attestor, 32);
  if (attestorHex) next.attestorHex = attestorHex;
  if (next.fingerprint != null) {
    next.fingerprint = fingerprintHex(next.fingerprint, next.fingerprint);
  }
  if (next.erc8004) next.erc8004 = erc8004LinkFromStamp({ erc8004: next.erc8004 }) || next.erc8004;
  return next;
}

function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  return {
    ...entry,
    fingerprint: fingerprintHex(entry.fingerprint, entry.fingerprint),
    preimage: normalizeHistoryPreimage(entry.preimage),
  };
}

function loadHistory() {
  return loadHistoryRaw().map(normalizeHistoryEntry);
}

function saveHistory(entry) {
  const history = loadHistoryRaw().filter((item) => item.tx !== entry.tx);
  history.unshift(entry);
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(history.slice(0, 20)));
  renderHistory();
}

function historyEntryForTx(txHash) {
  const hash = String(txHash || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  return loadHistoryRaw().find((item) => String(item?.tx || "").toLowerCase().replace(/^0x/, "") === hash) || null;
}

function attestorIsPresent(preimage) {
  if (!preimage || typeof preimage !== "object") return false;
  const value = preimage.attestorHex ?? preimage.attestor;
  if (value == null || value === "") return false;
  return true;
}

function recoverLegacyHistoryPreimage(preimage, txHash, tx) {
  const history = historyEntryForTx(txHash);
  if (!history) return preimage;
  const next = normalizeHistoryPreimage(preimage && typeof preimage === "object" ? preimage : history.preimage);
  if (attestorIsPresent(next) || attestorIsPresent(history.preimage)) {
    if (!attestorIsPresent(next) && attestorIsPresent(history.preimage)) {
      const recovered =
        hexFromBytesOrHex(history.preimage.attestorHex, 32) ||
        hexFromBytesOrHex(history.preimage.attestor, 32);
      if (recovered) next.attestorHex = recovered;
    }
    return next;
  }
  try {
    const payload = parseAnchorPayload(tx?.payload);
    next.attestorHex = payload.sender;
  } catch {
    return next;
  }
  return next;
}

function renderHistory() {
  const history = loadHistory();
  els.sessionList.innerHTML = "";
  if (history.length === 0) {
    const empty = document.createElement("li");
    empty.textContent = "No stamps anchored in this session yet.";
    els.sessionList.appendChild(empty);
    return;
  }
  for (const item of history) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${item.botId} : ${item.tx.slice(0, 12)}...`;
    button.addEventListener("click", () => {
      els.lookupTx.value = item.tx;
      els.lookupJson.value = JSON.stringify(item.preimage, null, 2);
      els.lookupBot.value = item.botId;
      els.lookupFingerprint.value = item.fingerprint;
      invalidateLookup();
    });
    li.appendChild(button);
    els.sessionList.appendChild(li);
  }
}

async function copyFrom(id) {
  const node = document.getElementById(id);
  const text = node ? node.textContent.trim() : "";
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Copied to the clipboard.");
  } catch {
    setStatus("Copy failed. Select the text and copy it manually.");
  }
}

async function refreshBalance() {
  if (!state.wallet) return;
  const balance = await client.getBalance(state.wallet.addressHex);
  els.balance.textContent = `${balance.amount} test tokens`;
  return balance;
}

function isWalletOpInFlight() {
  return Boolean(
    state.busy || state.faucetBusy || state.createBusy || state.unlockBusy || state.walletSaveBusy,
  );
}

function walletReplaceBlocked() {
  return Boolean(state.busy || state.faucetBusy || state.walletSaveBusy);
}

function updateWalletControls() {
  const blocked = isWalletOpInFlight();
  if (els.createWallet) els.createWallet.disabled = blocked;
  if (els.saveWallet) els.saveWallet.disabled = blocked || !state.wallet;
  if (els.unlockWallet) els.unlockWallet.disabled = blocked || !hasSavedEncryptedWallet();
  if (els.exportWallet) els.exportWallet.disabled = blocked || !hasSavedEncryptedWallet();
  if (els.importWallet) els.importWallet.disabled = blocked;
  if (els.importWalletFile) els.importWalletFile.disabled = blocked;
  if (els.faucet) els.faucet.disabled = blocked || !state.wallet;
  updateAnchorEnabled();
}

function updateAnchorEnabled() {
  const source = Number(els.sourceChain.value);
  const refused = REFUSED_SOURCE_CHAIN_IDS.has(source);
  els.chainNote.textContent = refused
    ? "That source chain is mainnet and will be refused."
    : "Base Sepolia is the allowed test source chain.";
  els.anchor.disabled = !state.wallet || refused || state.busy || state.faucetBusy;
}

// Shown before stamping, next to the ERC-8004 fields, only while signed in to
// rewards and at least one ERC-8004 field is filled.
function updateErc8004RewardsNote() {
  if (!els.erc8004RewardsNote) return;
  const filled =
    Boolean(els.erc8004AgentId?.value.trim()) || Boolean(els.erc8004Registry?.value.trim());
  const signedIn = state.rewardsEnabled === true && rewards.hasSession();
  els.erc8004RewardsNote.hidden = !(signedIn && filled);
}

function endRewardsSession() {
  rewardWatcher.stop();
  rewards.clearSession();
  state.rewardsWallet = null;
  state.rewardsAction = null;
  if (els.rewardsState) els.rewardsState.textContent = messageFor("NO_REWARD_ACTION");
  if (els.rewardsAllowance) {
    els.rewardsAllowance.textContent = "Daily and season allowance appear after sign-in.";
  }
  updateErc8004RewardsNote();
}

function replaceWallet(nextWallet) {
  if (walletReplaceBlocked()) {
    setStatus("Wait for the faucet or anchor operation to finish before replacing the wallet.");
    return false;
  }
  const previousKey = walletKeyOf(state.wallet);
  const nextKey = walletKeyOf(nextWallet);
  if (state.wallet) {
    wipeWallet(state.wallet);
  }
  state.wallet = nextWallet;
  if (previousKey && previousKey !== nextKey) {
    endRewardsSession();
  }
  state.backedUpAddress = "";
  updateUnsavedWalletStatus();
  return true;
}

function walletIsBackedUp() {
  return Boolean(
    state.wallet &&
    state.backedUpAddress &&
    String(state.wallet.addressHex || "") === state.backedUpAddress,
  );
}

function markWalletBackedUp(wallet = state.wallet) {
  state.backedUpAddress = String(wallet?.addressHex || "");
  updateUnsavedWalletStatus();
}

function updateUnsavedWalletStatus() {
  if (!els.walletUnsavedStatus) return;
  const unsaved = Boolean(state.wallet) && !walletIsBackedUp();
  els.walletUnsavedStatus.hidden = !unsaved;
}

function shouldWarnBeforeUnload() {
  if (!state.wallet || walletIsBackedUp()) return false;
  return Boolean(state.funded || state.faucetBusy || state.busy);
}

function onBeforeUnload(event) {
  if (!shouldWarnBeforeUnload()) return;
  event.preventDefault();
  event.returnValue = "";
}

function confirmReplaceFundedWallet() {
  if (!state.wallet || !state.funded) return true;
  return globalThis.confirm(
    "This wallet already has test tokens. Replacing it discards the current in-memory key. Continue?",
  );
}

async function showWallet(wallet, statusMessage) {
  if (replaceWallet(wallet) !== true) {
    if (wallet && wallet !== state.wallet) wipeWallet(wallet);
    return false;
  }
  els.walletAddress.textContent = state.wallet.addressHex;
  els.walletBox.hidden = false;
  els.balance.textContent = "checking...";
  state.funded = false;
  state.anchored = loadHistory().length > 0;
  state.lookedUp = false;
  setStatus(statusMessage);
  setNextStep();
  updateAnchorEnabled();
  try {
    const balance = await refreshBalance();
    if (balance && Number(balance.amount) > 0) {
      state.funded = true;
      setNextStep();
    }
    updateUnsavedWalletStatus();
  } catch (err) {
    els.balance.textContent = "unavailable";
    setError(friendlyError(err));
    failStatus("Wallet created, but the balance could not be checked. Retry when the network is available.");
  }
  updateWalletControls();
  return true;
}

async function onCreateWallet() {
  setError("");
  clearLookupUi();
  if (walletReplaceBlocked() || isWalletOpInFlight()) {
    setStatus("Wait for the current wallet, faucet, or anchor operation to finish.");
    return;
  }
  if (!confirmReplaceFundedWallet()) return;
  state.createBusy = true;
  updateWalletControls();
  try {
    await showWallet(createThrowawayWallet(), "Wallet created in memory. Next: get free test tokens.");
  } finally {
    state.createBusy = false;
    updateWalletControls();
  }
}

function faucetRetryStatus(message, fallback) {
  if (/already received a drip/i.test(String(message || ""))) {
    return "This address already received a drip. One drip is allowed every 24 hours.";
  }
  return fallback;
}

async function onFaucet() {
  if (!state.wallet) return;
  if (isWalletOpInFlight()) {
    setStatus("Wait for the current wallet, faucet, or anchor operation to finish.");
    return;
  }
  const dripWallet = state.wallet;
  const dripAddress = String(dripWallet.addressHex || "");
  setError("");
  clearLookupUi();
  state.faucetBusy = true;
  updateWalletControls();
  setStatus("Requesting free test tokens...");
  try {
    await client.requestFaucetDrip(dripAddress);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (state.wallet !== dripWallet || String(state.wallet?.addressHex || "") !== dripAddress) {
      throw Object.assign(new Error("The wallet changed during the faucet drip."), {
        friendly: "The wallet changed during the faucet drip.",
      });
    }
    const balance = await client.getBalance(dripAddress);
    els.balance.textContent = `${balance.amount} test tokens`;
    if (anchorDidNotFinish) {
      anchorDidNotFinish = false;
      els.anchorProgress.hidden = true;
      els.anchorProgress.textContent = "";
    }
    if (Number(balance.amount) > 0) {
      state.funded = true;
      updateUnsavedWalletStatus();
      setStatus("Test tokens arrived. Next: fill in the stamp and anchor it.");
      setNextStep();
    } else {
      setStatus("Faucet accepted the request. Wait a moment, then check the balance again.");
    }
  } catch (err) {
    const message = friendlyError(err);
    setError(message);
    failStatus(faucetRetryStatus(message, "The faucet request did not finish. Retry after reading the error."));
  } finally {
    state.faucetBusy = false;
    updateWalletControls();
  }
}

function assertPinnedSigningWallet() {
  if (!pinnedSigningWallet) return;
  if (
    state.wallet !== pinnedSigningWallet ||
    String(state.wallet?.addressHex || "") !== pinnedSigningAddress
  ) {
    throw Object.assign(new Error("The wallet changed during the anchor. Nothing was sent."), {
      friendly: "The wallet changed during the anchor. Nothing was sent.",
      sendState: "not_sent",
    });
  }
}

function currentStampInput() {
  const now = Math.floor(Date.now() / 1000);
  const attestorHex = pinnedSigningAddress || state.wallet.addressHex;
  return {
    botId: els.botId.value,
    fingerprint: els.fingerprint.value,
    sourceChainId: Number(els.sourceChain.value),
    attestorHex,
    issuedAt: now,
    expiresAt: now + 86400,
    sequence: 1,
    allowlistEpoch: 1,
    denied: 0,
    erc8004: parseOptionalErc8004Fields(els.erc8004AgentId.value, els.erc8004Registry.value),
  };
}

function formatErc8004Link(link) {
  if (!link) return "none";
  const agentId = link.agentId ?? link.agent_id;
  const registry = String(link.registry || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  return `agent id ${agentId}, registry 0x${registry}`;
}

let receiptRefreshGeneration = 0;

function refreshReceipt(txHash) {
  const generation = ++receiptRefreshGeneration;
  (async () => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (generation !== receiptRefreshGeneration || state.lastReceipt?.tx !== txHash) return;
      try {
        const finality = await client.getFinality(txHash);
        if (generation !== receiptRefreshGeneration || state.lastReceipt?.tx !== txHash) return;
        if (finality.confirmations !== undefined) els.receiptConfirmations.textContent = String(finality.confirmations);
        if (finality.label || finality.finality) {
          els.receiptFinality.textContent = String(finality.label || finality.finality);
          if (els.receiptFinalityHelp) {
            els.receiptFinalityHelp.textContent = explainFinalityLabel(finality.label || finality.finality);
          }
        }
        if (Number(finality.confirmations) >= 100) return;
      } catch {
        // Keep the last known values and retry on the next poll.
      }
    }
  })();
}

function rewardsActionDetails({ acceptPartial = null } = {}) {
  const fingerprint = els.fingerprint.value.trim().toLowerCase().replace(/^0x/, "");
  const milestones =
    state.agentId && els.rewardsMilestoneB3?.checked ? ["B3"] : [];
  return {
    sender: state.wallet.addressHex,
    projectId: els.botId.value.trim() || "agent-bv",
    agentId: state.agentId || null,
    milestones,
    acceptPartial,
    details: {
      botId: els.botId.value.trim(),
      projectFingerprint: fingerprint,
      projectDescription: `Agent BV stamp for ${els.botId.value.trim() || "bot"}`,
      revisionHash: fingerprint,
      changeDescription: "Anchor Agent BV stamp commitment",
      sample: fingerprint === SAMPLE_FINGERPRINT,
      sourceChainId: THYREOS_NETWORK.sourceChainId,
      reusedProject: null,
    },
  };
}

function renderRewardsAction(action) {
  if (!els.rewardsState) return;
  const rewardsList = Array.isArray(action?.rewards) ? action.rewards : [];
  if (rewardsList.length === 0) {
    els.rewardsState.textContent = action?.status
      ? (actionStateMessage(action.status) || messageFor("ACTION_STATE", AGENT_BV_NOUNS, { status: formatRewardState(action.status) }))
      : messageFor("NO_REWARD_ACTION");
    return;
  }
  els.rewardsState.textContent = rewardsList
    .map((item) => {
      const rule = item.rule || item.rewardId || "reward";
      return messageFor("REWARD_LINE", AGENT_BV_NOUNS, { rule, status: formatRewardState(item.status), amount: formatRewardAmount(item.amount) });
    })
    .join("; ");
}

async function refreshWalletBalanceQuietly() {
  try {
    await refreshBalance();
  } catch {
    // A balance error must not undo the reward display.
  }
}

function rememberRewardsAction(action) {
  if (!action) {
    state.rewardsAction = null;
    return null;
  }
  state.rewardsAction = stampActionOwner(action, {
    walletKey: walletKeyOf(state.wallet),
    builderId: action.builderId || state.rewardsAction?.builderId,
  });
  return state.rewardsAction;
}

function startRewardsRecheckIfNeeded(action = state.rewardsAction) {
  if (!state.rewardsEnabled || !rewards.hasSession()) return;
  if (!actionNeedsRecheck(action)) {
    rewardWatcher.stop();
    return;
  }
  rewardWatcher.start({
    actionId: action.actionId,
    walletKey: walletKeyOf(state.wallet),
    action,
  });
}

async function refreshRewardsBuilder() {
  if (!state.rewardsEnabled || !rewards.hasSession()) return;
  const walletKey = walletKeyOf(state.wallet);
  const sessionWalletKey = walletKeyOf(state.rewardsWallet);
  if (sessionWalletKey && walletKey && sessionWalletKey !== walletKey) {
    endRewardsSession();
    return;
  }
  try {
    const previous = state.rewardsAction;
    const { builder, action } = await fetchCurrentRewardAction({
      getBuilder: () => rewards.getBuilder(),
      getAction: (actionId) => rewards.getAction(actionId),
      currentAction: state.rewardsAction,
      walletKey,
    });
    if (walletKeyOf(state.wallet) !== walletKey || !rewards.hasSession()) return;
    const daily = builder.allowance?.routineRemaining24h;
    const season = builder.allowance?.seasonRemaining;
    const cap = builder.capReached === true ? " cap_reached." : "";
    const next = builder.allowance?.nextAvailableAt
      ? ` Next available: ${builder.allowance.nextAvailableAt}.`
      : "";
    els.rewardsAllowance.textContent =
      `Daily remaining: ${formatRewardAmount(daily)}. Season remaining: ${formatRewardAmount(season)}.${cap}${next}`;
    if (action) {
      rememberRewardsAction(action);
      renderRewardsAction(state.rewardsAction);
      if (shouldRefreshBalanceForReward(previous, state.rewardsAction)) {
        await refreshWalletBalanceQuietly();
      }
      startRewardsRecheckIfNeeded(state.rewardsAction);
    } else if (
      Array.isArray(builder.recentActions) &&
      builder.recentActions.length &&
      !state.rewardsAction
    ) {
      renderRewardsAction({ status: builder.recentActions[0].status, rewards: [] });
    } else if (!actionNeedsRecheck(state.rewardsAction)) {
      rewardWatcher.stop();
    }
  } catch (err) {
    if (isRewardsSessionExpired(err)) {
      endRewardsSession();
      return;
    }
    throw err;
  }
}

let rewardsSignInPending = false;
async function onRewardsSignIn() {
  if (rewardsSignInPending) return;
  if (!state.wallet) {
    setError("Create or unlock a wallet first.");
    return;
  }
  setError("");
  rewardsSignInPending = true;
  setStatus("Signing in...");
  if (els.rewardsSignIn) els.rewardsSignIn.disabled = true;
  try {
    const challenge = await rewards.createChallenge({
      purpose: "session",
      publicKey: state.wallet.publicKeyHex,
    });
    const proof = signRewardsChallenge(state.wallet, challenge.message, "session");
    const completed = await rewards.completeChallenge(challenge.challengeId, {
      proofs: [proof],
    });
    rewards.setSessionToken(completed.sessionToken);
    state.rewardsWallet = state.wallet;
    updateErc8004RewardsNote();
    await refreshRewardsBuilder();
    setStatus("Rewards session is active. Anchors can reserve a testnet reward.");
  } catch (err) {
    setError(rewardsSignInError(err));
    setStatus("");
  } finally {
    rewardsSignInPending = false;
    if (els.rewardsSignIn) els.rewardsSignIn.disabled = false;
  }
}

function clearWalletPassword() {
  if (els.walletPassword) els.walletPassword.value = "";
}

async function onSaveWallet() {
  if (!state.wallet) {
    setError("Create a wallet first.");
    clearWalletPassword();
    return;
  }
  if (isWalletOpInFlight()) {
    setStatus("Wait for the current wallet, faucet, or anchor operation to finish.");
    clearWalletPassword();
    return;
  }
  const targetWallet = state.wallet;
  state.walletSaveBusy = true;
  updateWalletControls();
  try {
    let overwrite = false;
    if (hasSavedEncryptedWallet()) {
      let savedAddress = "";
      try {
        savedAddress = String(readSavedEncryptedWalletRecord(globalThis.localStorage)?.addressHex || "").trim();
      } catch {
        savedAddress = "";
      }
      const confirmed = globalThis.confirm(
        savedAddress
          ? `Saving will permanently replace the saved wallet ${savedAddress}. Back up the current saved wallet first if you still need it. Continue?`
          : "Saving will permanently replace the existing saved wallet. Back up the current saved wallet first if you still need it. Continue?",
      );
      if (!confirmed) {
        setError("");
        setStatus("Save cancelled. The existing saved wallet was left unchanged.");
        return;
      }
      overwrite = true;
    }
    await saveEncryptedWallet(
      targetWallet,
      els.walletPassword.value,
      globalThis.localStorage,
      overwrite ? { overwrite: true } : {},
    );
    markWalletBackedUp(targetWallet);
    setError("");
    setStatus("Wallet saved encrypted for rewards sessions. The password is not stored.");
  } catch (err) {
    setError(friendlyError(err));
  } finally {
    state.walletSaveBusy = false;
    clearWalletPassword();
    updateWalletControls();
  }
}

function downloadEncryptedBackup(jsonText) {
  const blob = new Blob([jsonText], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "thyreos-wallet-backup.json";
  link.click();
  URL.revokeObjectURL(url);
}

async function onExportWallet() {
  setError("");
  if (isWalletOpInFlight()) {
    setStatus("Wait for the current wallet, faucet, or anchor operation to finish.");
    return;
  }
  try {
    const jsonText = encryptedWalletBackupJson(globalThis.localStorage);
    const record = readSavedEncryptedWalletRecord(globalThis.localStorage);
    downloadEncryptedBackup(jsonText);
    if (state.wallet && record?.addressHex && record.addressHex === state.wallet.addressHex) {
      markWalletBackedUp(state.wallet);
    }
    setStatus("Encrypted wallet backup downloaded. The secret key was not included in plaintext.");
  } catch (err) {
    setError(friendlyError(err));
  }
}

async function onImportWallet() {
  setError("");
  clearLookupUi();
  if (walletReplaceBlocked() || isWalletOpInFlight()) {
    setStatus("Wait for the current wallet, faucet, or anchor operation to finish.");
    clearWalletPassword();
    return;
  }
  if (!confirmReplaceFundedWallet()) {
    clearWalletPassword();
    return;
  }
  const file = els.importWalletFile?.files && els.importWalletFile.files[0];
  if (!file) {
    setError("Choose an encrypted wallet backup file first.");
    clearWalletPassword();
    return;
  }
  state.unlockBusy = true;
  updateWalletControls();
  try {
    const text = typeof file.text === "function" ? await file.text() : String(file);
    const record = parseEncryptedWalletBackup(text);
    const before = globalThis.localStorage.getItem(REWARDS_WALLET_STORE_KEY);
    const wallet = await decryptEncryptedWalletRecord(record, els.walletPassword.value, globalThis.localStorage);
    const shown = await showWallet(
      wallet,
      "Encrypted backup unlocked in memory. The saved wallet in this browser was left unchanged.",
    );
    if (shown) markWalletBackedUp(wallet);
    const after = globalThis.localStorage.getItem(REWARDS_WALLET_STORE_KEY);
    if (before !== after) {
      throw Object.assign(new Error("Import must not overwrite the saved wallet."), {
        friendly: "Import must not overwrite the saved wallet.",
      });
    }
  } catch (err) {
    setError(friendlyError(err));
  } finally {
    clearWalletPassword();
    state.unlockBusy = false;
    updateWalletControls();
  }
}

async function onUnlockWallet() {
  setError("");
  clearLookupUi();
  if (walletReplaceBlocked() || isWalletOpInFlight()) {
    setStatus("Wait for the current wallet, faucet, or anchor operation to finish.");
    clearWalletPassword();
    return;
  }
  if (!confirmReplaceFundedWallet()) {
    clearWalletPassword();
    return;
  }
  state.unlockBusy = true;
  updateWalletControls();
  try {
    const wallet = await unlockEncryptedWallet(els.walletPassword.value);
    const unlockStatus = wallet.upgradedKdf
      ? "Saved wallet unlocked and upgraded to the current password setting. Next: get free test tokens if needed."
      : wallet.legacyKdf
        ? "Saved wallet unlocked. This record used a weaker password setting. Save it again with a password of at least 16 characters."
        : "Saved wallet unlocked in memory. Next: get free test tokens if needed.";
    const shown = await showWallet(wallet, unlockStatus);
    if (shown) markWalletBackedUp(wallet);
  } catch (err) {
    setError(unlockFailureMessage(err));
  } finally {
    clearWalletPassword();
    state.unlockBusy = false;
    updateWalletControls();
  }
}

// After a wrong password, say right away if that attempt started the lockout.
// The count and duration come from the lockout code in rewardsClient.mjs:
// UNLOCK_FAILURE_LIMIT wrong passwords lock unlock for UNLOCK_LOCKOUT_MS.
function unlockFailureMessage(err) {
  if (err?.code === "unlock_failed") {
    try {
      const saved = JSON.parse(localStorage.getItem(REWARDS_UNLOCK_THROTTLE_KEY) || "null");
      if (Number(saved?.lockedUntil) > Date.now()) return UNLOCK_LOCKOUT_MESSAGE;
    } catch {
      // Fall back to the normal unlock error.
    }
  }
  return friendlyError(err);
}

let rewardsInitRetries = 0;
async function initRewards() {
  try {
    const status = await rewards.getStatus();
    state.rewardsEnabled = status.enabled === true;
  } catch (err) {
    state.rewardsEnabled = false;
    if (err?.rewardsTransport && rewardsInitRetries < 3) {
      const delay = [5000, 15000, 30000][rewardsInitRetries];
      rewardsInitRetries += 1;
      const timer = setTimeout(() => void initRewards(), delay);
      timer?.unref?.();
    }
  }
  if (!els.rewardsPanel) return;
  if (els.persistRewardsNote) els.persistRewardsNote.hidden = !state.rewardsEnabled;
  if (els.persistNote) els.persistNote.hidden = Boolean(state.rewardsEnabled);
  if (!state.rewardsEnabled) {
    els.rewardsPanel.hidden = true;
    // Saving the wallet is not a rewards feature. Keep it available with rewards off.
    if (els.persistBox) els.persistBox.hidden = false;
    updateWalletControls();
    return;
  }
  els.rewardsPanel.hidden = false;
  if (els.persistBox) els.persistBox.hidden = false;
  els.rewardsDisclaimer.textContent = REWARDS_DISCLAIMER;
  updateWalletControls();
  try {
    await rewards.getRules();
  } catch {
    // Rules are optional for rendering the panel.
  }
}

function hidePartialChoice() {
  if (els.rewardsPartial) els.rewardsPartial.hidden = true;
  state.partialChoice = null;
}

function waitForPartialChoice(choice) {
  return new Promise((resolve) => {
    state.partialChoice = { ...choice, resolve };
    if (els.rewardsPartial && els.rewardsPartialText) {
      els.rewardsPartial.hidden = false;
      els.rewardsPartialText.textContent =
        `cap_reached. Requested ${formatRewardAmount(choice.requestedAmount)}. ` +
        `Available ${formatRewardAmount(choice.availableAmount)}. ` +
        `Next available: ${choice.nextAvailableAt || "unknown"}.`;
    }
  });
}

// Saved Idempotency-Keys for reservations. One key per exact
// reservation body. A retry or a reload reuses it, so the service replays the
// reservation it already recorded instead of refusing with first_action_in_progress.
let activeReservation = null;
// Anchors that landed but could not be saved in this browser (storage full).
const unsavedAnchors = [];

// Small marker written before each anchor. If the anchor lands but cannot be
// saved, the marker survives a reload, so a retry of the same stamp still warns.
const ANCHOR_MARKER_KEY = "thyreos-abv-anchor-marker";
function readStoredAnchorMarker() {
  try {
    const parsed = JSON.parse(localStorage.getItem(ANCHOR_MARKER_KEY) || "null");
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
// The newest marker stays at the top level for compatibility. Other unfinished
// markers, possibly from other tabs, are kept beside it in the same storage value.
function anchorMarkerEntries() {
  const stored = readStoredAnchorMarker();
  if (!stored) return [];
  if (Array.isArray(stored)) return [stored];
  const { otherMarkers, ...top } = stored;
  return [top, ...(Array.isArray(otherMarkers) ? otherMarkers : [])];
}
function matchesMarkerStamp(marker, botId, fingerprint) {
  return Boolean(marker && marker.botId === botId && marker.fingerprint === fingerprint);
}
function readAnchorMarker(botId, fingerprint) {
  const entries = anchorMarkerEntries();
  if (arguments.length === 0) return entries[0] || null;
  return entries.find((marker) => matchesMarkerStamp(marker, botId, fingerprint)) || null;
}
function storeAnchorMarkerEntries(entries) {
  if (!entries.length) {
    localStorage.removeItem(ANCHOR_MARKER_KEY);
    return;
  }
  const [top, ...rest] = entries;
  localStorage.setItem(ANCHOR_MARKER_KEY, JSON.stringify(rest.length ? { ...top, otherMarkers: rest } : top));
}
function writeAnchorMarker(marker) {
  try {
    const rest = anchorMarkerEntries().filter((entry) => !matchesMarkerStamp(entry, marker.botId, marker.fingerprint));
    storeAnchorMarkerEntries([marker, ...rest]);
    return true;
  } catch {
    return false;
  }
}
function sameAnchorMarker(entry, marker) {
  if (!entry || !marker) return false;
  if (marker.attempt) return entry.attempt === marker.attempt;
  return matchesMarkerStamp(entry, marker.botId, marker.fingerprint) && entry.tx === marker.tx;
}
function updateAnchorMarker(marker, patch) {
  try {
    const entries = anchorMarkerEntries();
    const index = entries.findIndex((entry) => sameAnchorMarker(entry, marker));
    if (index < 0) return false;
    entries[index] = { ...entries[index], ...patch };
    storeAnchorMarkerEntries(entries);
    return true;
  } catch {
    return false;
  }
}
function clearAnchorMarker(marker) {
  try {
    const entries = anchorMarkerEntries();
    const rest = entries.filter((entry) => !sameAnchorMarker(entry, marker));
    if (rest.length !== entries.length) storeAnchorMarkerEntries(rest);
  } catch {
    // Ignore.
  }
}
function markAnchorUnsaved(tx, botId, fingerprint) {
  unsavedAnchors.push({ tx, botId, fingerprint });
  const marker = readAnchorMarker(botId, fingerprint);
  if (marker && (!marker.tx || marker.tx === tx)) {
    updateAnchorMarker(marker, { tx, unsaved: true });
  }
}

const unconfirmedAnchors = new Map();
// Separate from reservation records, so cleaning up refused reservations does not
// forget that a stamp was already anchored. These notes never create reservations.
const UNCONFIRMED_ANCHORS_KEY = "thyreos-abv-unconfirmed-anchors";
function readUnconfirmedAnchors() {
  try {
    const list = JSON.parse(localStorage.getItem(UNCONFIRMED_ANCHORS_KEY) || "[]");
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (e) =>
          e &&
          typeof e.key === "string" &&
          typeof e.tx === "string" &&
          /^[0-9a-f]{64}$/.test(e.tx),
      );
  } catch {
    return [];
  }
}

function saveUnconfirmedAnchor(key, tx) {
  unconfirmedAnchors.delete(key);
  unconfirmedAnchors.set(key, tx);
  const list = readUnconfirmedAnchors().filter((e) => e.key !== key);
  list.push({ key, tx });
  localStorage.setItem(UNCONFIRMED_ANCHORS_KEY, JSON.stringify(list));
}

function clearUnconfirmedAnchor(key, previousTx) {
  const matches = (tx) => !previousTx ||
    String(tx || "").toLowerCase().replace(/^0x/, "") === String(previousTx).toLowerCase().replace(/^0x/, "");
  if (matches(unconfirmedAnchors.get(key))) unconfirmedAnchors.delete(key);
  try {
    const list = readUnconfirmedAnchors();
    const rest = list.filter((e) => !(e.key === key && matches(e.tx)));
    if (rest.length !== list.length) {
      if (rest.length) localStorage.setItem(UNCONFIRMED_ANCHORS_KEY, JSON.stringify(rest));
      else localStorage.removeItem(UNCONFIRMED_ANCHORS_KEY);
    }
  } catch {
    // A remaining note only causes another warning.
  }
}
let anchoredTxThisAttempt = "";
let pendingLostEarlier = [];

// Warnings shown before anchoring, without a confirmation prompt.
let rewardsWarningEl = null;
function showRewardsWarning(text) {
  if (!els.rewardsState) return;
  if (!rewardsWarningEl) {
    rewardsWarningEl = document.createElement("p");
    rewardsWarningEl.id = "rewards-warning";
    rewardsWarningEl.className = "hint";
    const parent = els.rewardsState.parentNode || els.rewardsPanel;
    if (parent?.insertBefore && els.rewardsState.parentNode) parent.insertBefore(rewardsWarningEl, els.rewardsState);
    else parent?.appendChild?.(rewardsWarningEl);
  }
  rewardsWarningEl.textContent = text || "";
  rewardsWarningEl.hidden = !text;
}

// Read the wallet's recent actions from the service. Returns null if any read fails.
async function readRecentActionsFromService() {
  let builder;
  try {
    builder = await rewards.getBuilder();
  } catch {
    return null;
  }
  const recent = Array.isArray(builder?.recentActions) ? builder.recentActions : [];
  const out = [];
  for (const item of recent) {
    const action = await readActionState(item.actionId);
    if (!action) return null;
    out.push(action);
  }
  return out;
}

let lastFirstActionBlockedKey = "";
let anchorDidNotFinish = false;

async function firstActionBlockedMessage() {
  const actions = await readRecentActionsFromService();
  const key = firstActionBlockedState(actions);
  lastFirstActionBlockedKey = key;
  if (key === "STATE_UNCONFIRMED" && refusalAttempt) {
    // This click will still anchor the stamp, unless it reuses an earlier anchor.
    refusalAttempt.unconfirmed = true;
    refusalAttempt.anchoredMessage = true;
    return messageFor("STATE_UNCONFIRMED_ANCHORED");
  }
  return messageFor(key);
}

// Set during one anchor click. Tracks a refused reservation whose reward state
// could not be confirmed, so the saved unrewarded anchor is not silently repeated.
let refusalAttempt = null;

function reservationFailureIsDefinite(err) {
  // Transport failures, 5xx, request_in_progress, and first_action_in_progress leave
  // open whether the service recorded a reservation, so the key is kept.
  if (!err || err.rewardsTransport) return false;
  const status = Number(err.status || 0);
  if (!(status >= 400 && status < 500)) return false;
  const code = String(err.code || "");
  if (err.registrationRateLimited) return false;
  return code !== "request_in_progress" && code !== "first_action_in_progress";
}

const RESERVATION_RETRY_ATTEMPTS = 3;
const RESERVATION_RETRY_DELAY_MS = 700;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSubmissionExpired(err) {
  return (
    err?.status === 410 &&
    err?.code === "expired" &&
    err?.rewardsMethod === "POST" &&
    /^\/api\/rewards\/actions\/[^/]+\/submission$/.test(String(err?.rewardsPath || ""))
  );
}

function reservationExpired(reservation) {
  // The service decides expiry. A browser clock that is slow or fast must not.
  return String(reservation?.status || "") === "expired";
}

function reservationUncertain(err) {
  if (!err) return false;
  if (err.rewardsTransport) return true;
  const status = Number(err.status || 0);
  if (status >= 500) return true;
  return err.code === "request_in_progress";
}

function rateLimitText(err, key = "RESERVATION_RATE_LIMITED") {
  const seconds = Math.max(1, Number(err?.retryAfterSeconds) || 60);
  const wait = seconds === 1 ? "1 second" : seconds + " seconds";
  return messageFor(key, AGENT_BV_NOUNS, { wait });
}

function showRateLimit(err) {
  if (els.rewardsState) els.rewardsState.textContent = rateLimitText(err);
}

// Ask whether to anchor without a reward during the wait. Keep the saved key.
async function chooseUnrewardedDuringWait(err) {
  const text = rateLimitText(err);
  if (await askAnchorQuestion(rateLimitText(err, "RESERVATION_RATE_LIMITED_CONFIRM")) !== true) {
    showRateLimit(err);
    throw Object.assign(new Error(text), { friendly: text, stopAnchor: true, rateLimitMessage: text });
  }
  try {
    if (activeReservation && loadReservationRecord(activeReservation.body)) {
      updateReservationRecord(activeReservation.body, { savedWithoutReward: true });
    }
  } catch {
    // noteActiveReservationAnchor reports a storage failure after anchoring.
  }
}

// Thrown when the reservation could not be confirmed and the user chose not to
// anchor without a reward.
function stopWithoutAnchor() {
  return Object.assign(new Error(messageFor("NOT_ANCHORED_UNCONFIRMED")), {
    friendly: messageFor("NOT_ANCHORED_UNCONFIRMED"),
    stopAnchor: true,
  });
}

async function reserveWithSavedKey(body) {
  let record;
  let reusedReservation = false;
  try {
    reusedReservation = Boolean(loadReservationRecord(body));
    record = ensureReservationRecord(body);
  } catch {
    // Without saved storage the key cannot survive a retry, so behave as before.
    activeReservation = null;
    return rewards.reserveAction(body);
  }
  activeReservation = {
    body,
    key: record.key,
    refusedByHold: false,
    anchorTx: record.anchorTx || null,
    anchorCommitment: record.anchorCommitment || null,
    reusedReservation,
    savedWithoutReward: record.savedWithoutReward === true,
  };
  let lastErr = null;
  for (let attempt = 1; attempt <= RESERVATION_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const reserved = await rewards.reserveAction(body, { idempotencyKey: record.key });
      const currentReservation = loadReservationRecord(body);
      if (currentReservation && currentReservation.key === record.key) {
        const hasNewerAnchor = Boolean(currentReservation.anchorTx && currentReservation.anchorTx !== record.anchorTx);
        if (!hasNewerAnchor) {
          updateReservationRecord(body, {
            expiresAt: typeof reserved?.expiresAt === "string" ? reserved.expiresAt : null,
            actionId: typeof reserved?.actionId === "string" ? reserved.actionId : null,
          });
        }
      }
      return reserved;
    } catch (err) {
      lastErr = err;
      if (err?.code === "first_action_in_progress" && activeReservation) activeReservation.refusedByHold = true;
      if (err?.code === "first_action_in_progress") {
        // The service refused this key, so it holds no reservation. Remember that,
        // so a later review never replays it and creates a new reservation.
        try {
          if (loadReservationRecord(body)) updateReservationRecord(body, { refusedByHold: true });
        } catch {
          // Ignore.
        }
      }
      lastErr = err;
      if (reservationFailureIsDefinite(err)) {
        // A session that expired does not settle an anchored stamp whose report is
        // unconfirmed. Keep its saved retry so signing in and anchoring again checks it.
        const sessionEnded = isRewardsSessionExpired(err) && err?.status !== 410;
        if (!(sessionEnded && record.anchorTx)) {
          dropEarlierReservation(reservationActionId(body), record);
        }
        throw err;
      }
      if (!reservationUncertain(err) || attempt === RESERVATION_RETRY_ATTEMPTS) break;
      await sleep(RESERVATION_RETRY_DELAY_MS);
    }
  }
  throw lastErr;
}

async function reserveRewardedAction() {
  const baseBody = rewardsActionDetails();
  const saved = loadReservationRecord(baseBody);
  if (saved?.partialBody) {
    // An earlier accepted partial reservation for this action may be recorded. Replay it.
    return reserveWithSavedKey(saved.partialBody);
  }
  try {
    return await reserveWithSavedKey(baseBody);
  } catch (err) {
    const partial = capReachedPartialChoice(err);
    if (!partial) throw err;
    const decision = await waitForPartialChoice(partial);
    hidePartialChoice();
    if (decision !== "accept") {
      const skip = new Error("Rewards skipped after cap_reached.");
      skip.code = "cap_reached";
      skip.skipped = true;
      throw skip;
    }
    const partialBody = rewardsActionDetails({ acceptPartial: String(partial.availableAmount) });
    ensureReservationRecord(partialBody);
    if (loadReservationRecord(baseBody)) updateReservationRecord(baseBody, { partialBody });
    return reserveWithSavedKey(partialBody);
  }
}

// Before reserving a different action, settle this wallet's earlier reservations
// whose stamp was already anchored but whose report was lost. Replaying the saved
// key returns the same reservation, and reporting the saved transaction settles it
// without anchoring anything again.
// Ask the service for the current state of an action. Returns null if it cannot be read.
async function readActionState(actionId) {
  if (!actionId) return null;
  try {
    return await rewards.getAction(actionId);
  } catch {
    return null;
  }
}

function actionHasRecordedTx(action) {
  return Boolean(action && typeof action.tx === "string" && /^[0-9a-f]{64}$/i.test(action.tx.replace(/^0x/, "")));
}

function actionIsExpired(action) {
  return String(action?.status || "") === "expired";
}

// A replayed reservation can carry an expiresAt in the past even when its
// submission was recorded. Ask the service before deciding anything is lost.
// Returns { kind: "recorded" | "expired" | "open" | "unknown", action }.
async function checkExpiredReplay(actionId) {
  const action = await readActionState(actionId);
  if (!action) return { kind: "unknown", action: null };
  if (actionHasRecordedTx(action)) return { kind: "recorded", action };
  if (actionIsExpired(action) || reservationExpired(action)) return { kind: "expired", action };
  return { kind: "open", action };
}

function earlierLabel(body) {
  const botId = body?.details?.botId;
  return botId ? "stamp with Bot ID " + botId : "an earlier " + AGENT_BV_NOUNS.item;
}

function earlierRecordsForWallet(currentIds) {
  const sender = String(state.wallet?.addressHex || "").toLowerCase();
  const out = [];
  for (const { id, record } of listReservationRecords()) {
    if (currentIds.has(id)) continue;
    let body;
    try {
      body = JSON.parse(id);
    } catch {
      continue;
    }
    if (String(body?.sender || "").toLowerCase() !== sender) continue;
    out.push({ id, record, body });
  }
  return out;
}

// Before reserving a different action, settle this wallet's earlier reservations
// whose stamp was already anchored but whose report was lost. Replaying the saved
// key returns the same reservation, and reporting the saved transaction settles it
// without anchoring anything again. Returns labels of earlier stamps whose reward
// the service shows as lost.


// One transaction per stamp that the app knows was sent and later settled.
// Kept separately from unrewarded notes, so a settled rewarded stamp is not
// treated as an unrewarded retry. Not capped.
const SENT_STAMPS_KEY = "thyreos-abv-sent-stamps";
function readSentStamps() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SENT_STAMPS_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, tx] of Object.entries(parsed)) {
      if (typeof tx === "string" && /^[0-9a-f]{64}$/.test(tx)) out[key] = tx;
    }
    return out;
  } catch {
    return {};
  }
}
function sentStampsUnreadable() {
  try {
    const raw = localStorage.getItem(SENT_STAMPS_KEY);
    if (raw == null || raw === "") return false;
    const parsed = JSON.parse(raw);
    return !parsed || typeof parsed !== "object" || Array.isArray(parsed);
  } catch {
    return true;
  }
}
function saveSentStamp(key, tx) {
  const map = readSentStamps();
  map[key] = tx;
  localStorage.setItem(SENT_STAMPS_KEY, JSON.stringify(map));
}

function stampKeyFromBody(body) {
  const botId = String(body?.details?.botId || "");
  const fp = String(body?.details?.projectFingerprint || "").toLowerCase().replace(/^0x/, "");
  return botId + ":" + fp;
}

function rememberSentStamp(body, tx) {
  const hash = String(tx || "").toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  try {
    // Replaying an old reservation must not replace a transaction saved by another tab.
    const key = stampKeyFromBody(body);
    if (!readSentStamps()[key]) saveSentStamp(key, hash);
  } catch {
    // The reservation record may still hold the transaction.
  }
}

function sameReservationAnchor(current, expected) {
  if (!current || !expected) return false;
  return current.key === expected.key &&
    (current.anchorTx || null) === (expected.anchorTx || null) &&
    (current.anchorCommitment || null) === (expected.anchorCommitment || null) &&
    (current.previousUnrewardedTx || null) === (expected.previousUnrewardedTx || null) &&
    Boolean(current.maybeAnchored) === Boolean(expected.maybeAnchored);
}
function currentReservationById(id) {
  return listReservationRecords().find((entry) => entry.id === id)?.record || null;
}
function dropEarlierReservation(id, expected) {
  if (sameReservationAnchor(currentReservationById(id), expected)) dropReservationRecordById(id);
}

async function settleEarlierAnchoredReservations(currentIds) {
  const lost = [];
  for (const { id, record, body } of earlierRecordsForWallet(currentIds)) {
    if (!record.anchorTx) continue;
    rememberSentStamp(body, record.anchorTx);
    try {
      const reserved = await rewards.reserveAction(body, { idempotencyKey: record.key });
      if (!reserved?.actionId) continue;
      if (reservationExpired(reserved)) {
        // The replay can be past expiresAt even if the submission was recorded.
        const checked = await checkExpiredReplay(reserved.actionId);
        if (checked.kind === "recorded") {
          dropEarlierReservation(id, record);
          continue;
        }
        if (checked.kind !== "expired") continue;
        lost.push(earlierLabel(body));
        dropEarlierReservation(id, record);
        continue;
      }
      const reported = await rewards.reportSubmission(reserved.actionId, record.anchorTx);
      const list = Array.isArray(reported?.rewards) ? reported.rewards : [];
      const after = list.length ? reported : await readActionState(reserved.actionId);
      const rewardsAfter = Array.isArray(after?.rewards) ? after.rewards : [];
      if (rewardsAfter.some((r) => r?.status === "rejected")) lost.push(earlierLabel(body));
      dropEarlierReservation(id, record);
    } catch (err) {
      if (isSubmissionExpired(err)) {
        const checked = await checkExpiredReplay(record.actionId);
        if (checked.kind === "recorded") dropEarlierReservation(id, record);
        else if (checked.kind === "expired") {
          lost.push(earlierLabel(body));
          dropEarlierReservation(id, record);
        }
      } else if (err?.code === "commitment_mismatch") {
        lost.push(earlierLabel(body));
        dropEarlierReservation(id, record);
      } else if (reservationFailureIsDefinite(err) && err.code !== "submission_conflict") {
        dropEarlierReservation(id, record);
      }
      // Otherwise leave the record for a later retry.
    }
  }
  return lost;
}

// Earlier reservations that were never anchored cannot be reported. Remove one only
// when the service confirms it expired or was settled. Returns true if any is still
// unresolved or cannot be confirmed.
async function hasUnresolvedUnanchoredEarlier(currentIds) {
  let unresolved = false;
  for (const { id, record, body } of earlierRecordsForWallet(currentIds)) {
    if (record.anchorTx) continue;
    if (record.refusedByHold) {
      // This key was refused and never held a reservation. Replaying it could create one.
      dropEarlierReservation(id, record);
      continue;
    }
    let reserved;
    try {
      reserved = await rewards.reserveAction(body, { idempotencyKey: record.key });
    } catch {
      unresolved = true;
      continue;
    }
    const action = reserved?.actionId ? await readActionState(reserved.actionId) : null;
    if (!action) {
      unresolved = true;
      continue;
    }
    const status = String(action.status || "");
    const recorded = typeof action.tx === "string" && action.tx.length > 0;
    if (recorded || ["pending", "review", "approved", "paying", "paid", "rejected", "held"].includes(status)) {
      dropEarlierReservation(id, record);
      continue;
    }
    if (status === "expired" || reservationExpired(action) || reservationExpired(reserved)) {
      dropEarlierReservation(id, record);
      continue;
    }
    unresolved = true;
  }
  return unresolved;
}

function settleActiveReservation() {
  if (activeReservation) {
    const current = loadReservationRecord(activeReservation.body);
    const normalize = (tx) => String(tx || "").toLowerCase().replace(/^0x/, "");
    const changed = current && (
      (activeReservation.key && current.key !== activeReservation.key) ||
      (current.anchorTx && normalize(current.anchorTx) !== normalize(activeReservation.anchorTx))
    );
    if (!changed) dropReservationRecord(activeReservation.body);
  }
  activeReservation = null;
}

function noteActiveReservationAnchor(tx, commitmentHex) {
  if (!tx) return;
  if (state.rewardsEnabled) {
    const botId = els.botId.value;
    const fingerprint = String(els.fingerprint.value || "").trim().toLowerCase().replace(/^0x/, "");
    try {
      saveSentStamp(botId + ":" + fingerprint, String(tx).toLowerCase().replace(/^0x/, ""));
    } catch {
      // The reservation record or history may still show this anchor.
    }
  }
  if (!activeReservation) return;
  if (activeReservation.refusedByHold && !activeReservation.savedWithoutReward) {
    if (refusalAttempt?.unconfirmed) {
      const botId = els.botId.value;
      const fingerprint = String(els.fingerprint.value || "").trim().toLowerCase().replace(/^0x/, "");
      try {
        saveUnconfirmedAnchor(botId + ":" + fingerprint, tx);
      } catch {
        markAnchorUnsaved(tx, botId, fingerprint);
      }
      try {
        if (loadReservationRecord(activeReservation.body)) {
          updateReservationRecord(activeReservation.body, { previousUnrewardedTx: tx });
        }
      } catch {
        markAnchorUnsaved(tx, botId, fingerprint);
      }
    }
    // The service refused this reservation because an earlier one is held, so this
    // anchor is not the reservation's anchor. Do not tie it to the saved key, so a
    // later retry can anchor the rewarded stamp once a reservation is available.
    return;
  }
  activeReservation.anchorTx = tx;
  activeReservation.anchorCommitment = commitmentHex;
  const markerNonce = readAnchorMarker(
    els.botId.value,
    String(els.fingerprint.value || "").trim().toLowerCase().replace(/^0x/, ""),
  )?.nonce;
  if (isStrictNonce(markerNonce)) activeReservation.anchorNonce = markerNonce;
  try {
    if (loadReservationRecord(activeReservation.body)) {
      updateReservationRecord(activeReservation.body, {
        anchorTx: tx,
        anchorCommitment: commitmentHex,
        ...(isStrictNonce(markerNonce) ? { anchorNonce: markerNonce, anchorSentAt: Date.now() } : {}),
      });
    }
  } catch {
    markAnchorUnsaved(tx, els.botId.value, String(els.fingerprint.value || "").trim().toLowerCase().replace(/^0x/, ""));
    setError(messageFor("STORAGE_FULL", AGENT_BV_NOUNS, { tx }));
  }
}

function lookupPreimageFromStamp(stamp, originalFingerprint, storedLink) {
  const attestorHex =
    hexFromBytesOrHex(stamp.attestorHex, 32) ||
    hexFromBytesOrHex(stamp.attestor, 32) ||
    "";
  const chainHex = hexFromBytesOrHex(stamp.thyreosChainId, 32);
  return {
    botId: stamp.botId,
    fingerprint: fingerprintHex(stamp.fingerprint ?? stamp.fingerprintHash, originalFingerprint),
    sourceChainId: stamp.sourceChainId,
    attestorHex,
    issuedAt: stamp.issuedAt,
    expiresAt: stamp.expiresAt,
    sequence: stamp.sequence,
    allowlistEpoch: stamp.allowlistEpoch,
    denied: stamp.denied,
    erc8004: storedLink,
    thyreosChainId: chainHex || PINNED_CHAIN_ID,
  };
}


function reservationStoreUncertain() {
  try {
    const aside = localStorage.getItem(REWARDS_RESERVATION_SET_ASIDE_KEY);
    if (aside && aside !== "[]") return true;
    const raw = localStorage.getItem(REWARDS_RESERVATION_STORE_KEY);
    if (raw == null || raw === "") return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
    return false;
  } catch {
    return true;
  }
}

function notesUnreadable() {
  try {
    const raw = localStorage.getItem(UNCONFIRMED_ANCHORS_KEY);
    if (raw == null || raw === "") return false;
    const list = JSON.parse(raw);
    return !Array.isArray(list);
  } catch {
    return true;
  }
}

function stampRecordMaybeAnchored(botId, fingerprint) {
  for (const { id, record } of listReservationRecords()) {
    let body;
    try { body = JSON.parse(id); } catch { continue; }
    const same = String(body?.details?.botId || "") === String(botId || "") &&
      String(body?.details?.projectFingerprint || "").toLowerCase().replace(/^0x/, "") === fingerprint;
    if (!same) continue;
    if (typeof record?.anchorTx === "string" && /^[0-9a-f]{64}$/.test(record.anchorTx)) return record.anchorTx;
    if (record?.maybeAnchored) return true;
  }
  return false;
}

function historyTxForStamp(botId, fingerprint) {
  for (const entry of loadHistory()) {
    const entryBot = String(entry?.botId || "");
    const entryFp = String(entry?.fingerprint || "").toLowerCase().replace(/^0x/, "");
    if (entryBot === String(botId || "") && entryFp === fingerprint && /^[0-9a-f]{64}$/.test(String(entry?.tx || ""))) {
      return String(entry.tx).toLowerCase();
    }
  }
  return "";
}

// One rule for every path that can send an anchor transaction.
// known: this stamp was sent. uncertain: cannot prove it was never sent.
function notesHaveDamagedEntry() {
  try {
    const raw = localStorage.getItem(UNCONFIRMED_ANCHORS_KEY);
    if (raw == null || raw === "") return false;
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return true;
    return list.some((e) => !(e && typeof e.key === "string" && typeof e.tx === "string" && /^[0-9a-f]{64}$/.test(e.tx)));
  } catch {
    return true;
  }
}

function markerUnreadable() {
  try {
    const raw = localStorage.getItem(ANCHOR_MARKER_KEY);
    if (raw == null || raw === "") return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return true;
    if (parsed.otherMarkers !== undefined) {
      return !Array.isArray(parsed.otherMarkers) ||
        parsed.otherMarkers.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry));
    }
    return false;
  } catch {
    return true;
  }
}

function anchorSendKnowledge(botId, fingerprint) {
  const key = String(botId || "") + ":" + fingerprint;
  const noted = readUnconfirmedAnchors().find((e) => e.key === key)?.tx || unconfirmedAnchors.get(key) || "";
  const sent = readSentStamps()[key] || "";
  const recordTx = stampRecordMaybeAnchored(botId, fingerprint);
  const historyTx = historyTxForStamp(botId, fingerprint);
  const knownTx = noted || sent || (typeof recordTx === "string" ? recordTx : "") || historyTx || "";
  if (knownTx) return { kind: "known", tx: knownTx, noted: Boolean(noted) };
  if (recordTx === true) return { kind: "uncertain", tx: "" };
  if (reservationStoreUncertain() || notesUnreadable() || notesHaveDamagedEntry() || sentStampsUnreadable() || markerUnreadable()) {
    return { kind: "uncertain", tx: "" };
  }
  const marker = readAnchorMarker(botId, fingerprint);
  if (marker && marker.botId === botId && marker.fingerprint === fingerprint) {
    if (marker.tx && /^[0-9a-f]{64}$/.test(marker.tx)) return { kind: "known", tx: marker.tx, noted: false };
    return { kind: "uncertain", tx: "" };
  }
  return { kind: "clear", tx: "" };
}


function wasSavedAsUnrewarded(botId, fingerprint, tx) {
  const want = String(tx || "").toLowerCase().replace(/^0x/, "");
  const key = String(botId || "") + ":" + fingerprint;
  const norm = (v) => String(v || "").toLowerCase().replace(/^0x/, "");
  if (!want) return false;
  const noted = readUnconfirmedAnchors().find((e) => e.key === key)?.tx || unconfirmedAnchors.get(key) || "";
  if (norm(noted) === want) return true;
  try {
    if (norm(JSON.parse(localStorage.getItem(UNREWARDED_STAMPS_KEY) || "{}")?.[key]) === want) return true;
  } catch {
    // An unreadable note does not prove that the stamp had no reward.
  }
  try {
    for (const { id, record } of listReservationRecords()) {
      let body;
      try { body = JSON.parse(id); } catch { continue; }
      if (stampKeyFromBody(body) !== key) continue;
      if (norm(record?.previousUnrewardedTx) === want) return true;
      if (record?.savedWithoutReward === true && norm(record?.anchorTx) === want) return true;
    }
  } catch {
    // Unknown remains unconfirmed.
  }
  return false;
}

const UNREWARDED_STAMPS_KEY = "thyreos-abv-unrewarded-stamps";
function rememberUnrewardedStamp(botId, fingerprint, tx) {
  try {
    const parsed = JSON.parse(localStorage.getItem(UNREWARDED_STAMPS_KEY) || "{}");
    const map = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    map[String(botId || "") + ":" + fingerprint] = String(tx).toLowerCase().replace(/^0x/, "");
    localStorage.setItem(UNREWARDED_STAMPS_KEY, JSON.stringify(map));
  } catch {
    // Without this note a later retry says the reward could not be confirmed.
  }
}

async function currentRewardForTx(tx, botId, fingerprint) {
  const actions = await readRecentActionsFromService();
  const classified = rewardStateForTx(actions, tx);
  if (classified.kind === "current") {
    const text = classified.rewards
      .map((item) => {
        const rule = item.rule || item.rewardId || "reward";
        return messageFor("REWARD_LINE", AGENT_BV_NOUNS, { rule, status: formatRewardState(item.status), amount: formatRewardAmount(item.amount) });
      })
      .join("; ");
    return { kind: "current", text };
  }
  if (classified.kind === "none" || wasSavedAsUnrewarded(botId, fingerprint, tx)) return { kind: "none", text: "" };
  return { kind: "unconfirmed", text: "" };
}


function firstRewardPendingForDifferentStamp(actions, botId, fingerprint) {
  if (!Array.isArray(actions)) return false;
  const knowledge = anchorSendKnowledge(botId, fingerprint);
  const ownTx = knowledge.kind === "known" ? knowledge.tx : "";
  let savedActionId = "";
  try {
    savedActionId = String(loadReservationRecord(rewardsActionDetails())?.actionId || "");
  } catch {
    savedActionId = "";
  }
  for (const action of actions) {
    const rewardsList = Array.isArray(action?.rewards) ? action.rewards : [];
    const first = rewardsList.find((r) => r?.rule === "A1");
    if (!first) continue;
    const status = String(first.status || "");
    const pending = ["pending", "review", "approved", "paying", "held"].includes(status);
    if (!pending) continue;
    const tx = String(action?.tx || "").toLowerCase().replace(/^0x/, "");
    if (ownTx && tx && tx === ownTx) continue;
    if (savedActionId && action?.actionId === savedActionId) continue;
    return true;
  }
  return false;
}

// Ask the chain about the earlier transaction itself. Only included means confirmed.
async function earlierAnchorChainState(wallet, botId, fingerprint, tx, fallbackCommitment = "") {
  const n = (value) => String(value ?? "").trim().toLowerCase().replace(/^0x/, "");
  const hash = n(tx);
  if (!/^[0-9a-f]{64}$/.test(hash)) return "unknown";
  let found;
  try {
    found = await client.getTransaction(hash);
  } catch {
    return "unknown";
  }
  if (!found || (found.tx && n(found.tx) !== hash)) return "unknown";
  const candidates = [];
  const add = (owner, commitment, recordedTx) => {
    if (n(recordedTx) === hash && commitment) candidates.push({ owner: n(owner || wallet), commitment: n(commitment) });
  };
  const stamp = String(botId || "") + ":" + fingerprint;
  const shared = anchorGuard.read(wallet, stamp);
  if (shared.ok && shared.record) add(wallet, shared.record.commitment, shared.record.tx);
  try {
    for (const entry of anchorGuard.pending()) add(entry.wallet, entry.commitment, entry.tx);
  } catch {
    // Other saved records can still identify this transaction.
  }
  // The same stamp may have been anchored earlier by another wallet in this browser.
  const payload = n(found.payload);
  const recordedSender = payload.length === 240 ? payload.slice(64, 128) : n(found.sender);
  if (recordedSender && recordedSender !== n(wallet)) {
    const other = anchorGuard.read(recordedSender, stamp);
    if (other.ok && other.record) add(recordedSender, other.record.commitment, other.record.tx);
  }
  const history = historyEntryForTx(hash);
  if (history) {
    add(history.preimage?.attestor || history.preimage?.attestorHex || wallet, history.commitment, history.tx);
  }
  try {
    for (const { id, record } of listReservationRecords()) {
      let body = null;
      try { body = JSON.parse(id); } catch { /* Use the current wallet. */ }
      add(body?.sender || wallet, record?.anchorCommitment, record?.anchorTx);
    }
  } catch {
    // Other saved records can still identify this transaction.
  }
  if (fallbackCommitment) add(wallet, fallbackCommitment, hash);
  const cached = { getTransaction: async () => found };
  for (const candidate of candidates) {
    const checked = await checkAnchorOnChain(cached, {
      wallet: candidate.owner,
      tx: hash,
      commitment: candidate.commitment,
    });
    if (checked.state === "included" || checked.state === "pending") return checked.state;
  }
  return "unknown";
}

// Change only the unconfirmed-reward line that this click wrote before sending.
function showUnconfirmedRewardChainState(chainState) {
  if (!refusalAttempt?.anchoredMessage || !els.rewardsState) return;
  const anchored = messageFor("STATE_UNCONFIRMED_ANCHORED");
  const pending = messageFor("STATE_UNCONFIRMED_PENDING");
  const current = els.rewardsState.textContent;
  if (current !== anchored && current !== pending) return;
  if (chainState === "pending") els.rewardsState.textContent = pending;
  else if (chainState === "included") els.rewardsState.textContent = anchored;
}

const recoveryNorm = (value) => String(value ?? "").trim().toLowerCase().replace(/^0x/, "");

function stopForRecovery(text, key = "stop") {
  if (key === "read_failed") removeShownAnchorQuestion();
  return Object.assign(new Error(text), {
    friendly: text,
    recoveryText: text,
    recoveryStop: true,
    recoveryState: key,
    sendState: "not_sent",
  });
}

function recoveryStop(state, tx = "") {
  const key = {
    read_failed: "RECOVERY_READ_FAILED",
    confirmed: "ALREADY_ANCHORED_NOT_REPEATED",
    never_lands: "RECOVERY_NEVER_LANDS_STOPPED",
    settling: "RECOVERY_SETTLING",
    changed: "RECOVERY_CHANGED",
  }[state] || "RECOVERY_CHANGED";
  return stopForRecovery(messageFor(key, AGENT_BV_NOUNS, { tx }), state);
}

function approvalSnapshot(result) {
  return {
    tx: result.tx,
    state: result.state,
    warned: result.state !== "unknown" || result.waitedEnough || result.savedNonce === null,
  };
}

function savedAnchorDetails(wallet, botId, fingerprint, tx) {
  const hash = recoveryNorm(tx);
  const stamp = String(botId || "") + ":" + fingerprint;
  const details = { wallet, tx: hash, commitment: "", savedNonce: null, sentAt: undefined };
  const use = (owner, record) => {
    if (!record || recoveryNorm(record.tx) !== hash) return;
    if (owner) details.wallet = owner;
    if (record.commitment) details.commitment = record.commitment;
    if (isStrictNonce(record.nonce)) details.savedNonce = record.nonce;
    const time = record.sentAt ?? record.updatedAt;
    if (typeof time === "number") details.sentAt = time;
  };
  const shared = anchorGuard.read(wallet, stamp);
  if (shared.ok && shared.record && recoveryNorm(shared.record.tx) === hash) {
    use(wallet, shared.record);
    // An old shared record without a nonce stays an old record.
    if (isStrictNonce(details.savedNonce)) {
      details.consumerTx = anchorGuard.findConsumerTx(details.wallet, details.savedNonce, details.tx);
    }
    return details;
  }
  try {
    for (const entry of anchorGuard.pending()) {
      if (recoveryNorm(entry.tx) === hash) {
        use(entry.wallet || wallet, entry);
        if (isStrictNonce(details.savedNonce)) {
          details.consumerTx = anchorGuard.findConsumerTx(details.wallet, details.savedNonce, details.tx);
        }
        return details;
      }
    }
  } catch {
    // Other saved records may still identify the transaction.
  }
  try {
    for (const { id, record } of listReservationRecords()) {
      if (recoveryNorm(record?.anchorTx) !== hash && recoveryNorm(record?.previousUnrewardedTx) !== hash) continue;
      let body = null;
      try { body = JSON.parse(id); } catch { /* Use the current wallet. */ }
      if (body?.sender) details.wallet = body.sender;
      if (recoveryNorm(record.anchorTx) === hash) {
        details.commitment = record.anchorCommitment || details.commitment;
        if (isStrictNonce(record.anchorNonce)) details.savedNonce = record.anchorNonce;
        if (typeof record.anchorSentAt === "number") details.sentAt = record.anchorSentAt;
      }
    }
  } catch {
    // Other saved records may still identify the transaction.
  }
  const marker = anchorMarkerEntries().find((entry) => entry && recoveryNorm(entry.tx) === hash);
  if (marker) {
    if (marker.wallet) details.wallet = marker.wallet;
    if (!isStrictNonce(details.savedNonce) && isStrictNonce(marker.nonce)) details.savedNonce = marker.nonce;
    if (details.sentAt === undefined && typeof marker.sentAt === "number") details.sentAt = marker.sentAt;
  }
  const history = historyEntryForTx(hash);
  if (history) {
    const owner = history.preimage?.attestor || history.preimage?.attestorHex;
    if (owner) details.wallet = owner;
    details.commitment = details.commitment || history.commitment || "";
  }
  if (isStrictNonce(details.savedNonce)) {
    details.consumerTx = anchorGuard.findConsumerTx(details.wallet, details.savedNonce, details.tx);
  }
  return details;
}

async function recoverTx(details) {
  const consumerTx = details?.consumerTx || (
    isStrictNonce(details?.savedNonce)
      ? anchorGuard.findConsumerTx(details.wallet, details.savedNonce, details.tx)
      : ""
  );
  return checkTxRecovery(client, { ...details, consumerTx });
}

function readStoredMap(key) {
  const raw = localStorage.getItem(key);
  if (raw == null || raw === "") return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Unreadable saved data.");
  return parsed;
}

// Replace every local reference to a transaction the user agreed to abandon.
function replaceAbandonedAnchor(recovery, replacement, commitment, markerAttempt) {
  const old = recoveryNorm(recovery.tx);
  const next = recoveryNorm(replacement);
  const key = recovery.botId + ":" + recovery.fingerprint;
  const rollback = [];
  const storageKeys = [SENT_STAMPS_KEY, REWARDS_RESERVATION_STORE_KEY, ANCHOR_MARKER_KEY, UNCONFIRMED_ANCHORS_KEY, UNREWARDED_STAMPS_KEY];
  for (const k of storageKeys) {
    const before = localStorage.getItem(k);
    rollback.push({ k, before, after: before });
  }
  const restore = () => {
    for (const item of rollback) {
      try {
        if (item.after !== item.before && localStorage.getItem(item.k) === item.after) {
          if (item.before == null) localStorage.removeItem(item.k);
          else localStorage.setItem(item.k, item.before);
        }
      } catch {
        // Keep the remaining saved state.
      }
    }
  };
  const track = () => {
    for (const item of rollback) item.after = localStorage.getItem(item.k);
  };
  const change = (fn) => {
    try {
      fn();
    } finally {
      track();
    }
  };
  try {
    change(() => {
      const map = readStoredMap(SENT_STAMPS_KEY);
      if (recoveryNorm(map[key]) === old) {
        map[key] = next;
        localStorage.setItem(SENT_STAMPS_KEY, JSON.stringify(map));
      }
    });
    change(() => {
      const store = readStoredMap(REWARDS_RESERVATION_STORE_KEY);
      let changed = false;
      for (const [id, record] of Object.entries(store)) {
        if (!record || typeof record !== "object") continue;
        let body = null;
        try { body = JSON.parse(id); } catch { /* Match by transaction below. */ }
        if (body && stampKeyFromBody(body) !== key) continue;
        if (recoveryNorm(record.anchorTx) === old) {
          record.anchorTx = next;
          record.anchorCommitment = recoveryNorm(commitment);
          delete record.anchorNonce;
          delete record.anchorSentAt;
          changed = true;
        }
        if (recoveryNorm(record.previousUnrewardedTx) === old) {
          record.previousUnrewardedTx = null;
          changed = true;
        }
      }
      if (changed) localStorage.setItem(REWARDS_RESERVATION_STORE_KEY, JSON.stringify(store));
    });
    change(() => {
      const entries = anchorMarkerEntries();
      let changed = false;
      const nextEntries = entries.map((entry) => {
        if (!entry || !matchesMarkerStamp(entry, recovery.botId, recovery.fingerprint)) return entry;
        if (recoveryNorm(entry.tx) === old) {
          changed = true;
          return { ...entry, tx: next };
        }
        return entry;
      });
      if (changed) storeAnchorMarkerEntries(nextEntries);
    });
    change(() => {
      const raw = localStorage.getItem(UNCONFIRMED_ANCHORS_KEY);
      if (!raw) return;
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) throw new Error("Unreadable saved data.");
      let changed = false;
      const rest = list.map((entry) => {
        if (entry && entry.key === key && recoveryNorm(entry.tx) === old) {
          changed = true;
          return { ...entry, tx: next };
        }
        return entry;
      });
      if (changed) localStorage.setItem(UNCONFIRMED_ANCHORS_KEY, JSON.stringify(rest));
    });
    change(() => {
      const map = readStoredMap(UNREWARDED_STAMPS_KEY);
      if (recoveryNorm(map[key]) === old) {
        delete map[key];
        localStorage.setItem(UNREWARDED_STAMPS_KEY, JSON.stringify(map));
      }
    });
    if (recoveryNorm(unconfirmedAnchors.get(key)) === old) unconfirmedAnchors.delete(key);
    for (let i = unsavedAnchors.length - 1; i >= 0; i--) {
      if (recoveryNorm(unsavedAnchors[i].tx) === old) unsavedAnchors.splice(i, 1);
    }
  } catch {
    restore();
    throw saveFailedBeforeSend();
  }
  return restore;
}

function saveFailedBeforeSend() {
  const text = messageFor("SAVE_FAILED_BEFORE_SEND");
  return Object.assign(new Error(text), { friendly: text, sendState: "not_sent", storageFailure: true });
}

async function onAnchor() {
  if (state.busy) return;
  if (state.faucetBusy || state.createBusy || state.unlockBusy) {
    setStatus("Wait for the current wallet or faucet operation to finish.");
    return;
  }
  if (!state.wallet) {
    setError("Create a throwaway wallet first.");
    return;
  }
  // Pin the signing wallet before any await, stamp build, or confirmation dialog.
  const signingWallet = state.wallet;
  const signingAddress = String(signingWallet.addressHex || "");
  pinnedSigningWallet = signingWallet;
  pinnedSigningAddress = signingAddress;
  // Take the busy flag before any await or confirmation dialog.
  state.busy = true;
  els.anchor.disabled = true;
  setError("");
  clearLookupUi();
  hidePartialChoice();
  updateWalletControls();
  els.anchorProgress.hidden = false;
  anchorDidNotFinish = false;
  let sendLease = null;
  let acceptedTx = "";
  let landedTx = "";
  let sendWallet = "";
  let sendStamp = "";
  try {
    assertPinnedSigningWallet();
    const sendingWallet = signingWallet;
    const source = Number(els.sourceChain.value);
    if (REFUSED_SOURCE_CHAIN_IDS.has(source)) {
      throw Object.assign(new Error("Mainnet source chains are refused."), {
        code: "mainnet_refused",
      });
    }
    els.anchorProgress.textContent = "Checking the pinned testnet chain...";
    setStatus("Checking the " + THYREOS_NETWORK.name + "...");
    await client.getHeight();
    assertPinnedSigningWallet();

    const originalFingerprint = els.fingerprint.value.trim().toLowerCase().replace(/^0x/, "");
    state.originalFingerprint = originalFingerprint;
    const markerAttempt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const markerBotId = els.botId.value;
    const ownMarker = () => anchorMarkerEntries().find((entry) => entry?.attempt === markerAttempt) || null;
    sendWallet = String(sendingWallet.addressHex || "");
    sendStamp = els.botId.value + ":" + originalFingerprint;
    let repeatApproved = false;
    let approvedSnapshot = undefined;
    let approvedRecovery = null;
    let recovery = null;
    let recoveryDetails = null;
    let initialRecoveryCheck = null;
    const approveCurrent = () => {
      repeatApproved = true;
      approvedSnapshot = anchorGuard.snapshot(sendWallet, sendStamp);
    };
    const marker = readAnchorMarker(els.botId.value, originalFingerprint);
    const markerHere = marker && marker.botId === els.botId.value && marker.fingerprint === originalFingerprint;
    // Only a save that really failed in this tab is a storage-full case.
    // Every tab writes the marker, and history belongs to each tab, so a marker
    // without a history entry here does not mean that saving failed.
    const unsaved =
      unsavedAnchors.find(
        (item) => item.botId === els.botId.value && item.fingerprint === originalFingerprint,
      ) || (markerHere && marker.unsaved === true && marker.tx && !historyEntryForTx(marker.tx) ? { tx: marker.tx } : null);
    const maybeUnsaved = markerHere && !marker.tx && !unsaved;
    // A current shared record is checked under the cross-tab lock. The old
    // marker only needs its own question when no such record exists.
    const sharedRecord = anchorGuard.read(sendWallet, sendStamp);
    const deferToGuard = Boolean(maybeUnsaved && sharedRecord.ok && sharedRecord.record);
    if ((maybeUnsaved && !deferToGuard) || unsaved) {
      const earlyTx = unsaved?.tx || (sharedRecord.ok && sharedRecord.record?.tx) || "";
      if (earlyTx) {
        const early = await recoverTx(savedAnchorDetails(sendWallet, els.botId.value, originalFingerprint, earlyTx));
        if (early.state === "read_failed") throw recoveryStop("read_failed");
        if (early.state === "settling") throw recoveryStop("settling", earlyTx);
      }
    }
    if (
      maybeUnsaved && !deferToGuard &&
      await askAnchorQuestion(messageFor(marker.unsaved === true
        ? "STORAGE_MAYBE_ANCHORED_WARNING"
        : "UNKNOWN_MARKER_RETRY_WARNING")) !== true
    ) {
      setStatus("");
      els.anchorProgress.textContent = "Anchor not repeated.";
      return;
    }
    const earlyRecovery = await (async () => {
      if (!unsaved?.tx) return false;
      const early = await recoverTx(savedAnchorDetails(sendWallet, els.botId.value, originalFingerprint, unsaved.tx));
      if (early.state === "read_failed") throw recoveryStop("read_failed");
      if (early.state === "settling") throw recoveryStop("settling", unsaved.tx);
      return early.state === "never_lands" || (early.state === "unknown" && (early.waitedEnough || early.savedNonce === null));
    })();
    if (unsaved && !earlyRecovery && await askAnchorQuestion(messageFor("STORAGE_FULL_RETRY_WARNING", AGENT_BV_NOUNS, { tx: unsaved.tx })) !== true) {
      setStatus(messageFor("STORAGE_FULL", AGENT_BV_NOUNS, { tx: unsaved.tx }));
      els.anchorProgress.textContent = "Anchor not repeated.";
      return;
    }
    if ((maybeUnsaved && !deferToGuard) || (unsaved && !earlyRecovery)) approveCurrent();
    els.anchorProgress.textContent = "Building the off-chain stamp and 32-byte commitment...";
    const built = buildAgentBvStamp(currentStampInput());
    let commitmentHex = built.commitmentHex;
    let lookupStamp = built.stamp;

    activeReservation = null;
    refusalAttempt = null;
    lastFirstActionBlockedKey = "";
    let previousUnrewarded = null;
    if (state.rewardsEnabled) {
      refusalAttempt = { unconfirmed: false };
      try {
        const saved = loadReservationRecord(rewardsActionDetails());
        if (saved?.previousUnrewardedTx) previousUnrewarded = saved.previousUnrewardedTx;
      } catch {
        // Nothing saved to reuse.
      }
      const key = els.botId.value + ":" + originalFingerprint;
      if (!previousUnrewarded) {
        previousUnrewarded = readUnconfirmedAnchors().find((e) => e.key === key)?.tx || unconfirmedAnchors.get(key) || null;
      }
    }
    let recoveredAnchorTx = "";
    let savedWithoutReward = false;
    let reservationExpiredBeforeAnchor = false;
    if (state.rewardsEnabled && rewards.hasSession()) {
      els.anchorProgress.textContent = "Reserving the testnet reward...";
      try {
        const currentIds = new Set([reservationActionId(rewardsActionDetails())]);
        const savedBase = loadReservationRecord(rewardsActionDetails());
        if (savedBase?.partialBody) currentIds.add(reservationActionId(savedBase.partialBody));
        const lostEarlier = await settleEarlierAnchoredReservations(currentIds);
        pendingLostEarlier = lostEarlier;
        const warnings = [];
        const recent = await readRecentActionsFromService();
        if (firstRewardPendingForDifferentStamp(recent, els.botId.value, originalFingerprint)) {
          warnings.push(messageFor("FIRST_REWARD_PENDING_WARNING"));
        }
        if (await hasUnresolvedUnanchoredEarlier(currentIds)) {
          warnings.push(messageFor("EARLIER_UNANCHORED_WARNING"));
        }
        showRewardsWarning(warnings.join(" "));
        rememberRewardsAction(await reserveRewardedAction());
        if (state.rewardsAction?.actionId && activeReservation?.anchorTx) {
          // This action already anchored once, and its reply or report was lost.
          // Recover the reservation with the saved key and report that same
          // transaction. Never anchor this stamp a second time.
          recoveredAnchorTx = activeReservation.anchorTx;
          if (activeReservation.anchorCommitment) commitmentHex = activeReservation.anchorCommitment;
        }
        if (!state.rewardsAction.builderId && state.rewardsAction.bindingRecord?.builderId) {
          state.rewardsAction.builderId = state.rewardsAction.bindingRecord.builderId;
        }
        renderRewardsAction(state.rewardsAction);
        // A replay returns the original 201 even after the reservation expired,
        // so check expiresAt before anchoring or submitting.
        const liveReservation = state.rewardsAction?.actionId ? await readActionState(state.rewardsAction.actionId) : null;
        if (reservationExpired(liveReservation) || reservationExpired(state.rewardsAction)) {
          const rewardedAnchor =
            Boolean(recoveredAnchorTx) &&
            Boolean(activeReservation?.anchorCommitment) &&
            String(state.rewardsAction?.commitment || "").toLowerCase().replace(/^0x/, "") ===
              activeReservation.anchorCommitment;
          // Always ask the service, even when this browser has no rewarded anchor saved.
          const checked = await checkExpiredReplay(state.rewardsAction.actionId);
          const expiredState = expiredReservationState(checked.action, rewardedAnchor);
          reservationExpiredBeforeAnchor = true;
          if (expiredState === "RECORDED") {
            // The submission was recorded. Show the real state.
            rememberRewardsAction({ ...state.rewardsAction, ...checked.action });
            renderRewardsAction(state.rewardsAction);
            settleActiveReservation();
            startRewardsRecheckIfNeeded(state.rewardsAction);
            reservationExpiredBeforeAnchor = false;
          } else if (expiredState === "STATE_UNCONFIRMED") {
            // The service could not prove the reward is lost.
            state.rewardsAction = null;
            if (els.rewardsState) els.rewardsState.textContent = messageFor("STATE_UNCONFIRMED");
          } else {
            settleActiveReservation();
            state.rewardsAction = null;
            if (expiredState === "REWARD_LOST_EXPIRED") {
              if (els.rewardsState) els.rewardsState.textContent = messageFor("REWARD_LOST_EXPIRED");
            } else {
              // Nothing rewarded was anchored for the expired reservation. Ask for a
              // new reservation with a new key, and anchor a new transaction for it.
              recoveredAnchorTx = "";
              commitmentHex = built.commitmentHex;
              lookupStamp = built.stamp;
              try {
                rememberRewardsAction(await reserveRewardedAction());
                if (state.rewardsAction?.commitment) {
                  commitmentHex = String(state.rewardsAction.commitment).toLowerCase().replace(/^0x/, "");
                }
                if (state.rewardsAction?.stamp) lookupStamp = state.rewardsAction.stamp;
                renderRewardsAction(state.rewardsAction);
              } catch (err) {
                if (err?.stopAnchor) throw err;
                state.rewardsAction = null;
                if (err?.registrationRateLimited) {
                  if (previousUnrewarded) {
                    showRateLimit(err);
                  } else {
                    await chooseUnrewardedDuringWait(err);
                    savedWithoutReward = true;
                    if (els.rewardsState) els.rewardsState.textContent = messageFor("SAVED_WITHOUT_REWARD_NEW");
                  }
                } else {
                  const definite =
                    (err?.code === "cap_reached" && err?.skipped) ||
                    (reservationFailureIsDefinite(err) && ![404, 410].includes(Number(err.status)));
                  if (!definite && err?.code !== "first_action_in_progress") {
                    const goOn = await askAnchorQuestion(messageFor("RESERVATION_UNCONFIRMED"));
                    if (!goOn) {
                      if (els.rewardsState) els.rewardsState.textContent = messageFor("STATE_UNCONFIRMED");
                      throw stopWithoutAnchor();
                    }
                    savedWithoutReward = true;
                  }
                  if (els.rewardsState) {
                    els.rewardsState.textContent =
                      err?.code === "first_action_in_progress"
                        ? await firstActionBlockedMessage()
                        : (definite
                            ? messageFor("RESERVATION_EXPIRED_THEN_UNREWARDED", AGENT_BV_NOUNS, { detail: rewardErrorDetail(err) })
                            : messageFor("STATE_UNCONFIRMED"));
                  }
                }
              }
            }
          }
        } else {
          if (!recoveredAnchorTx && state.rewardsAction?.commitment) {
            commitmentHex = String(state.rewardsAction.commitment).toLowerCase().replace(/^0x/, "");
          }
          if (state.rewardsAction?.stamp && !recoveredAnchorTx) {
            lookupStamp = state.rewardsAction.stamp;
          }
          if (els.rewardsFingerprint) {
            els.rewardsFingerprint.hidden = false;
            els.rewardsFingerprint.textContent =
              `Project fingerprint: ${originalFingerprint}. Rewarded stamp fingerprint: ${lookupStamp.fingerprint || commitmentHex}.`;
          }
        }
      } catch (err) {
        if (err?.stopAnchor) throw err;
        rewardWatcher.stop();
        state.rewardsAction = null;
        if (isRewardsSessionExpired(err) && err?.status !== 410) {
          // The session ended. Clear it so the ERC-8004 notice matches the unrewarded stamp.
          endRewardsSession();
        }
        if (activeReservation?.anchorTx) {
          // The earlier attempt already anchored this stamp. Do not anchor it again.
          recoveredAnchorTx = activeReservation.anchorTx;
          if (activeReservation.anchorCommitment) commitmentHex = activeReservation.anchorCommitment;
        } else if (err?.registrationRateLimited) {
          if (!previousUnrewarded) {
            await chooseUnrewardedDuringWait(err);
            savedWithoutReward = true;
          }
        } else if (reservationUncertain(err)) {
          // No reservation was confirmed and nothing was anchored yet. Ask before
          // saving the stamp without a reward.
          const goOn = await askAnchorQuestion(messageFor("RESERVATION_UNCONFIRMED"));
          if (!goOn) throw stopWithoutAnchor();
          savedWithoutReward = true;
          if (activeReservation && loadReservationRecord(activeReservation.body)) {
            updateReservationRecord(activeReservation.body, { savedWithoutReward: true });
          }
        }
        const earlierSavedWithoutReward = Boolean(activeReservation?.savedWithoutReward);
        if (els.rewardsState) {
          if (err?.registrationRateLimited && !savedWithoutReward) {
            els.rewardsState.textContent = recoveredAnchorTx && earlierSavedWithoutReward
              ? messageFor("SAVED_WITHOUT_REWARD_NEW")
              : recoveredAnchorTx
                ? rateLimitText(err, "RESERVATION_RATE_LIMITED_ANCHORED")
                : rateLimitText(err);
          } else if (savedWithoutReward || (recoveredAnchorTx && earlierSavedWithoutReward)) {
            els.rewardsState.textContent = messageFor("SAVED_WITHOUT_REWARD_NEW");
          } else if (recoveredAnchorTx && reservationUncertain(err)) {
            els.rewardsState.textContent = messageFor("REPORT_UNCONFIRMED");
            if (refusalAttempt) refusalAttempt.anchoredMessage = true;
          } else if (err?.code === "first_action_in_progress") {
            els.rewardsState.textContent = await firstActionBlockedMessage();
          } else if (isRewardsSessionExpired(err) && err?.status !== 410 && recoveredAnchorTx) {
            els.rewardsState.textContent = messageFor("REPORT_UNCONFIRMED_SESSION_EXPIRED");
          } else if (isRewardsSessionExpired(err) && err?.status !== 410) {
            els.rewardsState.textContent = messageFor("SESSION_EXPIRED_BEFORE_ANCHOR");
          } else {
            const definite =
              (err?.code === "cap_reached" && err?.skipped) ||
              (reservationFailureIsDefinite(err) && ![404, 410].includes(Number(err.status)));
            if (recoveredAnchorTx || !definite) {
              // An earlier anchor, or an answer that is not a definite refusal,
              // does not prove that this stamp is unrewarded.
              els.rewardsState.textContent = messageFor("STATE_UNCONFIRMED");
            } else {
              els.rewardsState.textContent = messageFor("UNREWARDED_DEFINITE", AGENT_BV_NOUNS, { detail: rewardErrorDetail(err) });
            }
          }
        }
      }
    }

    const unconfirmedKey = els.botId.value + ":" + originalFingerprint;

    // Classify the earlier transaction before reusing it or offering another send.
    {
      const shared = anchorGuard.read(sendWallet, sendStamp);
      const sharedTx = shared.ok && shared.record?.tx ? shared.record.tx : "";
      let earlierTx = recoveredAnchorTx || sharedTx;
      if (!earlierTx && state.rewardsEnabled) {
        const known = anchorSendKnowledge(els.botId.value, originalFingerprint);
        if (known.kind === "known") earlierTx = known.tx;
      }
      if (!earlierTx) {
        earlierTx = historyTxForStamp(els.botId.value, originalFingerprint);
        if (earlierTx) {
          const entry = historyEntryForTx(earlierTx);
          const owner = recoveryNorm(entry?.preimage?.attestor || entry?.preimage?.attestorHex);
          if (owner && owner !== recoveryNorm(sendWallet)) earlierTx = "";
        }
      }
      if (!earlierTx) {
        const currentMarker = readAnchorMarker(els.botId.value, originalFingerprint);
        if (currentMarker?.tx) earlierTx = currentMarker.tx;
      }

      // Another tab may have replaced the transaction remembered by this reward record.
      // Check the current shared transaction too.
      const candidates = [];
      if (earlierTx) candidates.push(earlierTx);
      if (sharedTx && recoveryNorm(sharedTx) !== recoveryNorm(earlierTx)) candidates.push(sharedTx);

      const checked = [];
      for (const candidate of candidates) {
        const details = savedAnchorDetails(sendWallet, els.botId.value, originalFingerprint, candidate);
        // Some older reward notes do not save which wallet sent the transaction.
        if (!details.commitment && !isStrictNonce(details.savedNonce)) {
          try {
            const found = await client.getTransaction(details.tx);
            const payload = recoveryNorm(found?.payload);
            const sender = payload.length === 240 ? payload.slice(64, 128) : recoveryNorm(found?.sender);
            const commitment = payload.length === 240 ? payload.slice(128, 192) : recoveryNorm(found?.commitment);
            if (sender && sender !== recoveryNorm(details.wallet)) {
              const other = anchorGuard.read(sender, sendStamp);
              if (other.ok && other.record && recoveryNorm(other.record.tx) === details.tx) {
                Object.assign(details, savedAnchorDetails(sender, els.botId.value, originalFingerprint, details.tx), { wallet: sender });
              } else {
                details.wallet = sender;
                details.commitment = commitment;
              }
            }
          } catch {
            // The classifier below reads again and reports any read failure.
          }
        }
        const result = await recoverTx(details);
        if (result.state === "read_failed") throw recoveryStop("read_failed");
        if (result.state === "settling") throw recoveryStop("settling", details.tx);
        checked.push({ details, result });
      }

      let chosen = checked[0] || null;
      if (checked.length > 1) {
        const first = checked[0];
        const latest = checked[1];
        // The shared guard holds the latest send for this wallet and stamp.
        if (first.result.state !== "confirmed") {
          chosen = latest;
          if (recoveredAnchorTx && latest.result.state !== "never_lands" &&
              !(latest.result.state === "unknown" && latest.result.waitedEnough)) {
            recoveredAnchorTx = latest.details.tx;
            if (latest.details.commitment) commitmentHex = latest.details.commitment;
          }
        }
      }
      recoveryDetails = chosen ? chosen.details : null;
      if (chosen) initialRecoveryCheck = chosen.result;
      const result = chosen?.result;
      const needsRecovery = Boolean(result && (
        result.state === "never_lands" ||
        (result.state === "unknown" && (result.waitedEnough || !isStrictNonce(chosen.details.savedNonce)))
      ));
      if (needsRecovery) {
        const oldTx = chosen.details.tx;
        const question = result.state === "never_lands" ? "RECOVERY_NEVER_LANDS_WARNING" : "RECOVERY_UNKNOWN_WARNING";
        const beforeQuestion = anchorGuard.snapshot(sendWallet, sendStamp);
        const yes = await askAnchorQuestion(messageFor(question, AGENT_BV_NOUNS, { tx: oldTx }));
        if (yes !== true) {
          const text = messageFor(
            result.state === "never_lands" ? "RECOVERY_NEVER_LANDS_STOPPED" : "UNKNOWN_CHAIN_NOT_REPEATED",
            AGENT_BV_NOUNS,
            { tx: oldTx },
          );
          setStatus(text);
          if (state.rewardsEnabled && els.rewardsState) els.rewardsState.textContent = text;
          els.anchorProgress.textContent = "Anchor not repeated.";
          return;
        }
        recovery = {
          tx: oldTx,
          botId: els.botId.value,
          fingerprint: originalFingerprint,
          details: chosen.details,
          approved: approvalSnapshot(result),
          restore: null,
        };
        recoveredAnchorTx = "";
        previousUnrewarded = null;
        if (state.rewardsEnabled && state.rewardsAction?.commitment) {
          commitmentHex = recoveryNorm(state.rewardsAction.commitment);
          if (state.rewardsAction.stamp) lookupStamp = state.rewardsAction.stamp;
        } else if (recoveryNorm(chosen.details.wallet) !== recoveryNorm(sendWallet)) {
          commitmentHex = built.commitmentHex;
        } else {
          commitmentHex = chosen.details.commitment || commitmentHex;
        }
        if (anchorGuard.snapshot(sendWallet, sendStamp) !== beforeQuestion) throw recoveryStop("changed", oldTx);
        approveCurrent();
        approvedRecovery = recovery.approved;
      }
    }

    if (!recovery && !recoveredAnchorTx && previousUnrewarded) {
      if (state.rewardsAction?.actionId) {
        // A new reservation is available. Anchor again only with the user's agreement.
        const again = await askAnchorQuestion(
          messageFor("ALREADY_ANCHORED_RETRY_WARNING", AGENT_BV_NOUNS, { tx: previousUnrewarded }),
        );
        if (again !== true) {
          try {
            if (activeReservation && loadReservationRecord(activeReservation.body)) {
              updateReservationRecord(activeReservation.body, { previousUnrewardedTx: previousUnrewarded });
            }
          } catch {
            // The in-memory note below still protects this page.
          }
          unconfirmedAnchors.set(unconfirmedKey, previousUnrewarded);
          const text = messageFor("ALREADY_ANCHORED_NOT_REPEATED", AGENT_BV_NOUNS, { tx: previousUnrewarded });
          setStatus(text);
          if (els.rewardsState) els.rewardsState.textContent = text;
          els.anchorProgress.textContent = "Anchor not repeated.";
          return;
        }
        approveCurrent();
      } else {
        // No new reservation: keep showing the earlier anchor and send nothing.
        recoveredAnchorTx = previousUnrewarded;
        const earlier = historyEntryForTx(previousUnrewarded);
        if (earlier?.commitment) commitmentHex = earlier.commitment;
        try {
          if (activeReservation && loadReservationRecord(activeReservation.body)) {
            updateReservationRecord(activeReservation.body, { previousUnrewardedTx: previousUnrewarded });
          }
        } catch {
          // Ignore.
        }
      }
    }
    if (state.rewardsEnabled && !recoveredAnchorTx && !recovery) {
      // One step: what this browser knows about this stamp.
      const knowledge = anchorSendKnowledge(els.botId.value, originalFingerprint);
      const earlierReward = knowledge.kind === "known"
        ? await currentRewardForTx(knowledge.tx, els.botId.value, originalFingerprint)
        : { kind: "unconfirmed", text: "" };
      const rewardText = earlierReward.text;
      // One step: the shared module decides from that knowledge and the classified service state.
      const repeatDecision = decideRepeatAnchor({
        rewardsEnabled: state.rewardsEnabled,
        recoveredAnchorTx,
        knowledgeKind: knowledge.kind,
        knownTx: knowledge.tx,
        previousUnrewarded,
        rewardState: earlierReward.kind,
        savedAsUnrewarded: knowledge.kind === "known" && wasSavedAsUnrewarded(els.botId.value, originalFingerprint, knowledge.tx),
        hasNewReservation: Boolean(state.rewardsAction?.actionId),
        reservationExpiredBeforeAnchor,
        firstActionBlockedKey: lastFirstActionBlockedKey,
      });
      if (repeatDecision === "lost_no_send") {
          // This stamp was already anchored for a reservation that expired, and no new
          // reservation is available. Do not send another transaction. Say the reward was lost.
          const text = messageFor("REWARD_LOST_EXPIRED");
          setStatus(text);
          if (els.rewardsState) els.rewardsState.textContent = text;
          els.anchorProgress.textContent = "Anchor not repeated.";
          return;
        }
      if (repeatDecision === "already_anchored_rewarded") {
          recoveredAnchorTx = knowledge.tx;
          const chainState = await earlierAnchorChainState(sendWallet, els.botId.value, originalFingerprint, knowledge.tx, commitmentHex);
          const statusKey = chainState === "pending" ? "PENDING_NOT_REPEATED" : "ALREADY_ANCHORED_NOT_REPEATED";
          const text = messageFor(statusKey, AGENT_BV_NOUNS, { tx: knowledge.tx });
          setStatus(text);
          if (els.rewardsState) els.rewardsState.textContent = (text + " " + rewardText).trim();
          els.anchorProgress.textContent = "Anchor not repeated.";
          return;
        }
      if (repeatDecision === "ask_retry" || repeatDecision === "ask_retry_unconfirmed") {
        let warning = repeatDecision === "ask_retry"
          ? "ALREADY_ANCHORED_RETRY_WARNING"
          : "ALREADY_ANCHORED_UNCONFIRMED_RETRY_WARNING";
        let cancelled = "ALREADY_ANCHORED_NOT_REPEATED";
        if (repeatDecision === "ask_retry_unconfirmed") {
          const chainState = await earlierAnchorChainState(sendWallet, els.botId.value, originalFingerprint, knowledge.tx, commitmentHex);
          showUnconfirmedRewardChainState(chainState);
          if (chainState === "pending") {
            warning = "PENDING_UNCONFIRMED_RETRY_WARNING";
            cancelled = "PENDING_NOT_REPEATED";
          } else if (chainState !== "included") {
            warning = "UNKNOWN_CHAIN_RETRY_WARNING";
            cancelled = "UNKNOWN_CHAIN_NOT_REPEATED";
          }
        }
        const again = await askAnchorQuestion(
          messageFor(warning, AGENT_BV_NOUNS, { tx: knowledge.tx }),
        );
        if (again !== true) {
          const text = messageFor(cancelled, AGENT_BV_NOUNS, { tx: knowledge.tx });
          setStatus(text);
          if (els.rewardsState) els.rewardsState.textContent = text;
          els.anchorProgress.textContent = "Anchor not repeated.";
          return;
        }
        approveCurrent();
      } else if (repeatDecision === "ask_maybe") {
        const currentMarker = readAnchorMarker(els.botId.value, originalFingerprint);
        const shared = anchorGuard.read(sendWallet, sendStamp);
        // Another tab may still be sending. Let the lock finish and then ask
        // with the chain result. Other uncertain cases keep the existing warning.
        const inFlight = Boolean(
          shared.ok && shared.record && shared.record.status === "sending" &&
          currentMarker && !currentMarker.tx &&
          currentMarker.botId === els.botId.value &&
          currentMarker.fingerprint === originalFingerprint
        );
        const markerWithoutHash = Boolean(
          currentMarker && !currentMarker.tx &&
          currentMarker.botId === els.botId.value &&
          currentMarker.fingerprint === originalFingerprint
        );
        const unreadableData =
          reservationStoreUncertain() || notesUnreadable() || notesHaveDamagedEntry() ||
          sentStampsUnreadable() || markerUnreadable() ||
          stampRecordMaybeAnchored(els.botId.value, originalFingerprint) === true;
        // Only a save that really failed here is a storage-full case.
        const uncertainWarning = unreadableData
          ? "UNREADABLE_DATA_RETRY_WARNING"
          : markerWithoutHash && currentMarker.unsaved === true
            ? "STORAGE_MAYBE_ANCHORED_WARNING"
            : "UNKNOWN_MARKER_RETRY_WARNING";
        if (!inFlight && await askAnchorQuestion(messageFor(uncertainWarning)) !== true) {
          setStatus("");
          els.anchorProgress.textContent = "Anchor not repeated.";
          return;
        }
        if (!inFlight) approveCurrent();
      }
    }
    if (repeatApproved && !approvedRecovery && initialRecoveryCheck) {
      approvedRecovery = approvalSnapshot(initialRecoveryCheck);
    }
    if (!recoveredAnchorTx) {
      if (refusalAttempt?.anchoredMessage && els.rewardsState?.textContent === messageFor("STATE_UNCONFIRMED_ANCHORED")) {
        const known = anchorSendKnowledge(els.botId.value, originalFingerprint);
        if (known.kind === "known") {
          showUnconfirmedRewardChainState(
            await earlierAnchorChainState(sendWallet, els.botId.value, originalFingerprint, known.tx, commitmentHex),
          );
        }
      }
      // Older builds kept anchors only in this tab's history. Use that only as
      // an additional hint; the shared record is what other tabs see.
      let legacy = null;
      const legacyTx = historyTxForStamp(els.botId.value, originalFingerprint);
      if (legacyTx) {
        const entry = historyEntryForTx(legacyTx);
        const payloadSender = String(entry?.preimage?.attestor || entry?.preimage?.attestorHex || "").toLowerCase().replace(/^0x/, "");
        if (!payloadSender || payloadSender === sendWallet.toLowerCase()) {
          legacy = { status: "sent", tx: legacyTx, commitment: String(entry?.commitment || commitmentHex) };
        }
      }
      if (!legacy) {
        const currentMarker = readAnchorMarker(els.botId.value, originalFingerprint);
        if (
          currentMarker?.tx && currentMarker.botId === els.botId.value &&
          currentMarker.fingerprint === originalFingerprint && !historyEntryForTx(currentMarker.tx)
        ) {
          legacy = { status: "sent", tx: String(currentMarker.tx), commitment: String(commitmentHex) };
        }
      }
      let unreadableMarker = false;
      if (!legacy && !state.rewardsEnabled && markerUnreadable()) {
        // The damaged marker may have recorded an earlier send of this stamp.
        unreadableMarker = true;
        legacy = { status: "unknown", tx: null, commitment: String(commitmentHex) };
      }
      if (recovery && recoveryNorm(recovery.details.wallet) === recoveryNorm(sendWallet)) {
        legacy = {
          status: "sent",
          tx: recovery.tx,
          commitment: recovery.details.commitment || commitmentHex,
          nonce: recovery.details.savedNonce,
          ...(typeof recovery.details.sentAt === "number" ? { sentAt: recovery.details.sentAt } : {}),
        };
      }
      sendLease = await anchorGuard.begin({
        ...(unreadableMarker ? { legacyPrompt: messageFor("UNREADABLE_DATA_RETRY_WARNING") } : {}),
        wallet: sendWallet,
        stamp: sendStamp,
        commitment: commitmentHex,
        approved: repeatApproved,
        approvedSnapshot,
        approvedRecovery,
        legacy,
        label: els.botId.value,
      });
      if (!sendLease.proceed && sendLease.reason === "save") {
        sendLease = null;
        throw saveFailedBeforeSend();
      }
      if (!sendLease.proceed && (sendLease.reason === "read_failed" || sendLease.reason === "changed" || sendLease.reason === "settling")) {
        const reason = sendLease.reason;
        const tx = recoveryDetails?.tx || sendLease.presence?.tx || "";
        sendLease = null;
        throw recoveryStop(reason, tx);
      }
      if (sendLease.presence?.recovery) {
        approvedRecovery = approvalSnapshot({
          tx: sendLease.presence.tx,
          state: sendLease.presence.recovery,
          waitedEnough: sendLease.presence.waitedEnough,
          savedNonce: sendLease.presence.savedNonce,
        });
      }
      if (!sendLease.proceed) {
        const previousTx = sendLease.presence?.tx || sendLease.previous?.tx || "";
        const text = previousTx && sendLease.presence?.state === "included"
          ? messageFor("ALREADY_ANCHORED_NOT_REPEATED", AGENT_BV_NOUNS, { tx: previousTx })
          : "This stamp was not anchored again.";
        setStatus(text);
        els.anchorProgress.textContent = "Anchor not repeated.";
        sendLease = null;
        return;
      }
      const markerSaved = writeAnchorMarker({ botId: markerBotId, fingerprint: originalFingerprint, tx: null, attempt: markerAttempt });
      if (!markerSaved) throw saveFailedBeforeSend();
    }
    let submitted = { receipt: { commitmentHex } };
    if (!recoveredAnchorTx) {
      els.anchorProgress.textContent = "Signing the anchor in this browser...";
      setStatus("Signing locally. The secret key stays in memory.");
      submitted = await submitGate.transport.submit(
        submitGate.network,
        `anchor-${commitmentHex.slice(0, 16)}`,
        { commitmentHex },
      );
    }
    let receipt;
    if (recoveredAnchorTx) {
      receipt = { tx: recoveredAnchorTx };
    } else {
      try {
        assertPinnedSigningWallet();
        receipt = await withWalletSendLock(signingWallet.addressHex, async () => {
          assertPinnedSigningWallet();
          if (!state.wallet || state.wallet.addressHex !== signingWallet.addressHex) {
            throw Object.assign(new Error("The wallet changed before sending. Nothing was sent."), { sendState: "not_sent" });
          }
          // Recheck the earlier transaction after waiting for the wallet lock.
          const previousSent = sendLease?.previous;
          let earlier = null;
          if (recovery) earlier = recovery.details;
          else if (previousSent?.tx) {
            earlier = {
              wallet: sendWallet,
              tx: previousSent.tx,
              commitment: previousSent.commitment,
              savedNonce: previousSent.nonce,
              sentAt: previousSent.sentAt ?? previousSent.updatedAt,
            };
          } else if (recoveryDetails) earlier = recoveryDetails;
          if (earlier) {
            const current = await recoverTx(earlier);
            if (current.state === "read_failed") throw recoveryStop("read_failed");
            if (current.state === "settling") throw recoveryStop("settling", earlier.tx);
            const approvedNow = recovery ? recovery.approved : approvedRecovery;
            if (approvedNow && !recoveryApprovalCovers(approvedNow, current)) {
              throw recoveryStop(current.state === "confirmed" ? "confirmed" : "changed", earlier.tx);
            }
            if (!approvedNow && current.state !== "confirmed") {
              // A previous transaction appeared or was not approved under its current state.
              throw recoveryStop("changed", earlier.tx);
            }
          }
          if (!state.wallet || state.wallet.addressHex !== signingWallet.addressHex) {
            throw Object.assign(new Error("The wallet changed before sending. Nothing was sent."), { sendState: "not_sent" });
          }
          // No nonce is passed: the client reads a fresh nonce inside this lock
          // before signing and submitting.
          const result = await client.submitZeroAmountAnchor({
            wallet: signingWallet,
            commitmentHex: submitted.receipt.commitmentHex,
            beforeSubmit: (info) => {
              sendLease.beforeSubmit(info);
              // Check storage again just before sending, after any wait for the wallet lock.
              const savedMarker = ownMarker();
              if (!savedMarker || !updateAnchorMarker(savedMarker, {
                wallet: signingWallet.addressHex,
                nonce: info.nonce,
                sentAt: Date.now(),
              })) throw saveFailedBeforeSend();
              if (recovery) {
                recovery.restore = replaceAbandonedAnchor(recovery, info.tx, submitted.receipt.commitmentHex, markerAttempt);
              }
            },
          });
          sendLease.sent(result.tx);
          sendLease = null;
          acceptedTx = result.tx;
          return result;
        });
      } catch (err) {
        const lease = sendLease;
        sendLease = null;
        if (lease) await lease.failed(err);
        if (recovery?.restore && err?.sendState === "not_sent") {
          recovery.restore();
          recovery.restore = null;
        }
        if (isNonceRejection(err)) {
          const earlier = Boolean(lease?.previous);
          const text = messageFor(earlier ? "NONCE_REJECTED_REPEAT" : "NONCE_REJECTED");
          err.friendly = text;
          err.nonceRejectedText = text;
        }
        if (err?.sendState === "not_sent") {
          const markerNow = ownMarker();
          if (markerNow && !markerNow.tx) {
            if (lease.previous?.tx) updateAnchorMarker(markerNow, { tx: lease.previous.tx });
            else clearAnchorMarker(markerNow);
          }
        } else if (err?.tx) {
          const markerNow = ownMarker();
          if (markerNow && !markerNow.tx) updateAnchorMarker(markerNow, { tx: err.tx });
        }
        throw err;
      }
    }
    if (!recoveredAnchorTx) {
      const marker = ownMarker();
      if (marker && !marker.tx) updateAnchorMarker(marker, { tx: receipt.tx });
      if (previousUnrewarded) {
        // The user agreed to anchor again, and the new transaction was sent.
        clearUnconfirmedAnchor(unconfirmedKey, previousUnrewarded);
        try {
          const currentReservation = activeReservation && loadReservationRecord(activeReservation.body);
          if (
            currentReservation &&
            String(currentReservation.previousUnrewardedTx || "").toLowerCase().replace(/^0x/, "") ===
              String(previousUnrewarded).toLowerCase().replace(/^0x/, "")
          ) {
            updateReservationRecord(activeReservation.body, { previousUnrewardedTx: null });
          }
        } catch {
          // The new transaction is recorded on the reservation below.
        }
      }
      noteActiveReservationAnchor(receipt.tx, commitmentHex);
      if (state.rewardsEnabled && (savedWithoutReward || activeReservation?.refusedByHold)) {
        rememberUnrewardedStamp(els.botId.value, originalFingerprint, receipt.tx);
      }
    }
    else if (activeReservation?.anchorCommitment) commitmentHex = activeReservation.anchorCommitment;

    if (
      state.rewardsEnabled &&
      rewards.hasSession() &&
      state.rewardsAction?.actionId &&
      !savedWithoutReward
    ) {
      try {
        const reported = await rewards.reportSubmission(state.rewardsAction.actionId, receipt.tx);
        rememberRewardsAction({ ...state.rewardsAction, ...reported });
        renderRewardsAction(state.rewardsAction);
        settleActiveReservation();
        try {
          await refreshRewardsBuilder();
        } catch (err) {
          if (els.rewardsState && state.rewardsAction) {
            els.rewardsState.textContent += " " + messageFor("RECORDED_STATUS_NOT_LOADED", AGENT_BV_NOUNS, { detail: rewardErrorDetail(err) });
          }
        }
        startRewardsRecheckIfNeeded(state.rewardsAction);
        if (els.rewardsEvidence && state.rewardsAction.agentTask) {
          els.rewardsEvidence.hidden = false;
        }
      } catch (err) {
        if (isSubmissionExpired(err)) {
          const anchoredForThisReservation =
            Boolean(recoveredAnchorTx) || activeReservation?.reusedReservation !== true;
          const rewardedAnchor =
            anchoredForThisReservation &&
            Boolean(state.rewardsAction?.commitment) &&
            String(state.rewardsAction.commitment).toLowerCase().replace(/^0x/, "") === commitmentHex;
          const checked = await checkExpiredReplay(state.rewardsAction?.actionId);
          if (checked.kind === "recorded") {
            rememberRewardsAction({ ...state.rewardsAction, ...checked.action });
            renderRewardsAction(state.rewardsAction);
            settleActiveReservation();
          } else {
            settleActiveReservation();
            if (els.rewardsState) {
              els.rewardsState.textContent = checked.action
                ? messageFor(rewardedAnchor ? "REWARD_LOST_EXPIRED" : "RESERVATION_EXPIRED_NOT_ANCHORED")
                : messageFor("STATE_UNCONFIRMED");
            }
          }
        } else if (els.rewardsState) {
          if (isRewardsSessionExpired(err) && err?.status !== 410) {
            // Keep the saved retry so signing in and anchoring again checks the same transaction.
            endRewardsSession();
            els.rewardsState.textContent = messageFor("REPORT_UNCONFIRMED_SESSION_EXPIRED");
          } else if (activeReservation?.savedWithoutReward) {
            els.rewardsState.textContent = messageFor("SAVED_WITHOUT_REWARD_NEW");
          } else {
            els.rewardsState.textContent = !reservationFailureIsDefinite(err) || Number(err.status) === 404
              ? messageFor("REPORT_UNCONFIRMED")
              : messageFor("SUBMISSION_NOT_RECORDED", AGENT_BV_NOUNS, { detail: rewardErrorDetail(err) });
            if (refusalAttempt && els.rewardsState.textContent === messageFor("REPORT_UNCONFIRMED")) {
              refusalAttempt.anchoredMessage = true;
            }
          }
        }
      }
    } else if (savedWithoutReward && els.rewardsState) {
      els.rewardsState.textContent = messageFor("SAVED_WITHOUT_REWARD_NEW");
    }

    els.anchorProgress.textContent = "Waiting for the transaction to land in a block...";
    if (
      refusalAttempt?.anchoredMessage && els.rewardsState &&
      [messageFor("STATE_UNCONFIRMED_ANCHORED"), messageFor("STATE_UNCONFIRMED_PENDING")].includes(els.rewardsState.textContent)
    ) {
      if (recoveredAnchorTx) {
        const chainState = await earlierAnchorChainState(sendWallet, els.botId.value, originalFingerprint, receipt.tx, commitmentHex);
        showUnconfirmedRewardChainState(chainState === "unknown" ? "pending" : chainState);
      } else {
        showUnconfirmedRewardChainState("pending");
      }
    }
    const included = await client.waitForInclusion(receipt.tx, {
      timeoutMs: 60000,
      intervalMs: 1500,
    });
    const tx = included.transaction;
    const finality = included.finality;
    landedTx = receipt.tx;
    anchorGuard.settle(sendWallet, sendStamp, receipt.tx);
    els.receiptEmpty.hidden = true;
    els.receipt.hidden = false;
    els.receiptTx.textContent = receipt.tx;
    els.receiptHeight.textContent = String(tx.blockHeight ?? tx.height ?? "");
    els.receiptConfirmations.textContent = String(finality.confirmations ?? tx.confirmations ?? "");
    setFinalityDisplay(finality.label || tx.finality || tx.label || "");
    // Each history entry keeps the stamp its own transaction anchored. A recovered
    // transaction keeps the entry saved when it was anchored.
    const existingEntry = recoveredAnchorTx ? historyEntryForTx(receipt.tx) : null;
    if (existingEntry?.preimage) {
      lookupStamp = existingEntry.preimage;
      if (existingEntry.commitment) commitmentHex = existingEntry.commitment;
    } else if (recoveredAnchorTx && activeReservation?.anchorCommitment) {
      const anchoredCommitment = activeReservation.anchorCommitment;
      if (anchoredCommitment === built.commitmentHex) lookupStamp = built.stamp;
      commitmentHex = anchoredCommitment;
    }
    els.receiptCommitment.textContent = tx.commitment || commitmentHex;
    const storedLink = erc8004LinkFromStamp(lookupStamp);
    els.receiptErc8004.textContent = formatErc8004Link(storedLink);
    els.receiptLink.href = receiptUrl(receipt.tx);
    state.lastReceipt = { tx: receipt.tx, commitment: commitmentHex, erc8004: storedLink };
    if (!existingEntry) {
      try {
      saveHistory({
        tx: receipt.tx,
        botId: els.botId.value,
        fingerprint: originalFingerprint,
        commitment: commitmentHex,
        preimage: lookupPreimageFromStamp(lookupStamp, originalFingerprint, storedLink),
      });
      } catch {
        markAnchorUnsaved(receipt.tx, els.botId.value, originalFingerprint);
        setError(messageFor("STORAGE_FULL", AGENT_BV_NOUNS, { tx: receipt.tx }));
      }
    }
    {
      const marker = anchorMarkerEntries().find((entry) =>
        entry && entry.tx === receipt.tx && (
          (!recoveredAnchorTx && entry.attempt === markerAttempt) ||
          (recoveredAnchorTx && matchesMarkerStamp(entry, markerBotId, originalFingerprint))
        ));
      if (marker && historyEntryForTx(receipt.tx)) clearAnchorMarker(marker);
    }
    showUnconfirmedRewardChainState("included");
    if (previousUnrewarded && recoveredAnchorTx === previousUnrewarded) {
      const earlierText = messageFor("ALREADY_ANCHORED_NOT_REPEATED", AGENT_BV_NOUNS, { tx: previousUnrewarded });
      if (els.rewardsState) {
        els.rewardsState.textContent = (earlierText + " " + els.rewardsState.textContent).trim();
      }
    }
    if (pendingLostEarlier.length && els.rewardsState) {
      els.rewardsState.textContent += " " + messageFor("EARLIER_LOST_PREFIX") + pendingLostEarlier.join(", ") + ".";
      pendingLostEarlier = [];
    }
    state.anchored = true;
    setNextStep();
    setStatus(receipt.recoveredAfterDrop
      ? receipt.dropMessage
      : "Stamp anchored. Next: review the receipt, then look the stamp up.");
    els.anchorProgress.textContent = "Anchor included.";
    refreshReceipt(receipt.tx);
  } catch (err) {
    if (landedTx) {
      setError("");
      setStatus("Stamp anchored as transaction " + landedTx + ". The page couldn't update every detail. Look the transaction up to see it.");
      els.anchorProgress.textContent = "Anchor included.";
      return;
    }
    if (acceptedTx) {
      setError("");
      setStatus("Transaction " + acceptedTx + " was sent. We couldn't confirm yet whether it landed in a block. Look it up before anchoring this stamp again.");
      els.anchorProgress.textContent = "Waiting for the transaction to land in a block...";
      return;
    }
    if (err?.recoveryStop) {
      removeShownAnchorQuestion();
      anchorDidNotFinish = true;
      if (err.recoveryState === "settling") {
        setError("");
        failStatus(err.recoveryText);
        els.anchorProgress.textContent = "Anchor not repeated.";
        return;
      }
      setError(err.recoveryText);
      failStatus(err.recoveryText);
      els.anchorProgress.textContent = err.recoveryText;
      if (state.rewardsEnabled && els.rewardsState) els.rewardsState.textContent = err.recoveryText;
      return;
    }
    if (err?.storageFailure && err?.sendState === "not_sent") {
      const text = messageFor("SAVE_FAILED_BEFORE_SEND");
      setError(text);
      failStatus(text);
      anchorDidNotFinish = true;
      els.anchorProgress.textContent = text;
      if (state.rewardsEnabled && els.rewardsState) els.rewardsState.textContent = text;
      return;
    }
    setError(friendlyError(err));
    if (err?.nonceRejectedText) {
      failStatus(err.nonceRejectedText);
      anchorDidNotFinish = true;
      els.anchorProgress.textContent = err.nonceRejectedText;
      if (state.rewardsEnabled && els.rewardsState) els.rewardsState.textContent = err.nonceRejectedText;
      return;
    }
    if (err?.stopAnchor) {
      failStatus(err.rateLimitMessage || messageFor("NOT_ANCHORED_UNCONFIRMED"));
      anchorDidNotFinish = true;
      els.anchorProgress.textContent = "Anchor did not finish.";
      return;
    }
    failStatus("Anchor did not finish. Fix the error and retry.");
    anchorDidNotFinish = true;
    els.anchorProgress.textContent = "Anchor did not finish.";
  } finally {
    if (sendLease) {
      await sendLease.failed(Object.assign(new Error("Not sent."), { sendState: "not_sent" }));
      sendLease = null;
    }
    state.busy = false;
    pinnedSigningWallet = null;
    pinnedSigningAddress = "";
    updateWalletControls();
  }
}

function preimageFromLookup(input = null) {
  const jsonText = input ? input.jsonText : els.lookupJson.value.trim();
  if (jsonText) {
    try {
      return JSON.parse(jsonText);
    } catch {
      throw Object.assign(new Error("Stamp preimage is not valid JSON."), {
        friendly: "Stamp preimage is not valid JSON.",
      });
    }
  }
  const botId = input ? input.botId : els.lookupBot.value.trim();
  const fingerprint = input ? input.fingerprint : els.lookupFingerprint.value.trim();
  if (botId && fingerprint) {
    const history = loadHistory().find(
      (item) => item.botId === botId && item.fingerprint === fingerprint.replace(/^0x/, "").toLowerCase(),
    );
    if (history) return normalizeHistoryPreimage(history.preimage);
    throw new Error("No session stamp matches that Bot ID and fingerprint. Paste the stamp preimage JSON.");
  }
  throw new Error("Paste a stamp preimage JSON, or enter a Bot ID and fingerprint from this session.");
}

async function onLinkWallet() {
  if (!rewards.hasSession() || !state.rewardsWallet) {
    setError("Sign in to rewards with the persistent payout wallet first.");
    return;
  }
  if (!state.wallet) {
    setError("Create or unlock a wallet to link.");
    return;
  }
  setError("");
  try {
    const challenge = await rewards.createChallenge(
      { purpose: "link_wallet", publicKey: state.wallet.publicKeyHex },
      { auth: true },
    );
    const payoutProof = signRewardsChallenge(state.rewardsWallet, challenge.message, "link_wallet");
    const walletProof = signRewardsChallenge(state.wallet, challenge.message, "link_wallet");
    const proofs =
      payoutProof.publicKey === walletProof.publicKey ? [payoutProof] : [payoutProof, walletProof];
    const linked = await rewards.completeChallenge(
      challenge.challengeId,
      { proofs },
      { auth: true },
    );
    await refreshRewardsBuilder();
    setStatus(`Wallet linked. Linked wallet count: ${linked.linkedWalletCount ?? "updated"}.`);
  } catch (err) {
    setError(friendlyError(err));
  }
}

async function onRegisterAgent() {
  if (!rewards.hasSession() || !state.rewardsWallet) {
    setError("Sign in to rewards with the persistent payout wallet first.");
    return;
  }
  setError("");
  try {
    if (state.agentWallet) wipeWallet(state.agentWallet);
    state.agentWallet = createThrowawayWallet();
    const challenge = await rewards.createChallenge(
      { purpose: "register_agent", publicKey: state.agentWallet.publicKeyHex },
      { auth: true },
    );
    const payoutProof = signRewardsChallenge(state.rewardsWallet, challenge.message, "register_agent");
    const agentProof = signRewardsChallenge(state.agentWallet, challenge.message, "register_agent");
    const registered = await rewards.completeChallenge(
      challenge.challengeId,
      { proofs: [payoutProof, agentProof] },
      { auth: true },
    );
    state.agentId = registered.agentId;
    if (els.rewardsAgent) {
      els.rewardsAgent.textContent = `Agent registered: ${registered.agentId}.`;
    }
    await refreshRewardsBuilder();
    setStatus("Agent registered. Rewarded anchors can include this agent.");
  } catch (err) {
    setError(friendlyError(err));
  }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? "")));
  return bytesToHex(new Uint8Array(digest));
}

async function onSubmitEvidence() {
  if (!state.rewardsAction?.actionId || !state.rewardsAction?.tx) {
    setError("Submit the rewarded transaction before sending evidence.");
    return;
  }
  setError("");
  try {
    const body = {};
    if (state.agentWallet && state.rewardsAction.agentTask) {
      let toolActionsHash = String(els.rewardsToolHash?.value || "")
        .trim()
        .toLowerCase()
        .replace(/^0x/, "");
      if (!/^[0-9a-f]{64}$/.test(toolActionsHash)) {
        toolActionsHash = await sha256Hex(els.rewardsChangeSummary?.value || "agent-bv-tool-actions");
      }
      const payload = {
        domain: "thyreos/rewards/agent-evidence/v1",
        chainId: PINNED_CHAIN_ID,
        app: "agent-bv",
        builderId: state.rewardsAction.builderId || "",
        actionId: state.rewardsAction.actionId,
        taskId: state.rewardsAction.agentTask.taskId,
        nonce: state.rewardsAction.agentTask.nonce,
        tx: state.rewardsAction.tx,
        toolActionsHash,
      };
      if (!payload.builderId) {
        const builder = await rewards.getBuilder();
        payload.builderId = builder.builderId;
      }
      body.agentEvidence = {
        taskId: payload.taskId,
        nonce: payload.nonce,
        tx: payload.tx,
        toolActionsHash,
        proof: signAgentEvidence(state.agentWallet, payload),
      };
    }
    const artifactHash = String(els.rewardsArtifactHash?.value || "")
      .trim()
      .toLowerCase()
      .replace(/^0x/, "");
    const demoUrl = String(els.rewardsDemoUrl?.value || "").trim();
    const changeSummary = String(els.rewardsChangeSummary?.value || "").trim();
    if (artifactHash || demoUrl || changeSummary) {
      body.milestoneEvidence = {
        artifactHash,
        demoUrl,
        changeSummary,
        attestationId: null,
      };
    }
    const updated = await rewards.submitEvidence(state.rewardsAction.actionId, body);
    rememberRewardsAction({ ...state.rewardsAction, ...updated });
    renderRewardsAction(state.rewardsAction);
    await refreshRewardsBuilder();
    startRewardsRecheckIfNeeded(state.rewardsAction);
    setStatus("Evidence submitted. Reward states were updated.");
  } catch (err) {
    setError(friendlyError(err));
  }
}

// Each lookup gets a sequence number. Only the latest lookup may show a result,
// an error, or a status. Starting a lookup, or changing any lookup field, clears
// the old result and makes every lookup still in flight stale.
let lookupSequence = 0;

function invalidateLookup() {
  lookupSequence += 1;
  clearLookupUi();
}



function lookupUsesStoredHistory(txHash, preimage) {
  const entry = historyEntryForTx(txHash);
  if (!entry) return false;
  try {
    return JSON.stringify(preimage) === JSON.stringify(entry.preimage) || JSON.stringify(preimage) === JSON.stringify(normalizeHistoryPreimage(entry.preimage));
  } catch {
    return false;
  }
}

function repairHistoryEntryIfChainConfirms(txHash, tx, preimage) {
  const entry = historyEntryForTx(txHash);
  if (!entry) return "";
  try {
    if (JSON.stringify(preimage) !== JSON.stringify(normalizeHistoryPreimage(entry.preimage)) && JSON.stringify(preimage) !== JSON.stringify(entry.preimage)) return "";
  } catch {
    return "";
  }
  const source = entry.preimage && typeof entry.preimage === "object" ? entry.preimage : preimage;
  let rebuilt;
  try {
    rebuilt = buildAgentBvStamp({
      botId: entry.botId || source?.botId,
      fingerprint: entry.fingerprint || source?.fingerprint,
      sourceChainId: source?.sourceChainId,
      attestorHex: hexFromBytesOrHex(source?.attestorHex, 32) || hexFromBytesOrHex(source?.attestor, 32) || undefined,
      issuedAt: source?.issuedAt,
      expiresAt: source?.expiresAt,
      sequence: source?.sequence,
      allowlistEpoch: source?.allowlistEpoch,
      denied: source?.denied,
      erc8004: source?.erc8004 || null,
    });
  } catch {
    return "";
  }
  if (!rebuilt?.stamp) return "";
  const candidate = lookupPreimageFromStamp(rebuilt.stamp, entry.fingerprint, erc8004LinkFromStamp(rebuilt.stamp));
  const checked = verifyStampLookup({ requestedHash: txHash, tx, preimage: candidate });
  if (!checked.match) return "";
  try {
    const history = loadHistoryRaw();
    const next = history.map((item) => String(item?.tx || "").toLowerCase().replace(/^0x/, "") === txHash ? { ...item, preimage: candidate } : item);
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
  } catch {
    // Showing the confirmed match does not depend on rewriting history.
  }
  return "Verified match: the recomputed Agent BV commitment equals the on-chain 32-byte value.";
}

async function onLookup() {
  lookupSequence += 1;
  const sequence = lookupSequence;
  const isLatest = () => sequence === lookupSequence;
  setError("");
  clearLookupUi();
  try {
    // Read every form value before the request starts, so a later edit cannot
    // mix one lookup's transaction with another lookup's stamp.
    const txHash = els.lookupTx.value.trim().toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]{64}$/.test(txHash)) {
      throw new Error("Enter a 64-character transaction hash.");
    }
    const lookupInput = {
      jsonText: els.lookupJson.value.trim(),
      botId: els.lookupBot.value.trim(),
      fingerprint: els.lookupFingerprint.value.trim(),
    };
    const tx = await client.getTransaction(txHash);
    if (!isLatest()) return;
    const preimage = recoverLegacyHistoryPreimage(preimageFromLookup(lookupInput), txHash, tx);
    const verified = verifyStampLookup({ requestedHash: txHash, tx, preimage });
    if (!isLatest()) return;
    els.lookupResult.hidden = false;
    if (verified.match) {
      els.lookupResult.className = "lookup-result ok";
      const linkText = formatErc8004Link(
        verified.stamp.erc8004
          ? {
              agentId: verified.stamp.erc8004.agentId,
              registry: bytesToHex(verified.stamp.erc8004.registry),
            }
          : null,
      );
      els.lookupResult.textContent =
        `Verified match: the recomputed Agent BV commitment equals the on-chain 32-byte value. ERC-8004 link: ${linkText}.`;
      state.lookedUp = true;
      setNextStep();
      setStatus("Lookup finished. The stamp matches the on-chain zero-amount anchor.");
    } else {
      const repaired = repairHistoryEntryIfChainConfirms(txHash, tx, preimage);
      if (repaired) {
        els.lookupResult.className = "lookup-result ok";
        els.lookupResult.textContent = repaired;
        state.lookedUp = true;
        setNextStep();
        setStatus("Lookup finished. The stamp matches the on-chain zero-amount anchor.");
      } else if (lookupUsesStoredHistory(txHash, preimage)) {
        els.lookupResult.className = "lookup-result bad";
        els.lookupResult.textContent = "This saved history entry couldn't be checked.";
        failStatus("Lookup did not finish. Fix the error and retry.");
      } else {
        els.lookupResult.className = "lookup-result bad";
        els.lookupResult.textContent = verified.error;
        failStatus("Lookup did not finish. Fix the error and retry.");
      }
    }
  } catch (err) {
    if (!isLatest()) return;
    els.lookupResult.hidden = false;
    els.lookupResult.className = "lookup-result bad";
    els.lookupResult.textContent = friendlyError(err);
    failStatus("Lookup did not finish. Fix the error and retry.");
  }
}

els.createWallet.addEventListener("click", onCreateWallet);
els.faucet.addEventListener("click", onFaucet);
els.fillSample.addEventListener("click", () => {
  els.fingerprint.value = SAMPLE_FINGERPRINT;
  if (!els.botId.value) els.botId.value = "example-bot";
});
els.sourceChain.addEventListener("change", updateAnchorEnabled);
els.anchor.addEventListener("click", onAnchor);
els.lookup.addEventListener("click", onLookup);
for (const field of [els.lookupTx, els.lookupJson, els.lookupBot, els.lookupFingerprint]) {
  field?.addEventListener("input", invalidateLookup);
}
for (const field of [els.erc8004AgentId, els.erc8004Registry]) {
  field?.addEventListener("input", updateErc8004RewardsNote);
}
updateErc8004RewardsNote();
if (els.rewardsSignIn) els.rewardsSignIn.addEventListener("click", onRewardsSignIn);
if (els.saveWallet) els.saveWallet.addEventListener("click", onSaveWallet);
if (els.unlockWallet) els.unlockWallet.addEventListener("click", onUnlockWallet);
if (els.exportWallet) els.exportWallet.addEventListener("click", onExportWallet);
if (els.importWallet) els.importWallet.addEventListener("click", onImportWallet);
if (typeof globalThis.addEventListener === "function") {
  globalThis.addEventListener("beforeunload", onBeforeUnload);
}
if (els.rewardsLinkWallet) els.rewardsLinkWallet.addEventListener("click", onLinkWallet);
if (els.rewardsRegisterAgent) els.rewardsRegisterAgent.addEventListener("click", onRegisterAgent);
if (els.rewardsSubmitEvidence) els.rewardsSubmitEvidence.addEventListener("click", onSubmitEvidence);
if (els.rewardsAcceptPartial) {
  els.rewardsAcceptPartial.addEventListener("click", () => {
    state.partialChoice?.resolve?.("accept");
  });
}
if (els.rewardsSkipPartial) {
  els.rewardsSkipPartial.addEventListener("click", () => {
    state.partialChoice?.resolve?.("skip");
  });
}
for (const button of document.querySelectorAll("button.copy")) {
  button.addEventListener("click", () => copyFrom(button.dataset.copy));
}

function pendingAnchorText(entry) {
  const name = entry.label || "saved stamp";
  const hash = entry.tx ? " Transaction " + entry.tx + "." : "";
  const sender = " Sender " + entry.wallet + ".";
  if (entry.check === "confirmed") return "Saved stamp " + name + ": confirmed on the " + THYREOS_NETWORK.name + "." + hash + sender;
  if (entry.check === "waiting") return "Saved stamp " + name + ": still waiting to be included on the " + THYREOS_NETWORK.name + "." + hash + sender;
  if (entry.check === "checking") return "Saved stamp " + name + ": checking the " + THYREOS_NETWORK.name + "." + hash + sender;
  return "Saved stamp " + name + ": we can't tell whether it was anchored." + hash + sender;
}

async function restorePendingAnchors() {
  const box = document.getElementById("pending-anchors");
  if (!box) return;
  const show = (entries) => {
    box.textContent = entries.map(pendingAnchorText).join("\n");
    box.hidden = entries.length === 0;
  };
  try {
    const results = await anchorGuard.restorePending(show);
    show(results);
    if (results.length === 1 && results[0].check === "confirmed" && !state.busy) {
      const entry = results[0];
      els.receiptEmpty.hidden = true;
      els.receipt.hidden = false;
      els.receiptTx.textContent = entry.tx;
      els.receiptHeight.textContent = String(entry.transaction?.blockHeight ?? entry.transaction?.height ?? "");
      els.receiptCommitment.textContent = entry.commitment;
      els.lookupTx.value = entry.tx;
    }
  } catch {
    box.hidden = false;
    box.textContent = "Saved anchors couldn't be checked. Look up your earlier transactions before anchoring again.";
  }
}

const sourceOption = document.getElementById("source-chain-testnet");
if (sourceOption) {
  sourceOption.value = String(THYREOS_NETWORK.sourceChainId);
  els.sourceChain.value = sourceOption.value;
  sourceOption.textContent = THYREOS_NETWORK.sourceChainName + " (" + THYREOS_NETWORK.sourceChainId + ")";
}
for (const node of document.querySelectorAll("[data-network-name]")) {
  node.textContent = THYREOS_NETWORK.name;
}
if (!els.receiptTx.textContent) els.receiptLink.href = receiptUrl();

renderHistory();
if (loadHistory().length > 0) {
  state.anchored = true;
}
updateAnchorEnabled();
setNextStep();
initRewards();
restorePendingAnchors();
