/**
 * Reward status refresh and bounded re-check for Agent BV.
 * The browser app uses this module so a pending reward can become paid
 * in the same tab, including after signing in again.
 */

export const REWARD_WATCH_STATUSES = Object.freeze([
  "reserved",
  "pending",
  "approved",
  "paying",
  "review",
  "held",
]);

export const REWARD_TERMINAL_STATUSES = Object.freeze(["paid", "rejected", "expired"]);

export const REWARD_RECHECK_DELAYS_MS = Object.freeze([15000, 30000, 60000, 120000, 180000]);

export const REWARD_RECHECK_MAX_ATTEMPTS = 20;

export function normalizeRewardStatus(status) {
  return String(status || "")
    .trim()
    .toLowerCase();
}

export function isTerminalRewardStatus(status) {
  return REWARD_TERMINAL_STATUSES.includes(normalizeRewardStatus(status));
}

export function isWatchRewardStatus(status) {
  const value = normalizeRewardStatus(status);
  if (!value || isTerminalRewardStatus(value)) return false;
  return REWARD_WATCH_STATUSES.includes(value);
}

export function rewardStatusesFromAction(action) {
  const rewards = Array.isArray(action?.rewards) ? action.rewards : [];
  if (rewards.length > 0) {
    return rewards.map((item) => normalizeRewardStatus(item?.status));
  }
  const top = normalizeRewardStatus(action?.status);
  return top ? [top] : [];
}

export function actionNeedsRecheck(action) {
  if (!action) return false;
  const statuses = rewardStatusesFromAction(action);
  if (statuses.length === 0) return isWatchRewardStatus(action?.status);
  return statuses.some((status) => !isTerminalRewardStatus(status));
}

export function actionHasPaidReward(action) {
  if (normalizeRewardStatus(action?.status) === "paid") return true;
  return rewardStatusesFromAction(action).includes("paid");
}

export function shouldRefreshBalanceForReward(previous, next) {
  return !actionHasPaidReward(previous) && actionHasPaidReward(next);
}

export function rewardRecheckDelayMs(attemptIndex, delays = REWARD_RECHECK_DELAYS_MS) {
  const list = Array.isArray(delays) && delays.length > 0 ? delays : REWARD_RECHECK_DELAYS_MS;
  const index = Math.max(0, Number(attemptIndex) || 0);
  if (index < list.length) return list[index];
  return list[list.length - 1];
}

export function walletKeyOf(wallet) {
  return String(wallet?.addressHex || wallet?.publicKeyHex || wallet || "")
    .trim()
    .toLowerCase();
}

export function actionWalletKey(action) {
  return String(
    action?.ownerWalletKey ||
      action?.sender ||
      action?.wallet ||
      action?.payoutWallet ||
      action?.bindingRecord?.wallet ||
      "",
  )
    .trim()
    .toLowerCase();
}

export function actionBuilderId(action) {
  return String(action?.builderId || action?.bindingRecord?.builderId || "").trim();
}

export function stampActionOwner(action, { walletKey = "", builderId = "" } = {}) {
  if (!action || typeof action !== "object") return null;
  return {
    ...action,
    ownerWalletKey: walletKeyOf(walletKey) || actionWalletKey(action),
    builderId: actionBuilderId(action) || String(builderId || "").trim(),
  };
}

export function actionMatchesContext(action, { walletKey = "", builderId = "" } = {}) {
  if (!action) return false;
  const expectedWallet = walletKeyOf(walletKey);
  const actualWallet = actionWalletKey(action);
  if (expectedWallet && actualWallet && actualWallet !== expectedWallet) return false;
  const expectedBuilder = String(builderId || "").trim();
  const actualBuilder = actionBuilderId(action);
  if (expectedBuilder && actualBuilder && actualBuilder !== expectedBuilder) return false;
  return true;
}

export function resolveRewardActionId({
  currentAction = null,
  recentActions = [],
  walletKey = "",
  builderId = "",
} = {}) {
  if (
    currentAction?.actionId &&
    actionMatchesContext(currentAction, { walletKey, builderId })
  ) {
    return String(currentAction.actionId);
  }
  const recent = Array.isArray(recentActions) ? recentActions[0] : null;
  if (recent?.actionId) return String(recent.actionId);
  return "";
}

export function isRewardsSessionExpired(err) {
  const status = Number(err?.status);
  const code = String(err?.code || "").toLowerCase();
  return (
    status === 401 ||
    status === 403 ||
    status === 410 ||
    code === "unauthorized" ||
    code === "expired" ||
    code === "forbidden"
  );
}

export async function fetchCurrentRewardAction({
  getBuilder,
  getAction,
  currentAction = null,
  walletKey = "",
} = {}) {
  const builder = await getBuilder();
  const builderId = String(builder?.builderId || "").trim();
  const actionId = resolveRewardActionId({
    currentAction,
    recentActions: builder?.recentActions,
    walletKey,
    builderId,
  });
  if (!actionId) {
    return { builder, action: null };
  }
  const fetched = await getAction(actionId);
  if (!fetched || !actionMatchesContext(fetched, { walletKey, builderId })) {
    return { builder, action: null };
  }
  if (fetched.actionId && String(fetched.actionId) !== actionId) {
    return { builder, action: null };
  }
  return {
    builder,
    action: stampActionOwner(fetched, { walletKey, builderId }),
  };
}

export function createRewardStatusWatcher({
  isEnabled = () => true,
  hasSession = () => true,
  getWalletKey = () => "",
  getActionId = () => "",
  fetchAction,
  applyAction,
  refreshBalance,
  onSessionExpired,
  isHidden = () => false,
  subscribeVisibility,
  setTimeoutFn = globalThis.setTimeout.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout.bind(globalThis),
  delays = REWARD_RECHECK_DELAYS_MS,
  maxAttempts = REWARD_RECHECK_MAX_ATTEMPTS,
} = {}) {
  let timerId = null;
  let generation = 0;
  let attempts = 0;
  let running = false;
  let paused = false;
  let inFlight = false;
  let watchedActionId = "";
  let watchedWalletKey = "";
  let visibilityBound = false;

  function clearTimer() {
    if (timerId != null) {
      clearTimeoutFn(timerId);
      timerId = null;
    }
  }

  function currentContextMatches() {
    return (
      walletKeyOf(getWalletKey()) === watchedWalletKey &&
      String(getActionId() || "") === watchedActionId
    );
  }

  function stop() {
    generation += 1;
    running = false;
    paused = false;
    inFlight = false;
    watchedActionId = "";
    watchedWalletKey = "";
    clearTimer();
  }

  function schedule(delayMs) {
    if (!running || timerId != null) return;
    if (isHidden()) {
      paused = true;
      return;
    }
    paused = false;
    const gen = generation;
    timerId = setTimeoutFn(() => {
      timerId = null;
      if (gen !== generation) return;
      void tick(gen);
    }, delayMs);
  }

  async function maybeRefreshBalance(previous, next) {
    if (!shouldRefreshBalanceForReward(previous, next) || typeof refreshBalance !== "function") {
      return;
    }
    try {
      await refreshBalance();
    } catch {
      // A balance error must not undo the reward display.
    }
  }

  async function tick(gen) {
    if (gen !== generation || !running) return;
    if (!isEnabled() || !hasSession()) {
      stop();
      return;
    }
    if (!currentContextMatches()) {
      stop();
      return;
    }
    if (isHidden()) {
      paused = true;
      return;
    }
    if (attempts >= maxAttempts) {
      stop();
      return;
    }
    if (inFlight) return;
    inFlight = true;
    attempts += 1;
    try {
      const action = await fetchAction(watchedActionId);
      if (gen !== generation || !running) return;
      if (!currentContextMatches()) return;
      if (action?.actionId && String(action.actionId) !== watchedActionId) return;
      if (!actionMatchesContext(action, { walletKey: watchedWalletKey })) return;
      const previous = typeof applyAction === "function" ? await applyAction(action) : action;
      if (gen !== generation || !running) return;
      await maybeRefreshBalance(previous, action);
      if (gen !== generation || !running) return;
      if (!actionNeedsRecheck(action) || attempts >= maxAttempts) {
        stop();
        return;
      }
      if (isHidden()) {
        paused = true;
        return;
      }
      schedule(rewardRecheckDelayMs(attempts, delays));
    } catch (err) {
      if (gen !== generation || !running) return;
      if (isRewardsSessionExpired(err)) {
        try {
          onSessionExpired?.(err);
        } catch {
          // Session expiry stays quiet.
        }
        stop();
        return;
      }
      if (attempts >= maxAttempts) {
        stop();
        return;
      }
      if (isHidden()) {
        paused = true;
        return;
      }
      schedule(rewardRecheckDelayMs(attempts, delays));
    } finally {
      if (gen === generation) inFlight = false;
    }
  }

  function onVisibility() {
    if (!running) return;
    if (isHidden()) {
      paused = true;
      clearTimer();
      return;
    }
    if (paused && timerId == null && !inFlight) {
      paused = false;
      schedule(0);
    }
  }

  function ensureVisibility() {
    if (visibilityBound || typeof subscribeVisibility !== "function") return;
    visibilityBound = true;
    subscribeVisibility(onVisibility);
  }

  function start({ actionId, walletKey, action } = {}) {
    if (!isEnabled() || !hasSession()) return false;
    const nextActionId = String(actionId || action?.actionId || "");
    const nextWallet = walletKeyOf(walletKey || getWalletKey());
    if (!nextActionId) return false;
    if (action && !actionNeedsRecheck(action)) return false;

    if (running && watchedActionId === nextActionId && watchedWalletKey === nextWallet) {
      if (timerId == null && !inFlight && !isHidden()) {
        schedule(rewardRecheckDelayMs(attempts, delays));
      }
      return true;
    }

    stop();
    running = true;
    attempts = 0;
    watchedActionId = nextActionId;
    watchedWalletKey = nextWallet;
    ensureVisibility();
    schedule(rewardRecheckDelayMs(0, delays));
    return true;
  }

  return {
    start,
    stop,
    isRunning: () => running,
    isPaused: () => paused,
    pendingTimerCount: () => (timerId == null ? 0 : 1),
    attempts: () => attempts,
    watchedActionId: () => watchedActionId,
    watchedWalletKey: () => watchedWalletKey,
  };
}
