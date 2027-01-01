[... earlier output omitted: 946 lines, 38738 characters dropped from the start ...]
    const f = await fixture(true);
    f.intercept = (href, init) => {
      const method = String(init.method || "GET").toUpperCase();
      if (method === "GET" && (href === "/api/rewards/builder" || href.startsWith("/api/rewards/actions/"))) {
        return response({ error: "unavailable" }, 503);
      }
      if (method === "POST" && href === "/api/rewards/actions") {
        return response({ error: "first_action_in_progress", code: "first_action_in_progress" }, 409);
      }
      return null;
    };
    const set = f.chain.txs.set.bind(f.chain.txs);
    f.chain.txs.set = (tx, record) => {
      record.included = false;
      return set(tx, record);
    };
    const a = await f.tab();
    const first = a.click();
    try {
      await waitFor(() => a.progress() === "Waiting for the transaction to land in a block...");
      assert.equal(a.el("rewards-state").textContent,
        "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.");
    } finally {
      for (const record of f.chain.txs.values()) record.included = true;
      f.chain.txs.set = set;
      await first;
    }
    assert.equal(a.progress(), "Anchor included.");
    assert.equal(a.el("rewards-state").textContent,
      "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.");
    assert.equal(f.submits, 1);
  });

  it("failing to save that the stamp is being sent stops and sends nothing", async () => {
    const f = await fixture(false);
    const original = f.localStorage.setItem.bind(f.localStorage);
    f.localStorage.setItem = (key, value) => {
      if (String(key).startsWith("thyreos-abv-anchor-send:")) throw new Error("QuotaExceededError");
      return original(key, value);
    };
    const a = await f.tab();
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, []);
    assert.equal(a.el("status").textContent, "This browser couldn't save a record of this stamp. This attempt sent nothing.");
    assert.equal(f.submits, 0);
  });

  for (const enabled of [false, true]) {
    it("the rewards-only wallet saving note is " + (enabled ? "shown when rewards are on" : "hidden when rewards are off"), async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      await waitFor(() => a.el("persist-box").hidden === false);
      const { readFileSync } = await import("node:fs");
      const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
      assert.equal((html.match(/Optional for rewards sessions/g) || []).length, 1);
      assert.match(html, /<span id="persist-rewards-note" hidden>Optional for rewards sessions:/);
      assert.equal(a.el("persist-rewards-note").hidden, !enabled);
      assert.equal(a.el("persist-note").hidden, enabled);
    });
  }
});

describe("Cancel when browser storage is full", { timeout: 30000 }, () => {
  for (const enabled of [false, true]) {
    it("an anchor marker that cannot be saved replaces the checking status and sends nothing (" + (enabled ? "rewards on" : "rewards off") + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      const original = f.localStorage.setItem.bind(f.localStorage);
      f.localStorage.setItem = (key, value) => {
        if (key === "thyreos-abv-anchor-marker") throw new Error("QuotaExceededError");
        return original(key, value);
      };
      a.tab.confirm = (message) => {
        f.prompts.push(String(message));
        return true;
      };
      await a.click();
      assert.deepEqual(f.prompts, []);
      assert.equal(a.el("status").textContent, "This browser couldn't save a record of this stamp. This attempt sent nothing.");
      assert.equal(a.progress(), "This browser couldn't save a record of this stamp. This attempt sent nothing.");
      assert.equal(f.submits, 0);
      assert.equal(countChainSubmissions(f.chain), 0);
    });
  }

  it("rewards on, Cancel on the storage warning for an uncertain stamp clears the checking status", async () => {
    const f = await fixture(true);
    const a = await f.tab();
    f.localStorage.setItem("thyreos-abv-unconfirmed-anchors", "not valid json");
    f.answer = false;
    await a.click();
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0], /^This browser couldn't read the saved data for this stamp\./);
    assert.equal(a.el("status").textContent, "");
    assert.equal(a.progress(), "Anchor not repeated.");
    assert.equal(f.submits, 0);
  });
});

describe("a saved marker without a transaction hash", { timeout: 30000 }, () => {
  const unknownQuestion =
    "This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet. Check your earlier transactions before you continue. Anchor it again? This sends a new transaction. Cancel sends nothing.";
  const storageQuestion =
    "Browser storage is full, so this browser cannot tell whether this stamp was already anchored. Check your earlier transactions before you continue. Anchor it anyway? This sends a new transaction. Cancel sends nothing.";

  for (const enabled of [false, true]) {
    const mode = enabled ? "rewards on" : "rewards off";
    it("a marker with no transaction hash and no failed save asks the unknown-state question (" + mode + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({
        botId: "shared-stamp", fingerprint: "ab".repeat(32), tx: null,
      }));
      f.answer = false;
      await a.click();
      assert.equal(f.prompts[0], unknownQuestion);
      assert.equal(f.prompts.some((p) => /storage is full/i.test(p)), false);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(a.el("status").textContent, "");
      assert.equal(f.submits, 0);

      f.prompts.length = 0;
      f.answer = true;
      await a.click();
      assert.equal(f.prompts[0], unknownQuestion);
      assert.equal(f.prompts.some((p) => /storage is full/i.test(p)), false);
      assert.equal(f.submits, 1);
    });

    it("a marker with no transaction hash and a recorded failed save still says storage is full (" + mode + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({
        botId: "shared-stamp", fingerprint: "ab".repeat(32), tx: null, unsaved: true,
      }));
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [storageQuestion]);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(f.submits, 0);
    });
  }
});

describe("mobile layout, recovered pending rewards and unreadable saved data", { timeout: 30000 }, () => {
  const unreadableQuestion =
    "This browser couldn't read the saved data for this stamp. This stamp may already have been sent, and we couldn't confirm its state on the Thyreos testnet. Check your earlier transactions before you continue. Anchor it again? This sends a new transaction. Cancel sends nothing.";

  it("status and reward messages wrap long transaction numbers", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    assert.match(html, /id="status"/);
    assert.match(html, /id="rewards-state"/);
    assert.ok(css.split("\n").includes("#status, #rewards-state { overflow-wrap: anywhere; }"));
  });

  for (const variant of ["reward submission fails", "reward lookups fail"]) {
    it("rewards on, second tab waiting for a recovered pending transaction shows the pending reward message (" + variant + ")", async () => {
      const f = await fixture(true);
      f.intercept = (href, init) => {
        const method = String(init.method || "GET").toUpperCase();
        if (method === "POST" && href === "/api/rewards/actions/act_000001/submission") {
          return response({ error: "unavailable" }, 503);
        }
        if (f.failLookups && (
          (method === "GET" && (href === "/api/rewards/builder" || href.startsWith("/api/rewards/actions/"))) ||
          (method === "POST" && href === "/api/rewards/actions")
        )) {
          return response({ error: "unavailable" }, 503);
        }
        return null;
      };
      const set = f.chain.txs.set.bind(f.chain.txs);
      f.chain.txs.set = (tx, record) => {
        record.included = false;
        return set(tx, record);
      };
      const a = await f.tab();
      await f.save(a);
      const first = a.click();
      let second = null;
      try {
        await waitFor(() => a.progress() === "Waiting for the transaction to land in a block...");
        assert.equal(a.el("rewards-state").textContent,
          "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.");
        const b = await f.tab("unlock");
        f.failLookups = variant === "reward lookups fail";
        second = b.click();
        await waitFor(() => b.progress() === "Waiting for the transaction to land in a block...");
        await waitFor(() => b.el("rewards-state").textContent !== "");
        // Let the chain check before the inclusion wait finish.
        await sleep(100);
        assert.equal(b.el("rewards-state").textContent,
          "This transaction is still pending. We couldn't confirm the reward. Check this same stamp again in a minute.",
          b.text());
        assert.deepEqual(f.prompts, []);
        assert.equal(f.submits, 1);
        for (const record of f.chain.txs.values()) record.included = true;
        await second;
        assert.equal(b.progress(), "Anchor included.");
        assert.equal(b.el("rewards-state").textContent,
          "Stamp anchored. We couldn't confirm the reward. Anchor this same stamp again in a minute to check it.");
      } finally {
        for (const record of f.chain.txs.values()) record.included = true;
        f.chain.txs.set = set;
        await Promise.allSettled([first, second].filter(Boolean));
      }
    });
  }

  for (const [name, key, value] of [
    ["saved anchor list", "thyreos-abv-unconfirmed-anchors", "not valid json"],
    ["saved anchor list entries", "thyreos-abv-unconfirmed-anchors", JSON.stringify([{ broken: true }])],
    ["saved marker", "thyreos-abv-anchor-marker", "not valid json"],
  ]) {
    it("rewards on, unreadable " + name + " asks the unreadable-data question", async () => {
      const f = await fixture(true);
      const a = await f.tab();
      f.localStorage.setItem(key, value);
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(f.submits, 0);

      f.prompts.length = 0;
      f.answer = true;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(f.submits, 1);
    });
  }

  for (const damaged of ["not valid json", "42"]) {
    it("rewards off, damaged marker with no other record asks before a fresh stamp sends (" + damaged + ")", async () => {
      const f = await fixture(false);
      const a = await f.tab();
      f.localStorage.setItem("thyreos-abv-anchor-marker", damaged);
      assert.equal(f.localStorage.getItem("thyreos-abv-anchor-pending"), null);
      f.answer = false;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(a.progress(), "Anchor not repeated.");
      assert.equal(f.submits, 0);

      f.prompts.length = 0;
      f.answer = true;
      await a.click();
      assert.deepEqual(f.prompts, [unreadableQuestion]);
      assert.equal(f.submits, 1);
    });
  }

});

describe("two tabs writing the shared anchor marker", { timeout: 30000 }, () => {
  it("a late reply does not put its transaction on another tab's marker", async () => {
    const f = await fixture(false);
    const a = await f.tab();
    await f.save(a);
    // Different wallets can still submit at the same time and share the marker storage.
    const b = await f.tab("create");
    assert.notEqual(a.el("wallet-address").textContent, b.el("wallet-address").textContent);
    b.el("bot-id").value = "other-stamp";
    const marker = () => JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker") || "null");
    const firstHold = deferred();
    const secondHold = deferred();
    let first = null;
    let second = null;
    try {
      f.holdReply = firstHold;
      first = a.click();
      await waitFor(() => f.submits === 1);
      const firstTx = [...f.chain.txs.keys()][0];
      f.holdReply = secondHold;
      second = b.click();
      await waitFor(() => f.submits === 2);
      const both = marker();
      const secondTx = [...f.chain.txs.keys()].find((tx) => tx !== firstTx);
      firstHold.resolve();
      await first;
      assert.equal(a.progress(), "Anchor included.", a.text());
      const remaining = marker();
      assert.equal(remaining?.botId, "other-stamp");
      assert.equal(remaining?.fingerprint, "ab".repeat(32));
      assert.equal(remaining?.tx, null);
      assert.equal(both?.otherMarkers?.[0]?.botId, "shared-stamp");
      secondHold.resolve();
      await second;
      assert.equal(b.progress(), "Anchor included.", b.text());
      assert.equal(f.submits, 2);
      const shared = (stamp) => JSON.parse(f.localStorage.getItem(
        "thyreos-abv-anchor-send:" + (stamp === "shared-stamp" ? a : b).el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "") +
        ":" + stamp + ":" + "ab".repeat(32),
      ) || "null");
      assert.equal(shared("shared-stamp")?.tx, firstTx);
      assert.equal(shared("other-stamp")?.tx, secondTx);
      f.answer = false;
      await a.click();
      await b.click();
      assert.equal(f.submits, 2);
      assert.equal(f.prompts.length, 2);
    } finally {
      firstHold.resolve();
      secondHold.resolve();
      f.holdReply = null;
      await Promise.allSettled([first, second].filter(Boolean));
    }
  });
});

describe("two tabs cleaning up reward reservations", { timeout: 30000 }, () => {
  it("cleanup keeps a reservation that another tab anchored while the check waited", async () => {
    const f = await fixture(true);
    const key = "thyreos-abv-rewards-reservations";
    const saved = () => Object.values(JSON.parse(f.localStorage.getItem(key) || "{}"));
    let mode = "";
    let held = false;
    const hold = deferred();
    let first = null;
    try {
      f.intercept = async (href, init) => {
        const method = String(init.method || "GET").toUpperCase();
        if (mode === "reserve fails" && method === "POST" && href === "/api/rewards/actions") {
          return response({ error: "unavailable" }, 503);
        }
        if (method === "POST" && href.endsWith("/submission")) {
          return response({ error: "unavailable" }, 503);
        }
        if (mode === "hold cleanup" && method === "GET" && href === "/api/rewards/actions/act_000001" && !held) {
          held = true;
          await hold.promise;
          return response({ actionId: "act_000001", status: "expired", rewards: [] });
        }
        return null;
      };
      const a = await f.tab();
      await f.save(a);
      const b = await f.tab("unlock");
      mode = "reserve fails";
      await b.click();
      assert.equal(saved().length, 1, b.text());
      mode = "hold cleanup";
      a.el("bot-id").value = "other-stamp";
      f.answer = false;
      first = a.click();
      await waitFor(() => held);
      await b.click();
      assert.equal(f.submits, 1, b.text());
      const before = saved().find((r) => r.anchorTx);
      assert.ok(before, JSON.stringify(saved()) + b.text());

      // Stop the first tab before it sends anything unrelated.
      mode = "reserve fails";
      hold.resolve();
      await first;
      assert.deepEqual(saved().find((r) => r.key === before.key), before);
    } finally {
      hold.resolve();
      if (first) await Promise.allSettled([first]);
    }
  });
});

describe("wallet-level ordering of sends across tabs", { timeout: 30000 }, () => {
  async function strictFixture(rewardsEnabled = false) {
    const f = await fixture(rewardsEnabled);
    const Original = f.chain.MockWebSocket;
    f.attempts = [];
    f.accepted = [];
    f.rejectNext = false;
    f.replyHold = null;
    f.intercept = (href) => {
      if (href.includes("/api/thyreos/nonce/")) {
        const n = f.accepted.length;
        return response({ confirmed: n, pending: n });
      }
      return null;
    };
    f.chain.MockWebSocket = class extends Original {
      send(text) {
        const payload = JSON.parse(text);
        f.attempts.push(Number(payload.nonce));
        if (f.rejectNext || Number(payload.nonce) !== f.accepted.length) {
          f.rejectNext = false;
          f.submits += 1;
          queueMicrotask(() => this.dispatch("message", {
            data: JSON.stringify({ ok: false, code: "ERR Nonce", error: "ERR Nonce" }),
          }));
          return;
        }
        f.accepted.push({ nonce: Number(payload.nonce), commitment: payload.commitment });
        const hold = f.replyHold;
        if (hold) {
          const dispatch = this.dispatch.bind(this);
          this.dispatch = (type, event) => {
            if (type === "message") hold.promise.then(() => dispatch(type, event));
            else dispatch(type, event);
          };
        }
        super.send(text);
      }
    };
    return f;
  }

  for (const rewardsEnabled of [false, true]) {
    it("simultaneous different stamps from the same wallet send with consecutive nonces (rewards " + (rewardsEnabled ? "on" : "off") + ")", async () => {
      const f = await strictFixture(rewardsEnabled);
      const a = await f.tab();
      await f.save(a);
      const b = await f.tab("unlock");
      b.el("bot-id").value = "different-stamp";
      b.el("fingerprint").value = "cd".repeat(32);
      const hold = deferred();
      f.replyHold = hold;
      let pending = [];
      try {
        pending = [a.click(), b.click()];
        const wallet = a.el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
        await waitFor(() => f.attempts.length >= 1);
        await waitFor(() => f.attempts.length >= 2 ||
          f.lockNames.filter((name) => name === "thyreos-abv-wallet-send:" + wallet).length === 2);
        assert.deepEqual(f.attempts, [0], "the second tab must wait for the first submission");
        f.replyHold = null;
        hold.resolve();
        await Promise.all(pending);
        assert.deepEqual(f.attempts, [0, 1], a.text() + "\n" + b.text());
        assert.equal(f.accepted.length, 2);
        assert.notEqual(f.accepted[0].commitment, f.accepted[1].commitment);
        assert.equal(a.progress(), "Anchor included.", a.text());
        assert.equal(b.progress(), "Anchor included.", b.text());
        assert.deepEqual(f.prompts, []);
        assert.equal(f.lockNames.filter((name) => name.includes("-anchor-send:")).length, 2);
        await b.click();
        assert.equal(f.attempts.length, 2);
        assert.equal(f.prompts.length, 1);
      } finally {
        f.replyHold = null;
        hold.resolve();
        await Promise.allSettled(pending);
      }
    });
  }

  it("ERR Nonce says the rejected stamp was not anchored and can safely be tried again", async () => {
    const f = await strictFixture(false);
    const a = await f.tab();
    await f.save(a);
    const b = await f.tab("unlock");
    await a.click();
    assert.equal(a.progress(), "Anchor included.", a.text());

    b.el("bot-id").value = "different-stamp";
    f.rejectNext = true;
    await b.click();
    const text = "Another transaction from this wallet used the same transaction number. This stamp was not anchored, and it is safe to try again.";
    assert.equal(b.el("error").textContent, text, b.text());
    assert.equal(b.el("status").textContent, text, b.text());
    assert.equal(b.progress(), text, b.text());
    assert.equal(f.accepted.length, 1);
    assert.equal(f.localStorage.getItem("thyreos-abv-anchor-marker"), null);

    await b.click();
    assert.equal(b.progress(), "Anchor included.", b.text());
    assert.equal(b.el("error").textContent, "");
    assert.equal(f.accepted.length, 2);
    assert.deepEqual(f.prompts, []);
  });
});

const SAVE_FAILED = "This browser couldn't save a record of this stamp. This attempt sent nothing.";

function failAnchorSave(f, kind) {
  const original = f.localStorage.setItem.bind(f.localStorage);
  const state = { failed: 0, markerWrites: 0, restore() { f.localStorage.setItem = original; } };
  f.localStorage.setItem = (key, value) => {
    const k = String(key);
    let fail = false;
    if (k === "thyreos-abv-anchor-marker") state.markerWrites += 1;
    if (kind === "guard") fail = k.startsWith("thyreos-abv-anchor-send:");
    if (kind === "pending") fail = k === "thyreos-abv-anchor-pending";
    if (kind === "marker") fail = k === "thyreos-abv-anchor-marker";
    if (kind === "guard before submit") fail = k.startsWith("thyreos-abv-anchor-send:") && Boolean(JSON.parse(value).tx);
    if (kind === "pending before submit") fail = k === "thyreos-abv-anchor-pending" && JSON.parse(value).some((e) => e.tx && e.status === "sending");
    if (kind === "marker before submit") fail = k === "thyreos-abv-anchor-marker" && state.markerWrites > 1;
    if (fail) {
      state.failed += 1;
      throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
    }
    return original(key, value);
  };
  return state;
}

const saveKinds = ["guard", "pending", "marker", "guard before submit", "pending before submit", "marker before submit"];

describe("failed anchor saves stop before sending", { timeout: 30000 }, () => {
  for (const enabled of [false, true]) {
    it("a failed first save sends nothing even when continuing is accepted (rewards " + (enabled ? "on" : "off") + ")", async () => {
      for (const kind of saveKinds) {
        // Each subcase uses its own fixture and restores storage afterward.
        const f = await fixture(enabled);
        const a = await f.tab();
        f.answer = true;
        const failure = failAnchorSave(f, kind);
        await a.click();
        assert.ok(failure.failed > 0, kind);
        assert.equal(f.submits, 0, kind + ": " + a.text());
        assert.equal(countChainSubmissions(f.chain), 0, kind);
        assert.equal(a.el("status").textContent, SAVE_FAILED, kind + ": " + a.text());
        assert.equal(a.el("error").textContent, SAVE_FAILED, kind);
        assert.deepEqual(f.prompts, [], kind);
        failure.restore();
        await a.click();
        assert.equal(f.submits, 1, kind + " retry: " + a.text());
        const app = apps.pop();
        app.document.hidden = true;
        if (restoreEnv) restoreEnv();
        restoreEnv = null;
      }
    });

    it("an already-approved extra anchor sends nothing if saving fails (rewards " + (enabled ? "on" : "off") + ")", async () => {
      for (const kind of saveKinds) {
        const f = await fixture(enabled);
        const a = await f.tab();
        await a.click();
        assert.equal(f.submits, 1, a.text());
        const wallet = a.el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
        const key = "thyreos-abv-anchor-send:" + wallet + ":shared-stamp:" + "ab".repeat(32);
        const previous = f.localStorage.getItem(key);
        assert.ok(previous, kind);
        let failure = null;
        const questions = [];
        const approve = (message) => {
          questions.push(String(message));
          if (!failure) failure = failAnchorSave(f, kind);
          return true;
        };
        a.tab.confirm = approve;
        await a.click();
        assert.equal(questions.length, 1, kind + ": " + JSON.stringify(questions) + "\n" + a.text());
        assert.ok(failure && failure.failed > 0, kind);
        assert.equal(f.submits, 1, kind + ": " + a.text());
        assert.equal(countChainSubmissions(f.chain), 1, kind);
        assert.equal(a.el("status").textContent, SAVE_FAILED, kind + ": " + a.text());
        const retained = f.localStorage.getItem(key);
        assert.ok(retained, kind + ": the next attempt must still ask");
        if (kind !== "guard before submit") assert.equal(retained, previous, kind);
        failure.restore();
        const app = apps.pop();
        app.document.hidden = true;
        if (restoreEnv) restoreEnv();
        restoreEnv = null;
      }
    });
  }
});

describe("anchor questions use the app dialog", { timeout: 30000 }, () => {
  async function openQuestion(a, f) {
    let finished = false;
    const running = a.click().then(() => { finished = true; }, (err) => { finished = true; throw err; });
    running.catch(() => {});
    await waitFor(() => finished || a.el("anchor-question")?.open === true);
    assert.equal(a.el("anchor-question")?.open, true, "app dialog should open: " + a.text() + " native: " + JSON.stringify(f.prompts));
    return { running };
  }
  function dispatch(target, type, event = {}) {
    for (const handler of [...(target?.listeners?.[type] || [])]) {
      handler({ type, preventDefault() {}, ...event });
    }
  }
  function manual(a, f) {
    const native = [];
    a.document.manualAnchorDialog = true;
    a.tab.confirm = (message) => {
      native.push(String(message));
      f.prompts.push(String(message));
      return false;
    };
    return native;
  }

  for (const enabled of [false, true]) {
    it("repeat anchor asks in the app dialog, Escape cancels, and Yes sends (rewards " + (enabled ? "on" : "off") + ")", async () => {
      const f = await fixture(enabled);
      const a = await f.tab();
      await a.click();
      await f.save(a);
      const b = await f.tab("unlock");
      const native = manual(a, f);
      const nativeB = manual(b, f);

      const first = await openQuestion(a, f);
      assert.match(a.el("anchor-question-text").textContent, /Anchor it again\?/);
      assert.equal(f.submits, 1);
      dispatch(a.el("anchor-question"), "cancel");
      await first.running;
      assert.equal(a.el("anchor-question").open, false);
      assert.equal(f.submits, 1);
      assert.equal(a.progress(), "Anchor not repeated.", a.text());

      const second = await openQuestion(a, f);
      dispatch(a.document, "keydown", { key: "Escape" });
      await second.running;
      assert.equal(a.el("anchor-question").open, false);
      assert.equal(f.submits, 1);

      const third = await openQuestion(a, f);
      await a.el("anchor-question-cancel").click();
      await third.running;
      assert.equal(f.submits, 1);

      // Another tab can acquire the released per-stamp lock.
      const other = await openQuestion(b, f);
      await b.el("anchor-question-yes").click();
      await other.running;
      assert.equal(f.submits, 2, b.text());
      assert.equal(b.progress(), "Anchor included.", b.text());
      assert.deepEqual(native, []);
      assert.deepEqual(nativeB, []);
    });
  }

  it("without navigator.locks the app dialog asks first and Escape sends nothing", async () => {
    const f = await fixture(false);
    Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: undefined });
    const a = await f.tab();
    const native = manual(a, f);
    const first = await openQuestion(a, f);
    assert.match(a.el("anchor-question-text").textContent, /can't coordinate with other tabs/);
    dispatch(a.el("anchor-question"), "keydown", { key: "Escape" });
    await first.running;
    assert.equal(f.submits, 0);

    const second = await openQuestion(a, f);
    await a.el("anchor-question-yes").click();
    await second.running;
    assert.equal(f.submits, 1, a.text());
    assert.deepEqual(native, []);
  });

  it("rewards reservation questions use the app dialog and closing cancels", async () => {
    const f = await fixture(true);
    const a = await f.tab();
    const native = manual(a, f);
    f.intercept = async (href, init) => {
      if (href.includes("/api/rewards/actions") && String(init.method || "GET").toUpperCase() === "POST" && /\/api\/rewards\/actions$/.test(href)) {
        return response({ error: "unavailable" }, 503);
      }
      return null;
    };
    const first = await openQuestion(a, f);
    assert.equal(a.el("anchor-question-text").textContent,
      "The rewards service did not confirm a reservation for this stamp. Anchor it without a reward?");
    a.el("anchor-question").close();
    await first.running;
    assert.equal(f.submits, 0);
    assert.deepEqual(native, []);
  });

  it("anchor questions cancel without a native dialog when the app dialog is unavailable", async () => {
    const f = await fixture(false);
    const a = await f.tab();
    await a.click();
    f.answer = true;
    const dialog = a.el("anchor-question");
    if (dialog) delete dialog.showModal;
    await a.click();
    assert.equal(f.submits, 1, a.text());
    assert.deepEqual(f.prompts, []);
    assert.equal(a.progress(), "Anchor not repeated.", a.text());
  });
});

describe("recovering an earlier transaction from the live node response", { timeout: 30000 }, () => {
  const READ_FAILED = "This browser couldn't read a valid answer from the Thyreos testnet, so it can't tell whether this stamp was already anchored. This attempt sent nothing. Try again when the connection works.";
  const neverQuestion = (tx) => "Transaction " + tx + " can never land on the Thyreos testnet, because another transaction from this wallet used its transaction number. This stamp was not anchored by that transaction. Anchor it again? This sends a new transaction. Cancel sends nothing.";
  const unknownQuestion = (tx) => "We couldn't confirm whether transaction " + tx + " for this stamp landed on the Thyreos testnet. It can still land. If you anchor it again, both transactions could land. Anchor it again? This sends a new transaction. Cancel sends nothing.";

  async function stuck(enabled, { confirmed = 1, reportFails = false } = {}) {
    const f = await fixture(enabled);
    const a = await f.tab();
    const c = { old: "", reads: 0, initial: true, txFailure: null, nonceBody: undefined, landedOnRead: 0, original: null };
    f.intercept = (href) => {
      if (reportFails && href.includes("/submission")) return response({ error: "unavailable" }, 503);
      const match = href.match(/^\/api\/thyreos\/tx\/([0-9a-f]+)$/i);
      if (c.initial && f.submits === 1 && match) {
        c.old = match[1];
        return response({ error: "unavailable" }, 503);
      }
      if (/^\/api\/thyreos\/nonce\//.test(href) && c.nonceBody !== undefined) {
        if (c.nonceBody === "fail") return response({ error: "unavailable" }, 503);
        return response(c.nonceBody);
      }
      if (c.old && match && match[1] === c.old) {
        c.reads += 1;
        if (c.txFailure === "fail") return response({ error: "unavailable" }, 503);
        if (c.txFailure === "malformed") return response({ tx: c.old, included: "false" });
        if (c.txFailure === "404") return response({ error: "not found" }, 404);
        if (c.landedOnRead && c.reads >= c.landedOnRead) return response(c.original);
        return response({ confirmations: 0, height: 3634597, included: false, label: "probabilistic pending", tx: c.old });
      }
      return null;
    };
    await a.click();
    assert.equal(f.submits, 1, a.text());
    assert.ok(c.old, a.text());
    c.initial = false;
    f.confirmedNonce = confirmed;
    c.original = { ...f.chain.txs.get(c.old), included: true };
    c.wallet = a.el("wallet-address").textContent.trim().toLowerCase().replace(/^0x/, "");
    c.key = "thyreos-abv-anchor-send:" + c.wallet + ":shared-stamp:" + "ab".repeat(32);
    c.saved = () => JSON.stringify(
      ["thyreos-abv-anchor-marker", "thyreos-abv-sent-stamps", "thyreos-abv-rewards-reservations", c.key]
        .map((key) => f.localStorage.getItem(key)),
    );
    return { f, a, c };
  }

  function installConsumer(f, c, confirmations = 2) {
    const consumer = "ef".repeat(32);
    const commitment = "11".repeat(32);
    const le = Buffer.alloc(24);
    le.writeBigUInt64LE(0n, 16);
    f.chain.txs.set(consumer, {
      tx: consumer,
      included: true,
      confirmations,
      payload: PINNED_CHAIN_ID + c.wallet + commitment + le.toString("hex"),
      sender: c.wallet,
      blockHeight: 7,
      height: 7,
      commitment,
    });
    f.localStorage.setItem(
      "thyreos-abv-anchor-send:" + c.wallet + ":consumer-stamp:" + commitment,
      JSON.stringify({
        status: "sent",
        wallet: c.wallet,
        tx: consumer,
        nonce: 0,
        commitment,
      }),
    );
    c.consumer = consumer;
    return consumer;
  }

  it("ABV-F2: settling shows one sentence and a later click rechecks without sending", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    f.answer = true;
    await a.click();
    const settling = "Transaction " + c.old + " is not found on the Thyreos testnet right now. This wallet's transaction number is spent on the current tip and still settling. This attempt sent nothing. Try again after the chain settles.";
    assert.deepEqual(f.prompts, []);
    assert.equal(f.submits, 1);
    assert.equal(a.el("status").textContent, settling, a.text());
    assert.equal(a.el("error").textContent, "");
    assert.equal(a.progress(), "Anchor not repeated.");
    await a.click();
    assert.equal(f.submits, 1);
    assert.equal(a.el("status").textContent, settling, a.text());
  });

  it("TG-8: a depth-2 consumer with a different payload nonce stays settling", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    const consumer = installConsumer(f, c, 2);
    const record = f.chain.txs.get(consumer);
    const le = Buffer.alloc(8);
    le.writeBigUInt64LE(1n);
    record.payload = record.payload.slice(0, 224) + le.toString("hex");
    f.answer = true;
    await a.click();
    assert.deepEqual(f.prompts, []);
    assert.equal(f.submits, 1);
    assert.match(a.el("status").textContent, /still settling/);
  });

  it("GATE-ABV-01: a consumer hash saved only on the marker can reach never_lands", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    const consumer = installConsumer(f, c, 2);
    f.localStorage.removeItem("thyreos-abv-anchor-send:" + c.wallet + ":consumer-stamp:" + "11".repeat(32));
    const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]")
      .filter((entry) => entry.tx !== consumer);
    if (pending.length) f.localStorage.setItem("thyreos-abv-anchor-pending", JSON.stringify(pending));
    else f.localStorage.removeItem("thyreos-abv-anchor-pending");
    f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify({
      botId: "consumer-stamp",
      fingerprint: "11".repeat(32),
      wallet: c.wallet,
      tx: consumer,
      nonce: 0,
    }));
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.equal(f.submits, 1);
  });

  it("GATE-ABV-01: a consumer hash saved only on a reservation can reach never_lands", async () => {
    const { f, a, c } = await stuck(true, { confirmed: 1 });
    const consumer = installConsumer(f, c, 2);
    f.localStorage.removeItem("thyreos-abv-anchor-send:" + c.wallet + ":consumer-stamp:" + "11".repeat(32));
    f.localStorage.removeItem("thyreos-abv-anchor-marker");
    const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]")
      .filter((entry) => entry.tx !== consumer);
    if (pending.length) f.localStorage.setItem("thyreos-abv-anchor-pending", JSON.stringify(pending));
    else f.localStorage.removeItem("thyreos-abv-anchor-pending");
    f.localStorage.setItem("thyreos-abv-rewards-reservations", JSON.stringify({
      reservation: {
        key: "abv-consumer-record1",
        anchorTx: consumer,
        anchorCommitment: "11".repeat(32),
        anchorNonce: 0,
      },
    }));
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.equal(f.submits, 1);
  });

  it("never_lands: live response and a passed nonce offer a new send only after asking", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    installConsumer(f, c, 2);
    const before = c.saved();
    f.answer = false;
    c.reads = 0;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.ok(c.reads >= 2, "the transaction is read again after the nonce passed");
    assert.equal(f.submits, 1);
    assert.equal(c.saved(), before);
    assert.equal(a.progress(), "Anchor not repeated.", a.text());

    f.answer = true;
    await a.click();
    assert.equal(f.submits, 2, a.text());
    assert.equal(a.progress(), "Anchor included.", a.text());
  });

  it("never_lands: a transaction included on the second read is treated as confirmed", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 1 });
    installConsumer(f, c, 2);
    c.reads = 0;
    c.landedOnRead = 2;
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [
      "This stamp was already anchored as transaction " + c.old + ". Anchor it again? This sends a new transaction. Cancel sends nothing.",
    ]);
    assert.equal(f.submits, 1);
  });

  it("unknown after 60 seconds: live response offers a new send with the warning that both could land", async () => {
    const { f, a, c } = await stuck(true, { confirmed: 0 });
    ageSavedAnchors(f, 0);
    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(c.old)]);
    assert.equal(f.submits, 1);

    c.txFailure = "404";
    f.prompts.length = 0;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(c.old)]);
    assert.equal(f.submits, 1);

    f.answer = true;
    await a.click();
    assert.equal(f.submits, 2, a.text());
    assert.equal(a.progress(), "Anchor included.", a.text());
  });

  it("rewards on, rewarded stamp recovers from a transaction that never lands and updates saved records", async () => {
    const { f, a, c } = await stuck(true, { confirmed: 1, reportFails: true });
    installConsumer(f, c, 2);
    const key = "shared-stamp:" + "ab".repeat(32);
    const reservations = () => JSON.parse(f.localStorage.getItem("thyreos-abv-rewards-reservations") || "{}");
    assert.ok(Object.values(reservations()).some((r) => r.anchorTx === c.old), c.saved());

    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
    assert.equal(f.submits, 1);
    assert.equal(JSON.parse(f.localStorage.getItem("thyreos-abv-sent-stamps"))[key], c.old);

    let atSend = null;
    a.tab.confirm = (message) => {
      f.prompts.push(String(message));
      return true;
    };
    const previousIntercept = f.intercept;
    f.intercept = (href, init) => previousIntercept(href, init);
    const set = f.chain.txs.set.bind(f.chain.txs);
    f.chain.txs.set = (tx, record) => {
      atSend = {
        sent: JSON.parse(f.localStorage.getItem("thyreos-abv-sent-stamps") || "{}")[key],
        reservations: Object.values(reservations()).map((r) => r.anchorTx),
        marker: f.localStorage.getItem("thyreos-abv-anchor-marker"),
      };
      return set(tx, record);
    };
    await a.click();
    assert.equal(f.submits, 2, a.text());
    assert.equal(a.progress(), "Anchor included.", a.text());
    const next = a.el("receipt-tx").textContent;
    assert.notEqual(next, c.old);
    assert.ok(atSend);
    assert.equal(atSend.sent, next);
    assert.equal(atSend.reservations.includes(c.old), false);
    assert.equal(String(atSend.marker || "").includes(c.old), false);
    assert.equal(JSON.parse(f.localStorage.getItem("thyreos-abv-sent-stamps"))[key], next);
    assert.equal(JSON.parse(f.localStorage.getItem(c.key)).tx, next);
    assert.equal(c.saved().includes(c.old), false, c.saved());
  });

  for (const enabled of [false, true]) {
    it("read failure means no resend, including malformed nonces and a failure after confirmation (rewards " + (enabled ? "on" : "off") + ")", async () => {
      const { f, a, c } = await stuck(enabled, { confirmed: 1 });
      installConsumer(f, c, 2);
      // A rewards-on retry may save a new unused reservation before the chain
      // read. Recovery must still leave the earlier stamp records unchanged.
      const recoveryRecords = () => JSON.stringify(
        ["thyreos-abv-anchor-marker", "thyreos-abv-sent-stamps", c.key]
          .map((key) => f.localStorage.getItem(key)),
      );
      const before = recoveryRecords();
      f.answer = true;
      for (const failure of ["fail", "malformed"]) {
        c.txFailure = failure;
        await a.click();
        assert.deepEqual(f.prompts, [], failure);
        assert.equal(f.submits, 1);
        assert.equal(a.el("status").textContent, READ_FAILED, a.text());
      }
      c.txFailure = null;
      for (const bad of ["fail", { confirmed: "01", pending: 1 }, { confirmed: null, pending: 1 }, { pending: 1 }, { confirmed: -1, pending: 1 }]) {
        c.nonceBody = bad;
        await a.click();
        assert.deepEqual(f.prompts, [], JSON.stringify(bad));
        assert.equal(f.submits, 1);
        assert.equal(a.el("status").textContent, READ_FAILED, a.text());
      }
      c.nonceBody = undefined;

      // The user agrees, then the recheck inside the wallet lock fails.
      a.tab.confirm = (message) => {
        f.prompts.push(String(message));
        c.nonceBody = "fail";
        return true;
      };
      await a.click();
      assert.deepEqual(f.prompts, [neverQuestion(c.old)]);
      assert.equal(f.submits, 1);
      assert.equal(a.el("status").textContent, READ_FAILED, a.text());
      assert.equal(a.el("anchor-question").open, false);
      assert.equal(recoveryRecords(), before);
      if (enabled) {
        const store = JSON.parse(f.localStorage.getItem("thyreos-abv-rewards-reservations") || "{}");
        for (const record of Object.values(store)) {
          assert.ok(record.anchorTx == null || record.anchorTx === c.old, JSON.stringify(record));
        }
      }
    });
  }

  it("rewards off: old records without a saved nonce get the unknown warning, and a transaction that lands while confirming is not repeated", async () => {
    const { f, a, c } = await stuck(false, { confirmed: 0 });
    const record = JSON.parse(f.localStorage.getItem(c.key));
    delete record.nonce;
    f.localStorage.setItem(c.key, JSON.stringify(record));
    const pending = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-pending") || "[]");
    for (const entry of pending) delete entry.nonce;
    f.localStorage.setItem("thyreos-abv-anchor-pending", JSON.stringify(pending));
    const marker = JSON.parse(f.localStorage.getItem("thyreos-abv-anchor-marker") || "null");
    if (marker) {
      delete marker.nonce;
      f.localStorage.setItem("thyreos-abv-anchor-marker", JSON.stringify(marker));
    }

    f.answer = false;
    await a.click();
    assert.deepEqual(f.prompts, [unknownQuestion(c.old)]);
    assert.equal(f.submits, 1);

    a.tab.confirm = () => {
      c.landedOnRead = 1;
      return true;
    };
    await a.click();
    assert.equal(f.submits, 1, a.text());
    assert.match(a.el("status").textContent, /already anchored/);
  });
});
