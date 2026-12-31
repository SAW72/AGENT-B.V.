import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  REWARD_MESSAGE_TEXT,
  classifyFirstReward,
  expiredReservationState,
  firstActionBlockedState,
  decideRepeatAnchor,
  messageFor,
} from "../src/rewardsMessages.mjs";

const now = Date.parse("2026-12-30T12:00:00Z");
const future = new Date(now + 600000).toISOString();
const past = new Date(now - 600000).toISOString();
const tx = "ab".repeat(32);

describe("shared rewards message table", () => {
  it("classifies the first reward from service actions", () => {
    assert.equal(classifyFirstReward([{ status: "pending", tx, rewards: [{ status: "approved" }] }], now), "processing");
    assert.equal(classifyFirstReward([{ status: "reserved", expiresAt: future, rewards: [{ status: "reserved" }] }], now), "reserved_open");
    assert.equal(classifyFirstReward([{ status: "reserved", expiresAt: past, rewards: [{ status: "reserved" }] }], now), "expired_held");
    assert.equal(classifyFirstReward([{ status: "expired", rewards: [{ status: "expired" }] }], now), "none");
    assert.equal(classifyFirstReward(null, now), "unknown");
  });
  it("maps first_action_in_progress to the confirmed state", () => {
    assert.equal(firstActionBlockedState([{ status: "pending", tx, rewards: [{ status: "pending" }] }], now), "FIRST_REWARD_PROCESSING");
    assert.equal(firstActionBlockedState([{ status: "reserved", expiresAt: past, rewards: [{ status: "reserved" }] }], now), "FIRST_REWARD_EXPIRED_HELD");
    assert.equal(firstActionBlockedState([{ status: "reserved", expiresAt: future, rewards: [{ status: "reserved" }] }], now), "EARLIER_RESERVATION_UNRESOLVED");
    assert.equal(firstActionBlockedState(null, now), "STATE_UNCONFIRMED");
    assert.equal(firstActionBlockedState([], now), "STATE_UNCONFIRMED");
  });
  it("maps an expired reservation from the service action", () => {
    assert.equal(expiredReservationState({ status: "pending", tx }, true, now), "RECORDED");
    assert.equal(expiredReservationState({ status: "expired" }, true, now), "REWARD_LOST_EXPIRED");
    assert.equal(expiredReservationState({ status: "expired" }, false, now), "RESERVATION_EXPIRED_NOT_ANCHORED");
    assert.equal(expiredReservationState(null, true, now), "STATE_UNCONFIRMED");
  });
  it("uses the exact required texts and has no em dash", () => {
    assert.equal(messageFor("REWARD_LOST_EXPIRED"), "This reward was lost because its reservation expired. Wait about 10 minutes, then anchor again to earn a reward. It can sometimes take longer.");
    assert.equal(messageFor("STORAGE_MAYBE_ANCHORED_WARNING"), "Browser storage is full, so this browser cannot tell whether this stamp was already anchored. Check your earlier transactions before you continue. Anchor it anyway? This sends a new transaction. Cancel sends nothing.");
    assert.equal(messageFor("REPORT_UNCONFIRMED_SESSION_EXPIRED"), "We couldn't confirm the reward because your session expired. Sign in again, then anchor this same stamp to check it.");
    for (const text of Object.values(REWARD_MESSAGE_TEXT)) assert.doesNotMatch(text, /\u2014/);
    assert.equal(messageFor("STORAGE_FULL", undefined, { tx }), `The stamp was anchored, but it couldn't be saved in this browser because browser storage is full. Keep this transaction hash: ${tx}`);
  });
  it("fills app nouns for reuse", () => {
    const nouns = { item: "migration step", items: "migration steps" };
    assert.equal(messageFor("SAVED_WITHOUT_REWARD_NEW", nouns), "This migration step was saved without a reward. Anchor a different migration step to earn a reward.");
  });
});


describe("repeat anchor decision does not depend on wording or nouns", () => {
  const held = [{ status: "reserved", expiresAt: past, rewards: [{ status: "reserved" }] }];
  it("uses the classified service state when nouns and wording change", () => {
    const key = firstActionBlockedState(held, now);
    assert.equal(key, "FIRST_REWARD_EXPIRED_HELD");
    const decision = decideRepeatAnchor({
      rewardsEnabled: true,
      recoveredAnchorTx: "",
      knowledgeKind: "known",
      knownTx: tx,
      previousUnrewarded: null,
      hasCurrentReward: false,
      hasNewReservation: false,
      reservationExpiredBeforeAnchor: false,
      firstActionBlockedKey: key,
    });
    assert.equal(decision, "lost_no_send");
    const otherNouns = { item: "document", items: "documents", anchor: "record", anchored: "recorded", anchorNoun: "document" };
    const swapped = messageFor(key, otherNouns);
    assert.notEqual(swapped, messageFor(key));
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: true,
      knowledgeKind: "known",
      knownTx: tx,
      hasCurrentReward: false,
      hasNewReservation: false,
      firstActionBlockedKey: key,
    }), "lost_no_send");
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: true,
      knowledgeKind: "known",
      knownTx: tx,
      hasCurrentReward: true,
      hasNewReservation: false,
      firstActionBlockedKey: "FIRST_REWARD_PROCESSING",
    }), "already_anchored_rewarded");
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: true,
      knowledgeKind: "known",
      knownTx: tx,
      hasCurrentReward: false,
      rewardState: "none",
      hasNewReservation: true,
      firstActionBlockedKey: "",
    }), "ask_retry");
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: true,
      knowledgeKind: "known",
      knownTx: tx,
      hasCurrentReward: false,
      hasNewReservation: true,
      firstActionBlockedKey: "",
    }), "ask_retry_unconfirmed");
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: true,
      knowledgeKind: "uncertain",
      previousUnrewarded: null,
    }), "ask_maybe");
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: false,
      knowledgeKind: "known",
      knownTx: tx,
    }), "continue");
    assert.equal(decideRepeatAnchor({
      rewardsEnabled: true,
      knowledgeKind: "clear",
    }), "continue");
  });
});
