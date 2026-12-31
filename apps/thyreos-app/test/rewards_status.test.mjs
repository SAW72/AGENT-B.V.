import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  REWARD_RECHECK_DELAYS_MS,
  REWARD_RECHECK_MAX_ATTEMPTS,
  actionNeedsRecheck,
  createRewardStatusWatcher,
  fetchCurrentRewardAction,
  rewardRecheckDelayMs,
  shouldRefreshBalanceForReward,
} from "../src/rewardsStatus.mjs";

const APP_SOURCE = readFileSync(new URL("../src/browserApp.mjs", import.meta.url), "utf8");

function pendingAction(overrides = {}) {
  return {
    actionId: "act_000001",
    status: "pending",
    builderId: "bld_000001",
    ownerWalletKey: "wallet-a",
    rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "pending" }],
    ...overrides,
  };
}

function paidAction(overrides = {}) {
  return {
    actionId: "act_000001",
    status: "paid",
    builderId: "bld_000001",
    ownerWalletKey: "wallet-a",
    rewards: [{ rewardId: "rwd_000001", rule: "A1", amount: "2000", status: "paid" }],
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setImmediate(resolve));
}

function createFakeClock() {
  let now = 0;
  let seq = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = seq;
      seq += 1;
      timers.set(id, { fn, due: now + Number(ms || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pending() {
      return timers.size;
    },
    async advance(ms) {
      const target = now + Number(ms || 0);
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.due <= target && (next == null || timer.due < next.timer.due || (timer.due === next.timer.due && id < next.id))) {
            next = { id, timer };
          }
        }
        if (!next) break;
        now = next.timer.due;
        timers.delete(next.id);
        next.timer.fn();
        await flush();
      }
      now = target;
    },
  };
}

function createWatcherHarness({
  enabled = true,
  session = true,
  walletKey = "wallet-a",
  actionId = "act_000001",
  hidden = false,
  fetchAction,
  refreshBalance,
  delays = [15, 30, 60, 120, 180],
  maxAttempts = 20,
} = {}) {
  const clock = createFakeClock();
  const state = {
    enabled,
    session,
    walletKey,
    actionId,
    hidden,
    fetches: 0,
    applied: [],
    balances: 0,
    expired: 0,
    current: pendingAction({ actionId, ownerWalletKey: walletKey }),
  };
  let visibilityHandler = null;
  const watcher = createRewardStatusWatcher({
    isEnabled: () => state.enabled,
    hasSession: () => state.session,
    getWalletKey: () => state.walletKey,
    getActionId: () => state.actionId,
    fetchAction: async (id) => {
      state.fetches += 1;
      if (typeof fetchAction === "function") return fetchAction(id, state);
      return state.current;
    },
    applyAction: async (action) => {
      const previous = state.current;
      state.current = action;
      state.applied.push(action);
      return previous;
    },
    refreshBalance: async () => {
      state.balances += 1;
      if (typeof refreshBalance === "function") return refreshBalance();
    },
    onSessionExpired: () => {
      state.expired += 1;
      state.session = false;
    },
    isHidden: () => state.hidden,
    subscribeVisibility: (handler) => {
      visibilityHandler = handler;
      return () => {
        visibilityHandler = null;
      };
    },
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
    delays,
    maxAttempts,
  });
  return {
    clock,
    state,
    watcher,
    setHidden(value) {
      state.hidden = value;
      visibilityHandler?.();
    },
  };
}

describe("Agent BV reward status refresh", () => {
  it("wires the browser app to the shared status module", () => {
    assert.match(APP_SOURCE, /from "\.\/rewardsStatus\.mjs"/);
    assert.match(APP_SOURCE, /fetchCurrentRewardAction\(/);
    assert.match(APP_SOURCE, /rewards\.getAction\(actionId\)/);
    assert.match(APP_SOURCE, /createRewardStatusWatcher\(/);
    assert.match(APP_SOURCE, /startRewardsRecheckIfNeeded\(state\.rewardsAction\)/);
    assert.match(APP_SOURCE, /function replaceWallet\(nextWallet\) \{[\s\S]*endRewardsSession\(\);/);
    assert.match(APP_SOURCE, /if \(!state\.rewardsEnabled \|\| !rewards\.hasSession\(\)\) return;/);
    assert.equal(APP_SOURCE.includes("&& !state.rewardsAction) {\n    renderRewardsAction"), false);
    assert.match(APP_SOURCE, /document\.addEventListener\("visibilitychange"/);
  });

  it("keeps checking unfinished rewards and stops on paid or other terminal states", () => {
    assert.equal(actionNeedsRecheck(pendingAction()), true);
    assert.equal(actionNeedsRecheck(pendingAction({ status: "approved", rewards: [{ status: "approved" }] })), true);
    assert.equal(actionNeedsRecheck(pendingAction({ status: "paying", rewards: [{ status: "paying" }] })), true);
    assert.equal(actionNeedsRecheck(pendingAction({ status: "held", rewards: [{ status: "held" }] })), true);
    assert.equal(actionNeedsRecheck(pendingAction({ status: "review", rewards: [{ status: "review" }] })), true);
    assert.equal(actionNeedsRecheck(pendingAction({ status: "reserved", rewards: [{ status: "reserved" }] })), true);
    assert.equal(actionNeedsRecheck(paidAction()), false);
    assert.equal(actionNeedsRecheck(paidAction({ status: "rejected", rewards: [{ status: "rejected" }] })), false);
    assert.equal(actionNeedsRecheck(paidAction({ status: "expired", rewards: [{ status: "expired" }] })), false);
    assert.equal(
      actionNeedsRecheck({
        status: "pending",
        rewards: [
          { status: "paid" },
          { status: "pending" },
        ],
      }),
      true,
    );
    assert.deepEqual([...REWARD_RECHECK_DELAYS_MS], [15000, 30000, 60000, 120000, 180000]);
    assert.equal(REWARD_RECHECK_MAX_ATTEMPTS, 20);
    assert.equal(rewardRecheckDelayMs(0), 15000);
    assert.equal(rewardRecheckDelayMs(4), 180000);
    assert.equal(rewardRecheckDelayMs(12), 180000);
  });

  it("shows the current paid reward after signing in again, including rewards details", async () => {
    const fetched = [];
    const stale = pendingAction();
    const { builder, action } = await fetchCurrentRewardAction({
      getBuilder: async () => ({
        builderId: "bld_000001",
        recentActions: [{ actionId: "act_000001", status: "paid", createdAt: "2026-12-29T22:00:00.000Z" }],
      }),
      getAction: async (actionId) => {
        fetched.push(actionId);
        return paidAction();
      },
      currentAction: stale,
      walletKey: "wallet-a",
    });
    assert.equal(builder.builderId, "bld_000001");
    assert.deepEqual(fetched, ["act_000001"]);
    assert.equal(action.status, "paid");
    assert.equal(action.rewards[0].status, "paid");
    assert.equal(shouldRefreshBalanceForReward(stale, action), true);
  });

  it("loads recentActions through getAction when the page has no current action", async () => {
    const fetched = [];
    const { action } = await fetchCurrentRewardAction({
      getBuilder: async () => ({
        builderId: "bld_000001",
        recentActions: [
          { actionId: "act_000009", status: "pending", createdAt: "2026-12-29T22:10:00.000Z" },
          { actionId: "act_000001", status: "paid", createdAt: "2026-12-29T21:00:00.000Z" },
        ],
      }),
      getAction: async (actionId) => {
        fetched.push(actionId);
        return pendingAction({ actionId: "act_000009" });
      },
      currentAction: null,
      walletKey: "wallet-a",
    });
    assert.deepEqual(fetched, ["act_000009"]);
    assert.equal(action.actionId, "act_000009");
    assert.equal(action.rewards[0].status, "pending");
  });

  it("does not mix a previous wallet action into the current builder session", async () => {
    const fetched = [];
    const { action } = await fetchCurrentRewardAction({
      getBuilder: async () => ({
        builderId: "bld_000002",
        recentActions: [{ actionId: "act_000222", status: "pending", createdAt: "2026-12-29T22:10:00.000Z" }],
      }),
      getAction: async (actionId) => {
        fetched.push(actionId);
        return pendingAction({
          actionId: "act_000222",
          builderId: "bld_000002",
          ownerWalletKey: "wallet-b",
        });
      },
      currentAction: pendingAction({ ownerWalletKey: "wallet-a", builderId: "bld_000001" }),
      walletKey: "wallet-b",
    });
    assert.deepEqual(fetched, ["act_000222"]);
    assert.equal(action.actionId, "act_000222");
    assert.equal(action.ownerWalletKey, "wallet-b");
  });

  it("turns a pending reward into paid without a reload", async () => {
    let paid = false;
    const harness = createWatcherHarness({
      fetchAction: async () => (paid ? paidAction() : pendingAction()),
    });
    harness.watcher.start({
      actionId: "act_000001",
      walletKey: "wallet-a",
      action: pendingAction(),
    });
    assert.equal(harness.clock.pending(), 1);
    await harness.clock.advance(14);
    assert.equal(harness.state.fetches, 0);
    paid = true;
    await harness.clock.advance(1);
    assert.equal(harness.state.fetches, 1);
    assert.equal(harness.state.applied.at(-1).rewards[0].status, "paid");
    assert.equal(harness.state.balances, 1);
    assert.equal(harness.watcher.isRunning(), false);
    assert.equal(harness.clock.pending(), 0);
  });

  it("keeps the paid display when the balance refresh fails", async () => {
    const harness = createWatcherHarness({
      fetchAction: async () => paidAction(),
      refreshBalance: async () => {
        throw new Error("balance unavailable");
      },
    });
    harness.watcher.start({
      actionId: "act_000001",
      walletKey: "wallet-a",
      action: pendingAction(),
    });
    await harness.clock.advance(15);
    assert.equal(harness.state.applied.at(-1).status, "paid");
    assert.equal(harness.watcher.isRunning(), false);
  });

  it("stops re-checking on paid or terminal rewards and at the attempt cap", async () => {
    const paid = createWatcherHarness({
      fetchAction: async () => paidAction(),
    });
    paid.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    await paid.clock.advance(15);
    assert.equal(paid.state.fetches, 1);
    assert.equal(paid.watcher.isRunning(), false);

    const rejected = createWatcherHarness({
      fetchAction: async () => paidAction({ status: "rejected", rewards: [{ status: "rejected" }] }),
    });
    rejected.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    await rejected.clock.advance(15);
    assert.equal(rejected.watcher.isRunning(), false);

    const capped = createWatcherHarness({
      fetchAction: async () => pendingAction(),
      delays: [10, 20, 30],
      maxAttempts: 3,
    });
    capped.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    await capped.clock.advance(10);
    await capped.clock.advance(20);
    await capped.clock.advance(30);
    assert.equal(capped.state.fetches, 3);
    assert.equal(capped.watcher.attempts(), 3);
    assert.equal(capped.watcher.isRunning(), false);
    await capped.clock.advance(1000);
    assert.equal(capped.state.fetches, 3);
  });

  it("pauses while the tab is hidden and keeps a single timer", async () => {
    const harness = createWatcherHarness();
    harness.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    harness.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    assert.equal(harness.clock.pending(), 1);
    assert.equal(harness.watcher.pendingTimerCount(), 1);

    harness.setHidden(true);
    assert.equal(harness.clock.pending(), 0);
    await harness.clock.advance(1000);
    assert.equal(harness.state.fetches, 0);

    harness.setHidden(false);
    harness.setHidden(false);
    assert.equal(harness.clock.pending(), 1);
    await harness.clock.advance(0);
    assert.equal(harness.state.fetches, 1);
    assert.equal(harness.watcher.isRunning(), true);
    assert.equal(harness.clock.pending(), 1);
  });

  it("does not start timers or requests when rewards are off, and stops quietly if the session expires", async () => {
    const disabled = createWatcherHarness({ enabled: false });
    const started = disabled.watcher.start({
      actionId: "act_000001",
      walletKey: "wallet-a",
      action: pendingAction(),
    });
    assert.equal(started, false);
    assert.equal(disabled.clock.pending(), 0);
    await disabled.clock.advance(1000);
    assert.equal(disabled.state.fetches, 0);

    const expired = createWatcherHarness({
      fetchAction: async () => {
        const err = new Error("Sign in to rewards first.");
        err.status = 401;
        err.code = "unauthorized";
        throw err;
      },
    });
    expired.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    await expired.clock.advance(15);
    assert.equal(expired.state.expired, 1);
    assert.equal(expired.watcher.isRunning(), false);
    assert.equal(expired.clock.pending(), 0);
  });

  it("ignores a late response after the wallet or action changes", async () => {
    let release;
    const pendingFetch = new Promise((resolve) => {
      release = resolve;
    });
    const harness = createWatcherHarness({
      fetchAction: async () => pendingFetch,
    });
    harness.watcher.start({ actionId: "act_000001", walletKey: "wallet-a", action: pendingAction() });
    const advance = harness.clock.advance(15);
    await flush();
    harness.state.walletKey = "wallet-b";
    harness.state.actionId = "act_000222";
    harness.watcher.stop();
    release(paidAction());
    await advance;
    await flush();
    assert.equal(harness.state.applied.length, 0);
    assert.equal(harness.watcher.isRunning(), false);
  });
});
