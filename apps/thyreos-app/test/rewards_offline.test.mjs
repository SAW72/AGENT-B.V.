import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createRewardsClient } from "../src/rewardsClient.mjs";

const source = readFileSync(new URL("../src/browserApp.mjs", import.meta.url), "utf8");

function extract(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

describe("rewards sign-in offline and service errors", () => {
  it("shows a plain offline message for browser network fetch failures", async () => {
    const helpers = new Function(
      `${extract("function friendlyError", "function currentProgressStep")}; return { friendlyError, rewardsSignInError };`,
    )();
    const offline = "Can't reach the rewards service right now. Try again in a minute.";
    const generic = "The network request failed. Check your connection and try again.";
    for (const message of [
      "Failed to fetch",
      "Load failed",
      "NetworkError when attempting to fetch resource.",
    ]) {
      const client = createRewardsClient({
        fetchImpl: async () => { throw new TypeError(message); },
      });
      await assert.rejects(client.createChallenge({ purpose: "session" }), (err) => {
        assert.equal(helpers.rewardsSignInError(err), offline);
        return true;
      });
      const service = createRewardsClient({
        fetchImpl: async () => new Response(
          JSON.stringify({ error: { code: "service_error", message } }),
          { status: 400 },
        ),
      });
      await assert.rejects(service.createChallenge({ purpose: "session" }), (err) => {
        assert.notEqual(helpers.rewardsSignInError(err), offline);
        return true;
      });
    }
    assert.equal(helpers.friendlyError(new TypeError("Failed to fetch")), generic);
    assert.equal(helpers.friendlyError(new TypeError("Load failed")), generic);
    assert.notEqual(helpers.friendlyError(new TypeError("Failed to fetch")), offline);
  });

  it("still shows the rewards service error message", async () => {
    const friendlyError = new Function(
      `${extract("function friendlyError", "function currentProgressStep")}; return friendlyError;`,
    )();
    const client = createRewardsClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: "unavailable", message: "Rewards signer is busy." } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
    });
    await assert.rejects(
      () => client.createChallenge({ purpose: "session", publicKey: "aa" }),
      (err) => friendlyError(err) === "Rewards signer is busy.",
    );
  });
});
