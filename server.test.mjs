import test from "node:test";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";
import contribute from "./index.server.ts";
import {
  MAX_TURN_KEY_LEN,
  suggestedRepliesSettings,
  suggestionsDismissRpc,
  SuggestionsStateSchema,
  suggestionsWatchSub,
} from "./shared/contracts.ts";
import {
  GENUI_COORDINATION_INSTRUCTION,
  PROMPT_TAG,
  SYSTEM_INSTRUCTION,
} from "./shared/extract.ts";
import {
  GENUI_BLOCK_KIND,
  GENUI_PLUGIN_ID,
  GENUI_PROMPT_MARKER,
  GENUI_RENDER_TOOL,
} from "./shared/genui.ts";

function createHarness(t, { initialEnabled = true, readSettings = null } = {}) {
  const hooks = new Map();
  const handlers = new Map();
  let settingsListener = null;
  let currentPrefs = suggestedRepliesSettings.schema.parse({
    enabled: initialEnabled,
    showStatusDot: true,
    genUiAutoYield: true,
    genUiFollowUpsFallback: true,
  });

  const server = {
    registerSettings() {
      return {
        async read() {
          if (readSettings) return readSettings();
          return { status: "ready", values: { ...currentPrefs } };
        },
        subscribe(fn) {
          settingsListener = fn;
          return () => {
            settingsListener = null;
          };
        },
      };
    },
    handle(contract, fn) {
      handlers.set(contract.name, fn);
      return () => handlers.delete(contract.name);
    },
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  };

  const cleanup = contribute(server);
  t.after(cleanup);

  return {
    watch: handlers.get(suggestionsWatchSub.name),
    dismiss: handlers.get(suggestionsDismissRpc.name),
    open(agentId, overrides) {
      return hooks.get("agent.open.before")({
        request: {
          agentId,
          purpose: "interactive",
          background: false,
          labels: {},
          capabilities: { appendSystemPrompt: true },
          appendSystemPrompt: [],
          ...overrides,
        },
      });
    },
    beginTurn(agentId, turnId = null, agentOverrides) {
      return hooks.get("agent.turn.before")({
        agent: { id: agentId, background: false, parentAgentId: null, ...agentOverrides },
        turnId,
      });
    },
    completeTurn(
      agentId,
      turnId,
      paseo,
      { outcome = { kind: "completed" }, agentOverrides } = {},
    ) {
      return hooks.get("agent.turn.after")(
        {
          agent: { id: agentId, background: false, parentAgentId: null, ...agentOverrides },
          turnId,
          outcome,
        },
        { paseo },
      );
    },
    close(agentId, agentOverrides) {
      return hooks.get("agent.close.after")({
        agent: { id: agentId, background: false, parentAgentId: null, ...agentOverrides },
      });
    },
    archive(agentId, archivedAt, agentOverrides) {
      return hooks.get("agent.archive.after")({
        agent: { id: agentId, background: false, parentAgentId: null, archivedAt, ...agentOverrides },
        archivedAt,
      });
    },
    setPreferences(patch) {
      currentPrefs = { ...currentPrefs, ...patch };
      settingsListener?.({ status: "ready", revision: "1", values: { ...currentPrefs } });
    },
    emitSettingsState(state) {
      settingsListener?.(state);
    },
  };
}

function createPaseo({ refresh, refetch }) {
  return { agents: { ref: () => ({ refresh, timeline: { refetch } }) } };
}

function assertSanitized(event) {
  assert.deepEqual(event.items, []);
  assert.equal(event.turnKey, "");
  assert.equal(event.attached, false);
}

function agentSnapshot(id, overrides = {}) {
  return {
    agent: {
      id,
      status: "idle",
      background: false,
      archivedAt: null,
      labels: {},
      ...overrides,
    },
  };
}

function replyTurn(
  turnId,
  replies,
  { user = "Hi", messageId, seqStart = 1, prefix = "Done." } = {},
) {
  const lines = Array.isArray(replies) ? replies : [replies];
  const text = `${prefix}\n\n\`\`\`next-replies\n${lines.join("\n")}\n\`\`\``;
  return [
    { turnId, seqEnd: seqStart, item: { type: "user_message", text: user } },
    {
      turnId,
      seqEnd: seqStart + 1,
      item: {
        type: "assistant_message",
        ...(messageId ? { messageId } : {}),
        text,
      },
    },
  ];
}

function createRecoveryFixture(t) {
  const harness = createHarness(t);
  const agentId = "recovery";
  const agent = { id: agentId, status: "idle", background: false, archivedAt: null };
  const events = [];
  const entries = [
    { turnId: "t1", item: { type: "user_message", text: "Review" } },
    { turnId: "t1", item: { type: "assistant_message", text: "```next-replies\nContinue\n```" } },
  ];
  const ref = {
    refresh: async () => ({ agent: { ...agent } }),
    timeline: { refetch: async () => ({ entries }) },
  };
  const paseo = { agents: { ref: () => ref } };
  const watch = async (push = (ev) => events.push(ev)) => {
    const unsub = await harness.watch({ agentId }, { paseo, push });
    t.after(unsub);
    return unsub;
  };
  const dismiss = (turnKey) => harness.dismiss({ agentId, turnKey }, { paseo });
  const close = () => {
    agent.status = "closed";
    return harness.close(agentId, agent);
  };
  const beginTurn = async () => {
    agent.status = "running";
    await harness.beginTurn(agentId, "t2", agent);
  };
  const finishTurn = async (user, assistant, outcome = { kind: "completed" }) => {
    entries.push(
      { turnId: "t2", item: { type: "user_message", text: user } },
      { turnId: "t2", item: { type: "assistant_message", text: assistant } },
    );
    agent.status = "idle";
    await harness.completeTurn(agentId, "t2", paseo, { outcome, agentOverrides: agent });
  };
  return { harness, events, ref, watch, dismiss, close, beginTurn, finishTurn };
}

function pauseAccessCheck(ref, skip = 0) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const refresh = ref.refresh;
  ref.refresh = async () => {
    if (skip > 0) {
      skip--;
      return refresh();
    }
    ref.refresh = refresh;
    started.resolve();
    await release.promise;
    return refresh();
  };
  return { started: started.promise, resume: release.resolve };
}

// =============================================================================
// 1. Turn & Lifecycle Races
// =============================================================================

test("in-flight timeline refetch does not overwrite a newer turn", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-turn-race";
  const events = [];
  const refetchStarted = Promise.withResolvers();
  const deferredFetch = Promise.withResolvers();
  let refetchCount = 0;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { status: "running" }),
    refetch() {
      refetchCount += 1;
      refetchStarted.resolve();
      return deferredFetch.promise;
    },
  });

  await harness.open(agentId);
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);

  const turnAfterPromise = harness.completeTurn(agentId, "turn-1", paseo);
  await refetchStarted.promise;
  assert.equal(refetchCount, 1);

  await harness.beginTurn(agentId, "turn-2");

  deferredFetch.resolve({ entries: replyTurn("turn-1", ["Old suggestion"], { seqStart: 9 }) });
  await turnAfterPromise;

  assert.deepEqual(events.at(-1).items, []);
});

test("pre-close in-flight refetch cannot overwrite a reopened session with the same agentId", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-reopen-race";
  const events = [];
  const firstStarted = Promise.withResolvers();
  const firstFetch = Promise.withResolvers();
  const secondFetch = Promise.withResolvers();
  let fetchIndex = 0;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { status: "running" }),
    refetch() {
      fetchIndex += 1;
      if (fetchIndex === 1) {
        firstStarted.resolve();
        return firstFetch.promise;
      }
      return secondFetch.promise;
    },
  });

  await harness.open(agentId);
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);

  const firstTurn = harness.completeTurn(agentId, "old-turn", paseo);
  await firstStarted.promise;

  await harness.close(agentId);
  await harness.open(agentId);

  const secondTurn = harness.completeTurn(agentId, "new-turn", paseo);
  secondFetch.resolve({ entries: replyTurn("new-turn", ["Fresh suggestion"], { seqStart: 19 }) });
  await secondTurn;

  firstFetch.resolve({
    entries: replyTurn("old-turn", ["Stale pre-close suggestion"], { seqStart: 9 }),
  });
  await firstTurn;

  assert.equal(fetchIndex, 2);
  assert.deepEqual(events.at(-1).items, ["Fresh suggestion"]);
});

test("dismissing a previous offer during a new turn does not cancel its refetch", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-dismiss-race";
  const events = [];
  const refetchStarted = Promise.withResolvers();
  const deferredFetch = Promise.withResolvers();
  let firstTurn = true;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { status: "running" }),
    refetch() {
      if (firstTurn) return Promise.resolve({ entries: replyTurn("turn-1", ["Previous option"]) });
      refetchStarted.resolve();
      return deferredFetch.promise;
    },
  });

  await harness.open(agentId);
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);

  await harness.completeTurn(agentId, "turn-1", paseo);
  const previous = events.at(-1);
  assert.deepEqual(previous.items, ["Previous option"]);
  firstTurn = false;
  await harness.beginTurn(agentId, "turn-2");
  assert.deepEqual(events.at(-1).items, []);

  const turn2 = harness.completeTurn(agentId, "turn-2", paseo);
  await refetchStarted.promise;

  assert.equal(await harness.dismiss({ agentId, turnKey: "unknown" }, { paseo }), false);
  assert.equal(await harness.dismiss({ agentId, turnKey: previous.turnKey }, { paseo }), true);

  deferredFetch.resolve({ entries: replyTurn("turn-2", ["Turn 2 option"], { seqStart: 24 }) });
  await turn2;

  assert.deepEqual(events.at(-1).items, ["Turn 2 option"]);
});

test("watch refresh racing with turn.before does not fetch stale idle suggestions", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-watch-race";
  const refreshStarted = Promise.withResolvers();
  const deferredRefresh = Promise.withResolvers();
  let refetchCalled = 0;

  const paseo = createPaseo({
    refresh() {
      refreshStarted.resolve();
      return deferredRefresh.promise;
    },
    async refetch() {
      refetchCalled += 1;
      return { entries: [] };
    },
  });

  const watchPromise = harness.watch({ agentId }, { paseo, push() {} });
  await refreshStarted.promise;

  await harness.beginTurn(agentId, "turn-new");

  deferredRefresh.resolve(agentSnapshot(agentId));
  const unsub = await watchPromise;
  t.after(unsub);
  await setImmediate();

  assert.equal(refetchCalled, 0);
});

test("new subscriber arriving during an in-flight turn.after does not cancel it even when refresh reports idle", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-watch-during-turn-after";
  const events = [];
  const refetchStarted = Promise.withResolvers();
  const deferredFetch = Promise.withResolvers();
  let refetchCount = 0;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch() {
      refetchCount += 1;
      if (refetchCount === 1) {
        refetchStarted.resolve();
        return deferredFetch.promise;
      }
      return Promise.resolve({ error: true });
    },
  });

  await harness.open(agentId);
  const turnAfter = harness.completeTurn(agentId, "turn-live", paseo);
  await refetchStarted.promise;

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);

  deferredFetch.resolve({ entries: replyTurn("turn-live", ["Continue"], { seqStart: 32 }) });
  await turnAfter;

  assert.equal(refetchCount, 1);
  assert.deepEqual(events.at(-1).items, ["Continue"]);
});

test("first watch refresh racing with close.after re-verifies and skips recovery unless closed", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-first-watch-close-race";
  const events = [];
  const refreshStarted = Promise.withResolvers();
  const deferredRefresh = Promise.withResolvers();
  let refreshCalls = 0;
  let refetchCalled = 0;

  const paseo = createPaseo({
    refresh() {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        refreshStarted.resolve();
        return deferredRefresh.promise;
      }
      return Promise.resolve(agentSnapshot(agentId));
    },
    async refetch() {
      refetchCalled += 1;
      return { entries: replyTurn("closed-turn", ["Zombie suggestion"], { seqStart: 4 }) };
    },
  });

  const watchPromise = harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await refreshStarted.promise;

  await harness.close(agentId);
  deferredRefresh.resolve(agentSnapshot(agentId));

  const unsub = await watchPromise;
  t.after(unsub);
  await setImmediate();

  assert.equal(refreshCalls, 2);
  assert.equal(refetchCalled, 0);
  assert.deepEqual(events.at(-1).items, []);
});

test("invalidated in-flight refresh does not block subsequent watch recovery after cancel or toggle", async (t) => {
  for (const mode of ["cancel", "toggle"]) {
    await t.test(mode, async (st) => {
      const harness = createHarness(st);
      const agentId = `agent-${mode}`;
      const firstFetch = Promise.withResolvers();
      const firstStarted = Promise.withResolvers();
      const secondDone = Promise.withResolvers();
      let refetchCalls = 0;

      const paseo = createPaseo({
        refresh: async () => agentSnapshot(agentId),
        refetch() {
          refetchCalls += 1;
          if (refetchCalls === 1) {
            firstStarted.resolve();
            return firstFetch.promise;
          }
          secondDone.resolve();
          return Promise.resolve({
            entries: replyTurn("t-recover", ["Recovered option"], { seqStart: 98 }),
          });
        },
      });

      const unsub1 = await harness.watch({ agentId }, { paseo, push() {} });
      await firstStarted.promise;
      unsub1();

      if (mode === "cancel") {
        await harness.beginTurn(agentId, "t-cancel");
        await harness.completeTurn(agentId, "t-cancel", paseo, {
          outcome: { kind: "canceled", reason: "user" },
        });
      } else {
        harness.setPreferences({ enabled: false });
        harness.setPreferences({ enabled: true });
      }

      const events = [];
      const unsub2 = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
      st.after(unsub2);
      await secondDone.promise;
      await setImmediate();
      assert.deepEqual(events.at(-1).items, ["Recovered option"]);

      firstFetch.resolve({ entries: replyTurn("old", ["Stale option"]) });
      await setImmediate();
      assert.equal(refetchCalls, 2);
      assert.deepEqual(events.at(-1).items, ["Recovered option"]);
    });
  }
});

test("runtime cleanup during the initial push still recovers suggestions", async (t) => {
  const { events, watch, close } = createRecoveryFixture(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const watching = watch(async (ev) => {
    events.push(ev);
    if (events.length === 1) {
      started.resolve();
      await release.promise;
    }
  });
  await started.promise;
  const closing = close();
  release.resolve();
  await Promise.all([watching, closing]);
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Continue"]);
  assert.equal(events.at(-1).attached, true);
});

test("runtime cleanup during preference verification restarts recovery", async (t) => {
  const { harness, events, ref, watch, close } = createRecoveryFixture(t);
  await watch();
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Continue"]);
  // Settings broadcast verifies the viewer first; pause the subsequent recovery access check.
  const recovery = pauseAccessCheck(ref, 1);
  harness.setPreferences({ genUiAutoYield: false });
  await recovery.started;
  await close();
  recovery.resume();
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Continue"]);
  assert.equal(events.at(-1).attached, true);
});

test("runtime cleanup leaves a canceled turn's partial suggestions hidden", async (t) => {
  const { events, watch, beginTurn, finishTurn, close } = createRecoveryFixture(t);
  await watch();
  await setImmediate();
  await beginTurn();
  await finishTurn("Continue", "```next-replies\nPartial\n```", {
    kind: "canceled",
    reason: "user",
  });
  await close();
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, true);
});

test("runtime cleanup retries interrupted history reads and rechecks each viewer", async (t) => {
  const harness = createHarness(t);
  const agentId = "closed-mid-read";
  const agent = { id: agentId, status: "idle", background: false };
  const pending = Promise.withResolvers();
  const viewers = [
    { allowed: true, events: [] },
    { allowed: true, events: [] },
  ];
  let reads = 0;

  for (const viewer of viewers) {
    const paseo = createPaseo({
      refresh: async () => ({ agent: viewer.allowed ? { ...agent } : null }),
      async refetch() {
        reads++;
        return reads === 1 ? pending.promise : { entries: replyTurn("t1", ["Continue"]) };
      },
    });
    const unsubscribe = await harness.watch(
      { agentId },
      { paseo, push: (ev) => viewer.events.push(ev) },
    );
    t.after(unsubscribe);
  }

  assert.equal(reads, 1);
  agent.status = "closed";
  await harness.close(agentId, agent);
  assert.equal(reads, 2);
  pending.resolve({ entries: replyTurn("t1", ["Stale"]) });
  await setImmediate();

  for (const { events } of viewers) {
    assert.deepEqual(events.at(-1).items, ["Continue"]);
    assert.equal(events.at(-1).attached, true);
  }

  viewers[0].allowed = false;
  await harness.close(agentId, agent);
  assertSanitized(viewers[0].events.at(-1));
  assert.deepEqual(viewers[1].events.at(-1).items, ["Continue"]);
  assert.equal(viewers[1].events.at(-1).attached, true);
  assert.equal(reads, 2);
});

test("idle runtime cleanup retains suggestions and invalidates pre-close broadcasts across turns", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-idle-cleanup-seq";
  const events = [];
  const staleBroadcastStarted = Promise.withResolvers();
  const staleBroadcast = Promise.withResolvers();
  let interceptFirstBroadcast = false;
  let status = "idle";

  const paseo = createPaseo({
    refresh() {
      if (interceptFirstBroadcast) {
        interceptFirstBroadcast = false;
        staleBroadcastStarted.resolve();
        return staleBroadcast.promise;
      }
      return Promise.resolve(agentSnapshot(agentId, { status }));
    },
    refetch: async () => ({
      entries: replyTurn("t1", ["Old session"], { messageId: "msg-old" }),
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Old session"]);

  interceptFirstBroadcast = true;
  harness.setPreferences({ showStatusDot: false });
  await staleBroadcastStarted.promise;

  status = "closed";
  await harness.close(agentId);
  assert.deepEqual(events.at(-1).items, ["Old session"]);
  assert.equal(events.at(-1).attached, true);
  assert.equal(events.at(-1).showStatusDot, false);

  status = "running";
  await harness.beginTurn(agentId, "t2");
  assert.deepEqual(events.at(-1).items, []);

  staleBroadcast.resolve(agentSnapshot(agentId));
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);
});

// =============================================================================
// 2. Dismissal & Persistence
// =============================================================================

test("dismissed suggestions stay dismissed across resubscribe even without messageId", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-dismiss-persist";
  const timelineEntries = [
    { turnId: "turn-abc", seqEnd: 42, item: { type: "assistant_message", text: "```next-replies\nRun check\n```" } },
  ];

  let reads = 0;
  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    async refetch() {
      reads++;
      return { entries: timelineEntries };
    },
  });

  await harness.open(agentId);
  await harness.completeTurn(agentId, "turn-abc", paseo);
  const firstEvents = [];
  const unsub1 = await harness.watch({ agentId }, { paseo, push: (ev) => firstEvents.push(ev) });

  const loaded = firstEvents.at(-1);
  assert.deepEqual(loaded.items, ["Run check"]);
  assert.equal(loaded.turnKey, "turn-abc");

  assert.equal(await harness.dismiss({ agentId, turnKey: loaded.turnKey }, { paseo }), true);
  unsub1();

  const secondEvents = [];
  const unsub2 = await harness.watch({ agentId }, { paseo, push: (ev) => secondEvents.push(ev) });
  t.after(unsub2);
  await setImmediate();

  assert.equal(reads, 2);
  assert.equal(secondEvents.at(-1).attached, true);
  assert.ok(secondEvents.every((ev) => ev.items.length === 0 && ev.turnKey === ""));
});

test("closed sessions recover the latest replies and indicator, respect dismissal and archive", async (t) => {
  const harness = createHarness(t);
  const agentId = "closed-history";
  const agent = { id: agentId, status: "closed", archivedAt: null, background: false };
  const entries = replyTurn("t1", ["Run tests", "Show diff"], { user: "Review" });
  let reads = 0;

  const paseo = createPaseo({
    refresh: async () => ({ agent: { ...agent } }),
    async refetch() {
      reads++;
      return { entries };
    },
  });

  const events = [];
  const watch = async () => {
    const unsubscribe = await harness.watch(
      { agentId },
      { paseo, push: (event) => events.push(event) },
    );
    await setImmediate();
    return unsubscribe;
  };

  const unsubscribe = await watch();
  assert.deepEqual(events.at(-1).items, ["Run tests", "Show diff"]);
  assert.equal(events.at(-1).attached, true);

  harness.setPreferences({ enabled: false });
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, false);
  harness.setPreferences({ enabled: true });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Run tests", "Show diff"]);

  assert.equal(await harness.dismiss({ agentId, turnKey: "t1" }, { paseo }), true);
  unsubscribe();
  await harness.close(agentId, agent);
  assert.equal(await harness.dismiss({ agentId, turnKey: "older" }, { paseo }), false);

  const afterDismiss = events.length;
  const stop = await watch();
  const postDismissEvents = events.slice(afterDismiss);
  assert.ok(postDismissEvents.length > 0);
  assert.ok(postDismissEvents.every((ev) => ev.items.length === 0));
  assert.equal(events.at(-1).attached, true);

  agent.archivedAt = "2027-01-02T00:00:00Z";
  await harness.archive(agentId, agent.archivedAt, agent);
  await harness.close(agentId, agent);
  stop();
  const readsBeforeArchiveWatch = reads;
  const stopArchived = await watch();
  assert.equal(reads, readsBeforeArchiveWatch);
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, false);
  stopArchived();

  agent.archivedAt = null;
  const stopRestored = await watch();
  t.after(stopRestored);
  assert.deepEqual(events.at(-1).items, ["Run tests", "Show diff"]);
  assert.equal(events.at(-1).attached, true);
});

test("dismissal survives a preference refresh while access is being verified", async (t) => {
  const { harness, events, ref, watch, dismiss } = createRecoveryFixture(t);
  await watch();
  await setImmediate();
  const check = pauseAccessCheck(ref);
  const pending = dismiss("t1");
  await check.started;
  const reload = Promise.withResolvers();
  const reloadStarted = Promise.withResolvers();
  const refetch = ref.timeline.refetch;
  ref.timeline.refetch = async () => {
    reloadStarted.resolve();
    await reload.promise;
    return refetch();
  };
  harness.setPreferences({ genUiAutoYield: false });
  await reloadStarted.promise;
  check.resume();
  const accepted = await pending;
  reload.resolve();
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(accepted, true);
});

test("dismissal survives the start of a GenUI repair during access verification", async (t) => {
  const { events, ref, watch, dismiss, beginTurn, finishTurn } = createRecoveryFixture(t);
  await watch();
  await setImmediate();
  const check = pauseAccessCheck(ref);
  const pending = dismiss("t1");
  await check.started;
  await beginTurn();
  check.resume();
  const accepted = await pending;
  await finishTurn("[genui] Fix block 1", '```ui\nCard("Fixed", [Text("OK")])\n```');
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(accepted, true);
});

test("late dismissal cannot overwrite a newer dismissal", async (t) => {
  const { events, ref, watch, dismiss, beginTurn, finishTurn } = createRecoveryFixture(t);
  await watch();
  await setImmediate();
  const check = pauseAccessCheck(ref);
  const pending = dismiss("t1");
  await check.started;
  await beginTurn();
  await finishTurn("Continue", "```next-replies\nFresh\n```");
  assert.equal(await dismiss("t2"), true);
  check.resume();
  assert.equal(await pending, false);
  await watch();
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);
});

test("closed history can restore the indicator without reusing an earlier turn's replies", async (t) => {
  const harness = createHarness(t);
  const agentId = "closed-newer-turn";
  const events = [];
  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { status: "closed" }),
    refetch: async () => ({
      entries: [
        {
          turnId: "t1",
          item: { type: "assistant_message", text: "```next-replies\nOld reply\n```" },
        },
        { turnId: "t2", item: { type: "user_message", text: "Thanks" } },
        { turnId: "t2", item: { type: "assistant_message", text: "OK" } },
      ],
    }),
  });
  const stop = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(stop);
  await setImmediate();

  assert.ok(events.length > 0);
  assert.ok(events.every((ev) => ev.items.length === 0));
  assert.equal(events.at(-1).attached, true);
});

test("bounded turn keys distinguish long message IDs sharing a prefix and reject empty dismissals", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-turnkey-contract";
  const events = [];
  const prefix = "x".repeat(MAX_TURN_KEY_LEN);
  let messageId = `${prefix}A`;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => ({
      entries: replyTurn("t1", ["Next step"], { user: "Go", messageId }),
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();

  const latest = events.at(-1);
  assert.ok(latest.turnKey.length > 0 && latest.turnKey.length <= MAX_TURN_KEY_LEN);
  assert.equal(SuggestionsStateSchema.safeParse(latest).success, true);
  assert.equal(
    suggestionsDismissRpc.input.safeParse({ agentId, turnKey: latest.turnKey }).success,
    true,
  );
  assert.equal(
    suggestionsDismissRpc.input.safeParse({ agentId, turnKey: "" }).success,
    false,
  );

  assert.equal(await harness.dismiss({ agentId, turnKey: "" }, { paseo }), false);
  assert.deepEqual(events.at(-1).items, ["Next step"]);

  assert.equal(await harness.dismiss({ agentId, turnKey: latest.turnKey }, { paseo }), true);
  assert.deepEqual(events.at(-1).items, []);

  messageId = `${prefix}B`;
  await harness.completeTurn(agentId, "t1", paseo);
  assert.deepEqual(events.at(-1).items, ["Next step"]);
  assert.notEqual(events.at(-1).turnKey, latest.turnKey);
});

// =============================================================================
// 3. Watch Revalidation & Access Control
// =============================================================================

for (const revoked of [false, true]) {
  test(`turn completed during watch revalidation, access ${revoked ? "revoked" : "retained"}`, async (t) => {
    const { events, ref, watch, close, beginTurn, finishTurn } = createRecoveryFixture(t);
    const first = pauseAccessCheck(ref);
    const watching = watch();
    await first.started;
    await close();
    const second = pauseAccessCheck(ref);
    first.resume();
    await second.started;
    await beginTurn();
    await finishTurn("Continue", "```next-replies\nFresh\n```");
    if (revoked) ref.refresh = async () => null;
    second.resume();
    if (revoked) {
      await assert.rejects(watching, /Agent not accessible/);
      assert.deepEqual(events, []);
    } else {
      await watching;
      assert.deepEqual(events.at(-1).items, ["Fresh"]);
      assert.equal(events.at(-1).turnKey, "t2");
    }
  });
}

test("a close during initial access verification recovers only from a fresh closed snapshot", async (t) => {
  const harness = createHarness(t);
  const agentId = "closing-during-watch";
  const started = Promise.withResolvers();
  const first = Promise.withResolvers();
  let checks = 0;

  const paseo = createPaseo({
    async refresh() {
      checks++;
      if (checks === 1) {
        started.resolve();
        return first.promise;
      }
      return agentSnapshot(agentId, { status: "closed" });
    },
    refetch: async () => ({
      entries: [
        { turnId: "t1", item: { type: "assistant_message", text: "```next-replies\nResume\n```" } },
      ],
    }),
  });

  const events = [];
  const watching = harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await started.promise;
  await harness.close(agentId);
  first.resolve(agentSnapshot(agentId));

  const stop = await watching;
  t.after(stop);
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Resume"]);
  assert.equal(events.at(-1).attached, true);
});

test("watch and dismiss require workspace read permission", () => {
  assert.deepEqual(suggestionsWatchSub.permissions, ["workspace.read"]);
  assert.deepEqual(suggestionsDismissRpc.permissions, ["workspace.read"]);
});

test("skips paseo-bots delegated sessions across open, turn.after, and watch", async (t) => {
  const harness = createHarness(t);
  const agentId = "bot-delegated-1";
  let refetchCalled = 0;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { labels: { "paseo-bots.asked-by": "bot-leader" } }),
    async refetch() {
      refetchCalled += 1;
      return { entries: replyTurn("t1", ["Should not appear"]) };
    },
  });

  const openRes = await harness.open(agentId, { labels: { "paseo-bots.asked-by": "bot-leader" } });
  assert.equal(openRes, undefined);

  await harness.completeTurn(agentId, "t1", paseo);

  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();

  assert.equal(refetchCalled, 0);
  assert.equal(events.at(-1).attached, false);
  assert.deepEqual(events.at(-1).items, []);
});

test("watch and dismiss verify caller visibility before returning or mutating cached state", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-scoped";
  const authorizedEvents = [];
  const unauthorizedEvents = [];

  const authorizedPaseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => ({
      entries: replyTurn("t1", ["Confidential next step"], { messageId: "msg-secret" }),
    }),
  });

  let unauthorizedRefreshCalls = 0;
  let unauthorizedReads = 0;
  const unauthorizedPaseo = createPaseo({
    refresh: async () => {
      unauthorizedRefreshCalls += 1;
      throw new Error("forbidden");
    },
    refetch: async () => {
      unauthorizedReads++;
      return { entries: [] };
    },
  });

  await harness.completeTurn(agentId, "t1", authorizedPaseo);

  await assert.rejects(
    () =>
      harness.watch(
        { agentId },
        { paseo: unauthorizedPaseo, push: (ev) => unauthorizedEvents.push(ev) },
      ),
    /Agent not accessible/,
  );
  assert.equal(unauthorizedRefreshCalls, 1);
  assert.equal(unauthorizedEvents.length, 0);

  assert.equal(
    await harness.dismiss({ agentId, turnKey: "msg-secret" }, { paseo: unauthorizedPaseo }),
    false,
  );
  assert.equal(unauthorizedRefreshCalls, 2);
  assert.equal(unauthorizedReads, 0);

  const unsub = await harness.watch(
    { agentId },
    { paseo: authorizedPaseo, push: (ev) => authorizedEvents.push(ev) },
  );
  t.after(unsub);
  assert.deepEqual(authorizedEvents.at(-1).items, ["Confidential next step"]);
});

test("failed initial push cleans up subscriber and multi-client unsubscribe falls back to remaining caller", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-sub-cleanup";
  const makePaseo = (onRefresh) =>
    createPaseo({
      refresh: async () => {
        onRefresh?.();
        return agentSnapshot(agentId);
      },
      refetch: async () => ({ entries: [] }),
    });

  const transportError = new Error("transport closed");
  let failedPushCalls = 0;
  await assert.rejects(
    () =>
      harness.watch(
        { agentId },
        {
          paseo: makePaseo(),
          push() {
            failedPushCalls += 1;
            throw transportError;
          },
        },
      ),
    (error) => error === transportError,
  );
  assert.equal(failedPushCalls, 1);

  harness.setPreferences({ showStatusDot: false });
  assert.equal(failedPushCalls, 1);

  let client1Refreshes = 0;
  let client2Refreshes = 0;
  const unsub1 = await harness.watch(
    { agentId },
    { paseo: makePaseo(() => { client1Refreshes += 1; }), push() {} },
  );
  t.after(unsub1);
  const unsub2 = await harness.watch(
    { agentId },
    { paseo: makePaseo(() => { client2Refreshes += 1; }), push() {} },
  );
  assert.equal(client1Refreshes, 1);
  assert.equal(client2Refreshes, 1);

  unsub2();
  harness.setPreferences({ genUiAutoYield: false });
  await setImmediate();
  assert.equal(client1Refreshes, 2);
  assert.equal(client2Refreshes, 1);
});

test("established subscription stops receiving suggestions once caller loses access, and stale broadcasts cannot overwrite newer clears", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-revoked-sub";
  const eventsA = [];
  const eventsB = [];
  let allowA = true;
  const delayedVerifyB = Promise.withResolvers();
  const verifyStartedB = Promise.withResolvers();
  let delayNextB = false;

  const makePaseo = (isAllowed, onVerify) =>
    createPaseo({
      async refresh() {
        if (onVerify) await onVerify();
        if (!isAllowed()) throw new Error("forbidden");
        return agentSnapshot(agentId, { status: "running" });
      },
      refetch: async () => ({
        entries: replyTurn("t1", ["Confidential next"], { messageId: "msg-revoked-1" }),
      }),
    });

  const paseoA = makePaseo(() => allowA);
  const paseoB = makePaseo(
    () => true,
    async () => {
      if (delayNextB) {
        delayNextB = false;
        verifyStartedB.resolve();
        await delayedVerifyB.promise;
      }
    },
  );

  const unsubA = await harness.watch({ agentId }, { paseo: paseoA, push: (ev) => eventsA.push(ev) });
  const unsubB = await harness.watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });
  t.after(() => {
    unsubA();
    unsubB();
  });

  allowA = false;
  await harness.completeTurn(agentId, "t1", paseoB);

  assert.deepEqual(
    eventsA.map((e) => e.items),
    [[]],
  );
  assert.deepEqual(eventsB.at(-1).items, ["Confidential next"]);

  // Stale async broadcast verification cannot overwrite a subsequent turn.before clear.
  delayNextB = true;
  const turnAfterPromise = harness.completeTurn(
    agentId,
    "t2",
    createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async () => ({
        entries: replyTurn("t2", ["Stale broadcast"], {
          user: "Second",
          messageId: "msg-revoked-2",
          seqStart: 3,
        }),
      }),
    }),
  );
  await verifyStartedB.promise;
  await harness.beginTurn(agentId);
  delayedVerifyB.resolve();
  await turnAfterPromise;
  assert.deepEqual(eventsB.at(-1).items, []);
});

test("newly excluded agent receives empty payload on first watch and clears stale cached suggestions", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-excluded-first-watch";
  let isBackground = false;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { background: isBackground }),
    refetch: async () => ({
      entries: replyTurn("t1", ["Cached item"], { messageId: "msg-cached" }),
    }),
  });

  await harness.completeTurn(agentId, "t1", paseo);

  isBackground = true;
  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();

  assert.equal(events.length, 1);
  assertSanitized(events[0]);
  // Stale cache must also be cleared so even a dismiss against the old turnKey fails.
  isBackground = false;
  assert.equal(await harness.dismiss({ agentId, turnKey: "msg-cached" }, { paseo }), false);
});

test("stale first watch verification after close/reopen re-checks access and ineligible snapshot never leaks cached items", async (t) => {
  await t.test("re-checks revoked caller after close and reopen", async (st) => {
    const harness = createHarness(st);
    const agentId = "agent-reopen-revoked";
    const oldRefreshStarted = Promise.withResolvers();
    const oldFirstRefresh = Promise.withResolvers();
    let oldRefreshCalls = 0;

    const oldCallerPaseo = createPaseo({
      refresh() {
        oldRefreshCalls += 1;
        if (oldRefreshCalls === 1) {
          oldRefreshStarted.resolve();
          return oldFirstRefresh.promise;
        }
        return Promise.reject(new Error("forbidden"));
      },
      refetch: async () => ({ entries: [] }),
    });

    const newSessionPaseo = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async () => ({
        entries: replyTurn("t-new", ["Private"], { user: "Secret", messageId: "msg-private" }),
      }),
    });

    const oldEvents = [];
    const oldWatch = harness.watch(
      { agentId },
      { paseo: oldCallerPaseo, push: (ev) => oldEvents.push(ev) },
    );
    await oldRefreshStarted.promise;

    await harness.close(agentId);
    await harness.completeTurn(agentId, "t-new", newSessionPaseo);

    oldFirstRefresh.resolve(agentSnapshot(agentId));
    await assert.rejects(() => oldWatch, /Agent not accessible/);
    assert.equal(oldRefreshCalls, 2);
    assert.equal(oldEvents.length, 0);
  });

  await t.test("delayed ineligible snapshot never leaks cached items", async (st) => {
    const harness = createHarness(st);
    const agentId = "agent-reopen-bg";
    const bgRefreshStarted = Promise.withResolvers();
    const bgRefresh = Promise.withResolvers();
    const bgPaseo = createPaseo({
      refresh() {
        bgRefreshStarted.resolve();
        return bgRefresh.promise;
      },
      refetch: async () => ({ entries: [] }),
    });
    const normalPaseo = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async () => ({
        entries: replyTurn("t1", ["Private"], { messageId: "msg-priv2" }),
      }),
    });

    const bgEvents = [];
    const bgWatch = harness.watch({ agentId }, { paseo: bgPaseo, push: (ev) => bgEvents.push(ev) });
    await bgRefreshStarted.promise;

    await harness.completeTurn(agentId, "t1", normalPaseo);

    bgRefresh.resolve(agentSnapshot(agentId, { background: true }));
    const unsubBg = await bgWatch;
    st.after(unsubBg);
    assertSanitized(bgEvents[0]);
  });
});

test("revoked subscriber never receives attached: true via interleaved preference broadcast", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-attached-leak";
  const events = [];
  let allow = true;
  const openVerifyStarted = Promise.withResolvers();
  const openVerify = Promise.withResolvers();
  let callCount = 0;

  const paseo = createPaseo({
    refresh() {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(agentSnapshot(agentId, { status: "running" }));
      if (callCount === 2) {
        openVerifyStarted.resolve();
        return openVerify.promise;
      }
      if (!allow) return Promise.reject(new Error("forbidden"));
      return Promise.resolve(agentSnapshot(agentId, { status: "running" }));
    },
    refetch: async () => ({ entries: [] }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  assert.equal(events.at(-1).attached, false);

  allow = false;
  await harness.open(agentId);
  await openVerifyStarted.promise;

  harness.setPreferences({ showStatusDot: false });
  openVerify.resolve(null);
  await setImmediate();

  assert.equal(events.some((ev) => ev.attached === true), false);
});

test("stale broadcast verification failure cannot prune a re-validated subscriber, and explicit revoke clears client UI", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-stale-prune";
  const events = [];
  const firstPrefVerifyStarted = Promise.withResolvers();
  const firstPrefVerify = Promise.withResolvers();
  let mode = "ok";
  let interceptFirstPref = false;

  const paseo = createPaseo({
    refresh() {
      if (interceptFirstPref) {
        interceptFirstPref = false;
        firstPrefVerifyStarted.resolve();
        return firstPrefVerify.promise;
      }
      if (mode === "denied") return Promise.reject(new Error("forbidden"));
      if (mode === "transient") return Promise.reject(new Error("network timeout"));
      return Promise.resolve(agentSnapshot(agentId));
    },
    refetch: async () => ({
      entries: replyTurn("t1", ["Private"], { messageId: "msg-stale-prune" }),
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  // Broadcast #1 hangs, Broadcast #2 succeeds, Broadcast #1 later fails -> must not prune.
  interceptFirstPref = true;
  harness.setPreferences({ showStatusDot: false });
  await firstPrefVerifyStarted.promise;

  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, ["Private"]);

  firstPrefVerify.resolve(null);
  await setImmediate();

  await harness.beginTurn(agentId);
  assert.deepEqual(events.at(-1).items, []);

  // Transient error blocks delivery without pruning; explicit denial clears UI and prunes.
  await harness.completeTurn(agentId, "t1", paseo);
  assert.deepEqual(events.at(-1).items, ["Private"]);

  mode = "transient";
  const countBeforeTransient = events.length;
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.equal(events.length, countBeforeTransient);

  mode = "ok";
  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.length, countBeforeTransient + 1);
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, ["Private"]);

  mode = "denied";
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assertSanitized(events.at(-1));

  const countAfterRevoke = events.length;
  mode = "ok";
  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.length, countAfterRevoke);
});

test("broadcast clears suggestions when the agent becomes background", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-bg-transition";
  const events = [];
  let isBackground = false;

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { background: isBackground }),
    refetch: async () => ({
      entries: replyTurn("t1", ["Private"], { messageId: "msg-bg-trans" }),
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  isBackground = true;
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assertSanitized(events.at(-1));
  assert.equal(events.at(-1).showStatusDot, false);
});

test("revoking access while sensitive initial push is in flight queues a sanitized clear strictly after it", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-inflight-revoke";
  const events = [];
  const initialPushStarted = Promise.withResolvers();
  const initialPushRelease = Promise.withResolvers();
  let allow = true;

  const paseo = createPaseo({
    async refresh() {
      if (!allow) throw new Error("forbidden");
      return agentSnapshot(agentId);
    },
    refetch: async () => ({
      entries: replyTurn("t1", ["Private"], { messageId: "msg-inflight" }),
    }),
  });

  await harness.completeTurn(agentId, "t1", paseo);

  let firstPush = true;
  const watchPromise = harness.watch(
    { agentId },
    {
      paseo,
      async push(ev) {
        if (firstPush) {
          firstPush = false;
          initialPushStarted.resolve();
          await initialPushRelease.promise;
        }
        events.push(ev);
      },
    },
  );
  await initialPushStarted.promise;

  allow = false;
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();

  initialPushRelease.resolve();
  const unsub = await watchPromise;
  t.after(unsub);
  await setImmediate();

  assert.equal(events.length, 2);
  assert.deepEqual(events[0].items, ["Private"]);
  assertSanitized(events[1]);
});

test("stale denial from preference recovery cannot prune a subscriber re-validated by a newer broadcast", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-stale-pref-denial";
  const events = [];
  const recoveryStarted = Promise.withResolvers();
  const recovery = Promise.withResolvers();
  let pauseRecovery = false;
  const paseo = createPaseo({
    async refresh() {
      if (pauseRecovery) {
        pauseRecovery = false;
        recoveryStarted.resolve();
        return recovery.promise;
      }
      return agentSnapshot(agentId, { status: "running" });
    },
    refetch: async () => ({ entries: [] }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  assertSanitized(events.at(-1));

  // With no attachment or cached items, the settings broadcast needs no access check.
  pauseRecovery = true;
  harness.setPreferences({ genUiAutoYield: false });
  await recoveryStarted.promise;

  await harness.open(agentId);
  await setImmediate();
  assert.equal(events.at(-1).attached, true);

  recovery.resolve(null);
  await setImmediate();
  assert.equal(events.at(-1).attached, true);

  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, false);
  assert.equal(events.at(-1).attached, true);
});

test("transient verification error during turn.before still clears prior-turn suggestions and preserves subscription", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-transient-clear";
  const events = [];
  let failTransient = false;
  let turnEntries = replyTurn("t1", ["Private"], { user: "First", messageId: "msg-t1" });

  const paseo = createPaseo({
    async refresh() {
      if (failTransient) throw new Error("network timeout");
      return agentSnapshot(agentId);
    },
    refetch: async () => ({ entries: turnEntries }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  failTransient = true;
  await harness.beginTurn(agentId);
  assertSanitized(events.at(-1));

  failTransient = false;
  turnEntries = [
    { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Second" } },
    { turnId: "t2", seqEnd: 4, item: { type: "assistant_message", messageId: "msg-t2", text: "Just ok." } },
  ];
  await harness.completeTurn(agentId, "t2", paseo);
  assert.deepEqual(events.at(-1).items, []);

  turnEntries = replyTurn("t3", ["Fresh turn 3"], {
    user: "Third",
    messageId: "msg-t3",
    seqStart: 5,
  });
  await harness.completeTurn(agentId, "t3", paseo);
  assert.deepEqual(events.at(-1).items, ["Fresh turn 3"]);
});

// =============================================================================
// 4. GenUI Coordination, Repair, Fallback & Pagination
// =============================================================================

test("agent.open.before injects instruction for interactive capable sessions and adds GenUI coordination only when active", async (t) => {
  const harness = createHarness(t);

  const plainRes = await harness.open("agent-plain", { tools: [] });
  assert.deepEqual(plainRes.appendSystemPrompt, [SYSTEM_INSTRUCTION]);

  const toolRes = await harness.open("agent-genui-tool", { tools: [{ name: GENUI_RENDER_TOOL }] });
  assert.deepEqual(toolRes.appendSystemPrompt, [
    `${SYSTEM_INSTRUCTION}\n${GENUI_COORDINATION_INSTRUCTION}`,
  ]);

  const promptRes = await harness.open("agent-genui-prompt", {
    appendSystemPrompt: [`${GENUI_PROMPT_MARKER}\n# Inline UI`],
    tools: [],
  });
  assert.deepEqual(promptRes.appendSystemPrompt, [
    `${GENUI_PROMPT_MARKER}\n# Inline UI`,
    `${SYSTEM_INSTRUCTION}\n${GENUI_COORDINATION_INSTRUCTION}`,
  ]);

  // Idempotent when instruction tag is already present; skipped when non-interactive or unsupported.
  assert.equal(
    await harness.open("agent-already-injected", { appendSystemPrompt: [`${PROMPT_TAG}\nexisting`] }),
    undefined,
  );
  assert.equal(await harness.open("agent-non-interactive", { purpose: "history" }), undefined);
  assert.equal(
    await harness.open("agent-no-cap", { capabilities: { appendSystemPrompt: false } }),
    undefined,
  );
});

test("yields suggestions on interactive ui fence or render_ui genui-block, keeps them on display-only ui", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-genui-yield";
  const events = [];
  let entries = [];

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId, { status: "running" }),
    refetch: async () => ({ entries }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);

  // 1. Display-only UI mentioning interactive component names in copy -> keep suggestions.
  entries = [
    { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Compare options" } },
    {
      turnId: "t1",
      seqEnd: 2,
      item: {
        type: "assistant_message",
        text: [
          "Summary.",
          "",
          "```ui",
          'Card("Overview", [Table(["Feature"], [["Form / Plan / Decision"]])])',
          "```",
          "",
          "```next-replies",
          "Implement plan",
          "Show diff",
          "```",
        ].join("\n"),
      },
    },
  ];
  await harness.completeTurn(agentId, "t1", paseo);
  assert.deepEqual(events.at(-1).items, ["Implement plan", "Show diff"]);
  assert.equal(events.at(-1).attached, true);

  // 2. Interactive Form card -> yield suggestions.
  entries = [
    ...entries,
    { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Configure" } },
    {
      turnId: "t2",
      seqEnd: 4,
      item: {
        type: "assistant_message",
        text: [
          "Choose settings.",
          "",
          "```ui",
          'Card("Setup", [Form([Input($name, label: "Name")], submit: "Apply")])',
          "```",
          "",
          "```next-replies",
          "Should be hidden",
          "```",
        ].join("\n"),
      },
    },
  ];
  await harness.completeTurn(agentId, "t2", paseo);
  assert.deepEqual(events.at(-1).items, []);

  // 3. Interactive card emitted via render_ui plugin timeline entry -> yield suggestions.
  const user = { turnId: "t3", seqEnd: 5, item: { type: "user_message", text: "Draft plan" } };
  const assistant = {
    turnId: "t3",
    seqEnd: 7,
    item: { type: "assistant_message", text: "Ready.\n\n```next-replies\nAlso hidden\n```" },
  };
  entries = [user, assistant];
  await harness.completeTurn(agentId, "t3", paseo);
  assert.deepEqual(events.at(-1).items, ["Also hidden"]);
  const plan = {
    turnId: "t3",
    seqEnd: 6,
    item: {
      type: "plugin",
      pluginId: GENUI_PLUGIN_ID,
      kind: GENUI_BLOCK_KIND,
      data: { language: "ui", code: 'Card("Plan", [Plan([{title: "Step 1"}])])' },
    },
  };
  entries = [user, plan, assistant];
  await harness.completeTurn(agentId, "t3", paseo);
  assert.deepEqual(events.at(-1).items, []);
});

test("preserves previous turn suggestions across [genui] autoRepair unless repaired UI is interactive", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-genui-repair";
  const events = [];
  let entries = [];

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => ({ entries }),
  });

  await harness.open(agentId, { tools: [{ name: GENUI_RENDER_TOOL }] });
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  entries = [
    { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Show status" } },
    {
      turnId: "t1",
      seqEnd: 2,
      item: {
        type: "assistant_message",
        messageId: "msg-orig",
        text: [
          "Here is the status.",
          "",
          "```ui",
          'Card("Broken", [Form(',
          "```",
          "",
          "```next-replies",
          "Check logs",
          "Run tests",
          "```",
        ].join("\n"),
      },
    },
    {
      turnId: "t2",
      seqEnd: 3,
      item: {
        type: "user_message",
        text: "[genui] Your last reply has ```ui blocks the user sees as errors:",
      },
    },
    {
      turnId: "t2",
      seqEnd: 4,
      item: {
        type: "assistant_message",
        messageId: "msg-repair",
        text: '```ui\nCard("Fixed", [Metric("A", "100%")])\n```',
      },
    },
  ];

  await harness.beginTurn(agentId, "t2");
  await harness.completeTurn(agentId, "t2", paseo);

  assert.deepEqual(events.at(-1).items, ["Check logs", "Run tests"]);
  assert.equal(events.at(-1).turnKey, "msg-orig");

  assert.equal(await harness.dismiss({ agentId, turnKey: "msg-orig" }, { paseo }), true);
  unsub();

  const eventsAfterResub = [];
  const unsub2 = await harness.watch(
    { agentId },
    { paseo, push: (ev) => eventsAfterResub.push(ev) },
  );
  t.after(unsub2);
  await setImmediate();
  assert.deepEqual(eventsAfterResub.at(-1).items, []);

  // If the repaired ui block turns out to be interactive, yield instead of restoring old suggestions.
  const events3 = [];
  const interactiveRepairId = "agent-genui-repair-interactive";
  const unsub3 = await harness.watch(
    { agentId: interactiveRepairId },
    {
      paseo: createPaseo({
        refresh: async () => agentSnapshot(interactiveRepairId),
        refetch: async () => ({
          entries: [
            ...replyTurn("t1", ["Option A"], { user: "Help choose", prefix: "Pick one." }),
            { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "[genui] Fix block 1" } },
            {
              turnId: "t2",
              seqEnd: 4,
              item: {
                type: "assistant_message",
                text: '```ui\nCard("Pick", [Decision([{name: "A", scores: [5]}], ["Cost"])])\n```',
              },
            },
          ],
        }),
      }),
      push: (ev) => events3.push(ev),
    },
  );
  t.after(unsub3);
  await setImmediate();
  assert.equal(events3.at(-1).attached, true);
  assert.deepEqual(events3.at(-1).items, []);
  harness.setPreferences({ genUiAutoYield: false });
  await setImmediate();
  assert.deepEqual(events3.at(-1).items, ["Option A"]);
});

test("falls back to GenUI FollowUps from ui fences or render_ui blocks when next-replies is absent", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-genui-followups";
  const events = [];
  let entries = [];

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => ({ entries }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  // 1. render_ui block with FollowUps and no assistant_message uses block messageId as turnKey.
  entries = [
    { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Summarize" } },
    {
      turnId: "t1",
      seqEnd: 2,
      item: {
        type: "plugin",
        pluginId: GENUI_PLUGIN_ID,
        kind: GENUI_BLOCK_KIND,
        data: {
          language: "ui",
          messageId: "genui-render-1",
          code: 'Card("Summary", [Text("All green."), FollowUps(["Check coverage", "Run lint"])])',
        },
      },
    },
  ];
  await harness.completeTurn(agentId, "t1", paseo);
  assert.deepEqual(events.at(-1).items, ["Check coverage", "Run lint"]);
  assert.equal(events.at(-1).turnKey, "genui-render-1");
  assert.equal(events.at(-1).attached, false);

  assert.equal(await harness.dismiss({ agentId, turnKey: "genui-render-1" }, { paseo }), true);
  unsub();

  const resubEvents = [];
  const unsub2 = await harness.watch({ agentId }, { paseo, push: (ev) => resubEvents.push(ev) });
  t.after(unsub2);
  await setImmediate();
  assert.deepEqual(resubEvents.at(-1).items, []);

  // 2. When next-replies is also present, prefer next-replies over FollowUps.
  entries = [
    ...entries,
    { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Next" } },
    {
      turnId: "t2",
      seqEnd: 4,
      item: {
        type: "assistant_message",
        messageId: "msg-both",
        text: [
          "Done.",
          "",
          "```ui",
          'Card("Done", [FollowUps(["From FollowUps"])])',
          "```",
          "",
          "```next-replies",
          "From next-replies",
          "```",
        ].join("\n"),
      },
    },
  ];
  await harness.completeTurn(agentId, "t2", paseo);
  assert.deepEqual(resubEvents.at(-1).items, ["From next-replies"]);

  // 3. Submitting UI still yields even when FollowUps is also present.
  entries = [
    ...entries,
    { turnId: "t3", seqEnd: 5, item: { type: "user_message", text: "Configure" } },
    {
      turnId: "t3",
      seqEnd: 6,
      item: {
        type: "assistant_message",
        text: '```ui\nCard("Config", [Form([Input($x, label: "X")]), FollowUps(["Ignored"])])\n```',
      },
    },
  ];
  await harness.completeTurn(agentId, "t3", paseo);
  assert.deepEqual(resubEvents.at(-1).items, []);
});

test("recovers attached state from earlier next-replies in timeline tail after plugin reload", async (t) => {
  const harness = createHarness(t);
  const agentAttached = "agent-reload-attached";
  const agentUnattached = "agent-reload-unattached";

  const timelines = new Map([
    [
      agentAttached,
      [
        ...replyTurn("t1", ["Commit changes"], { user: "Run checks", prefix: "All checks passed." }),
        { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Thanks" } },
        { turnId: "t2", seqEnd: 4, item: { type: "assistant_message", text: "Done." } },
      ],
    ],
    [
      agentUnattached,
      [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hello" } },
        { turnId: "t1", seqEnd: 2, item: { type: "assistant_message", text: "Hi there." } },
      ],
    ],
  ]);

  const paseo = {
    agents: {
      ref(id) {
        return {
          refresh: async () => agentSnapshot(id),
          timeline: { refetch: async () => ({ entries: timelines.get(id) ?? [] }) },
        };
      },
    },
  };

  const attachedEvents = [];
  const unsub1 = await harness.watch(
    { agentId: agentAttached },
    { paseo, push: (ev) => attachedEvents.push(ev) },
  );
  const unattachedEvents = [];
  const unsub2 = await harness.watch(
    { agentId: agentUnattached },
    { paseo, push: (ev) => unattachedEvents.push(ev) },
  );
  t.after(() => {
    unsub1();
    unsub2();
  });
  await setImmediate();

  assert.equal(attachedEvents.at(-1).attached, true);
  assert.deepEqual(attachedEvents.at(-1).items, []);
  assert.equal(unattachedEvents.at(-1).attached, false);
  assert.deepEqual(unattachedEvents.at(-1).items, []);
});

for (const boundaryPage of ["tail", "before"]) {
  test(`recovers attachment from an older page with the current user message in ${boundaryPage}`, async (t) => {
    const harness = createHarness(t);
    const agentId = "agent-long-tool-chain";
    const calls = [];
    const history = [
      ...replyTurn("t1", ["Ship fix"], { seqStart: 9 }),
      { turnId: "t2", seqEnd: 11, item: { type: "user_message", text: "Continue" } },
      { turnId: "t2", seqEnd: 12, item: { type: "tool_call", name: "run_command" } },
      { turnId: "t2", seqEnd: 13, item: { type: "assistant_message", text: "Done." } },
    ];
    const split = boundaryPage === "tail" ? 2 : 3;
    const startCursor = history[split].seqEnd;
    const paseo = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      async refetch({ direction, cursor }) {
        calls.push([direction, cursor]);
        if (direction === "tail") {
          return { entries: history.slice(split), hasOlder: true, startCursor };
        }
        return { entries: history.slice(0, split), hasOlder: false };
      },
    });

    const events = [];
    const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
    t.after(unsub);
    await setImmediate();

    assert.deepEqual(calls, [["tail", undefined], ["before", startCursor]]);
    assert.equal(events.at(-1).attached, true);
    assert.ok(events.every((ev) => ev.items.length === 0 && ev.turnKey === ""));
  });
}

test("long turns walk older pages for earlier GenUI Form and keep suggestions past budget unless lookback fails", async (t) => {
  await t.test("yields when an interactive GenUI Form appears several pages before the final reply", async (st) => {
    const harness = createHarness(st);
    const agentId = "agent-paged-form";
    const requests = [];

    // Explicitly control page boundaries so multi-page walk does not depend on page-size constants.
    const pagesByCursor = new Map([
      [
        3,
        {
          entries: [{ turnId: "t-long", seqEnd: 15, item: { type: "tool_call", name: "read_file" } }],
          hasOlder: true,
          startCursor: 2,
        },
      ],
      [
        2,
        {
          entries: [{ turnId: "t-long", seqEnd: 10, item: { type: "tool_call", name: "read_file" } }],
          hasOlder: true,
          startCursor: 1,
        },
      ],
      [
        1,
        {
          entries: [
            { turnId: "t-long", seqEnd: 1, item: { type: "user_message", text: "Fill" } },
            {
              turnId: "t-long",
              seqEnd: 2,
              item: {
                type: "plugin",
                pluginId: GENUI_PLUGIN_ID,
                kind: GENUI_BLOCK_KIND,
                data: { language: "ui", code: 'Card("Form", [Form([Input($x)])])' },
              },
            },
          ],
          hasOlder: false,
          startCursor: 0,
        },
      ],
    ]);

    const paseo = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async (query) => {
        requests.push([query.direction, query.cursor]);
        if (query.direction === "tail") {
          return {
            entries: [
              { turnId: "t-long", seqEnd: 20, item: { type: "tool_call", name: "read_file" } },
              {
                turnId: "t-long",
                seqEnd: 21,
                item: {
                  type: "assistant_message",
                  messageId: "msg-paged",
                  text: "Done.\n\n```next-replies\nShould yield\n```",
                },
              },
            ],
            hasOlder: true,
            startCursor: 3,
          };
        }
        return pagesByCursor.get(query.cursor) ?? { entries: [], hasOlder: false, startCursor: null };
      },
    });

    const events = [];
    const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
    st.after(unsub);
    await setImmediate();

    assert.deepEqual(requests, [["tail", undefined], ["before", 3], ["before", 2], ["before", 1]]);
    assert.deepEqual(events.at(-1).items, []);
    assert.equal(events.at(-1).attached, true);
  });

  // A finite history also lets the test finish if the lookback guard regresses.
  const historyPages = 998;
  const makeLongTurnPaseo = (agentId, { failBefore = false, stallCursor = false }) => {
    let beforeCalls = 0;
    const paseo = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async (query) => {
        if (query.direction === "tail") {
          return {
            entries: [
              { turnId: "t-huge", seqEnd: 999, item: { type: "tool_call", name: "step" } },
              {
                turnId: "t-huge",
                seqEnd: 1000,
                item: {
                  type: "assistant_message",
                  messageId: "msg-huge",
                  text: 'Summary.\n\n```ui\nCard("Report", [Metric("Speedup", "217x")])\n```\n\n```next-replies\nKeep long-turn reply\n```',
                },
              },
            ],
            hasOlder: true,
            startCursor: historyPages,
          };
        }
        beforeCalls += 1;
        if (failBefore) return { error: "timeout" };
        const nextCursor = stallCursor ? query.cursor : query.cursor - 1;
        return {
          entries: [{ turnId: "t-huge", seqEnd: query.cursor, item: { type: "tool_call", name: "step" } }],
          hasOlder: beforeCalls < historyPages,
          startCursor: nextCursor,
        };
      },
    });
    return { paseo, getBeforeCalls: () => beforeCalls };
  };

  for (const [label, opts] of [
    ["budget-exceeded", {}],
    ["stalled-cursor", { stallCursor: true }],
  ]) {
    await t.test(`keeps display-only turn suggestions on ${label}`, async (st) => {
      const harness = createHarness(st);
      const events = [];
      const agentId = `agent-long-${label}`;
      const { paseo, getBeforeCalls } = makeLongTurnPaseo(agentId, opts);
      const unsub = await harness.watch(
        { agentId },
        { paseo, push: (ev) => events.push(ev) },
      );
      st.after(unsub);
      await setImmediate();

      const calls = getBeforeCalls();
      if (opts.stallCursor) assert.equal(calls, 1);
      else assert.ok(calls > 1 && calls < historyPages);
      assert.deepEqual(events.at(-1).items, ["Keep long-turn reply"]);
      assert.equal(events.at(-1).attached, true);
    });
  }

  await t.test("yields conservatively on older-page error unless genUiAutoYield is off", async (st) => {
    const harness = createHarness(st);
    const events = [];
    const agentId = "agent-long-older-error";
    const { paseo, getBeforeCalls } = makeLongTurnPaseo(agentId, { failBefore: true });
    const unsub = await harness.watch(
      { agentId },
      { paseo, push: (ev) => events.push(ev) },
    );
    st.after(unsub);
    await setImmediate();

    assert.equal(getBeforeCalls(), 1);
    assert.deepEqual(events.at(-1).items, []);
    assert.equal(events.at(-1).attached, true);

    harness.setPreferences({ genUiAutoYield: false });
    await setImmediate();
    assert.equal(getBeforeCalls(), 2);
    assert.deepEqual(events.at(-1).items, ["Keep long-turn reply"]);
  });
});

// =============================================================================
// 5. Settings, Cold Start & Preference Refresh
// =============================================================================

test("honors showStatusDot, genUiAutoYield, and genUiFollowUpsFallback preference toggles", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-prefs";
  let entries = [
    { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Configure" } },
    {
      turnId: "t1",
      seqEnd: 2,
      item: {
        type: "assistant_message",
        text: [
          "Configure below.",
          "```ui",
          'Card("Form", [Form([Input($x, label: "X")])])',
          "```",
          "```next-replies",
          "Keep showing when yield is off",
          "```",
        ].join("\n"),
      },
    },
  ];

  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => ({ entries }),
  });

  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, []);

  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, false);

  harness.setPreferences({ genUiAutoYield: false });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Keep showing when yield is off"]);

  entries = [
    { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Summary" } },
    {
      turnId: "t2",
      seqEnd: 4,
      item: {
        type: "assistant_message",
        text: '```ui\nCard("Done", [Text("OK"), FollowUps(["Follow up A"])])\n```',
      },
    },
  ];
  harness.setPreferences({ genUiFollowUpsFallback: false });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);

  harness.setPreferences({ genUiFollowUpsFallback: true });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Follow up A"]);
});

test("cold-start open waits for settings.read(), ignores stale read after subscribe, and fails closed on errors or invalid updates", async (t) => {
  await t.test("delayed settings.read() returning disabled prevents prompt injection", async (st) => {
    const readDeferred = Promise.withResolvers();
    const harness = createHarness(st, { readSettings: () => readDeferred.promise });
    const openPromise = harness.open("agent-cold");
    readDeferred.resolve({
      status: "ready",
      values: suggestedRepliesSettings.schema.parse({ enabled: false }),
    });
    assert.equal(await openPromise, undefined);
  });

  await t.test("late settings.read() does not overwrite a newer subscribe() update", async (st) => {
    const lateRead = Promise.withResolvers();
    const harness = createHarness(st, { readSettings: () => lateRead.promise });
    harness.setPreferences({ enabled: false });
    lateRead.resolve({
      status: "ready",
      values: suggestedRepliesSettings.schema.parse({ enabled: true }),
    });
    await setImmediate();
    assert.equal(await harness.open("agent-late-read"), undefined);
  });

  await t.test("rejected settings.read() fails closed", async (st) => {
    const harness = createHarness(st, {
      readSettings: () => Promise.reject(new Error("settings store unavailable")),
    });
    assert.equal(await harness.open("agent-read-fail"), undefined);
  });

  await t.test("invalid subscribe update fails closed and recovers on ready", async (st) => {
    const harness = createHarness(st);
    const events = [];
    const paseo = createPaseo({
      refresh: async () => agentSnapshot("agent-invalid-settings", { status: "running" }),
      refetch: async () => ({ entries: [] }),
    });
    const unsub = await harness.watch(
      { agentId: "agent-invalid-settings" },
      { paseo, push: (ev) => events.push(ev) },
    );
    st.after(unsub);

    harness.emitSettingsState({ status: "invalid", revision: "2", error: "malformed settings" });
    assert.equal(events.at(-1).enabled, false);
    assert.equal(await harness.open("agent-invalid-open"), undefined);

    harness.emitSettingsState({
      status: "ready",
      revision: "3",
      values: suggestedRepliesSettings.schema.parse({ enabled: true }),
    });
    const recoveredOpen = await harness.open("agent-invalid-open");
    assert.equal(recoveredOpen?.appendSystemPrompt?.length, 1);
  });

  await t.test("early subscribe wakes cold-start hooks awaiting slow read", async (st) => {
    const slowRead = Promise.withResolvers();
    const harness = createHarness(st, { readSettings: () => slowRead.promise });
    let openResolved = false;
    const openPromise = harness.open("agent-slow-read").then((res) => {
      openResolved = true;
      return res;
    });

    await setImmediate();
    assert.equal(openResolved, false);

    harness.emitSettingsState({
      status: "ready",
      revision: "1",
      values: suggestedRepliesSettings.schema.parse({ enabled: true }),
    });
    const opened = await openPromise;
    assert.equal(openResolved, true);
    assert.equal(opened?.appendSystemPrompt?.length, 1);

    slowRead.resolve({
      status: "ready",
      revision: "0",
      values: suggestedRepliesSettings.schema.parse({ enabled: false }),
    });
    await setImmediate();
    const stillEnabled = await harness.open("agent-slow-read-2");
    assert.equal(stillEnabled?.appendSystemPrompt?.length, 1);
  });
});

test("preference refresh respects turn.before races and background eligibility", async (t) => {
  await t.test("turn.before during preference refresh prevents restoring old suggestions", async (st) => {
    const harness = createHarness(st);
    const agentId = "agent-pref-race";
    const events = [];
    let refreshCount = 0;
    let timelineFetches = 0;
    const secondRefreshStarted = Promise.withResolvers();
    const secondRefresh = Promise.withResolvers();

    const paseo = createPaseo({
      refresh() {
        refreshCount += 1;
        if (refreshCount === 1) {
          return Promise.resolve(agentSnapshot(agentId, { status: "running" }));
        }
        secondRefreshStarted.resolve();
        return secondRefresh.promise;
      },
      async refetch() {
        timelineFetches += 1;
        return { entries: replyTurn("t1", ["Old"]) };
      },
    });

    const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
    st.after(unsub);
    harness.setPreferences({ genUiAutoYield: false });
    await secondRefreshStarted.promise;

    await harness.beginTurn(agentId);
    secondRefresh.resolve(agentSnapshot(agentId));
    await setImmediate();
    assert.equal(timelineFetches, 0);
    assert.deepEqual(events.at(-1).items, []);
  });

  await t.test("background agent subscribed while disabled does not fetch when re-enabled", async (st) => {
    const harness = createHarness(st, { initialEnabled: false });
    let bgTimelineFetches = 0;
    const bgPaseo = createPaseo({
      refresh: async () => agentSnapshot("agent-bg", { background: true }),
      refetch: async () => {
        bgTimelineFetches += 1;
        return { entries: [] };
      },
    });
    const bgEvents = [];
    const bgUnsub = await harness.watch(
      { agentId: "agent-bg" },
      { paseo: bgPaseo, push: (ev) => bgEvents.push(ev) },
    );
    st.after(bgUnsub);
    harness.setPreferences({ enabled: true });
    await setImmediate();
    assert.equal(bgTimelineFetches, 0);
    assert.deepEqual(bgEvents.at(-1).items, []);
  });
});

test("toggling GenUI settings while unsubscribed invalidates cached suggestions for future subscribers", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-offline-pref";
  let refetchCount = 0;
  const paseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => {
      refetchCount += 1;
      return {
        entries: [
          { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
          {
            turnId: "t1",
            seqEnd: 2,
            item: {
              type: "assistant_message",
              text: '```ui\nCard("Summary", [FollowUps(["Fallback item"])])\n```',
            },
          },
        ],
      };
    },
  });

  await harness.completeTurn(agentId, "t1", paseo);
  assert.equal(refetchCount, 1);

  harness.setPreferences({ genUiFollowUpsFallback: false });

  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  t.after(unsub);
  await setImmediate();
  assert.equal(refetchCount, 2);
  assert.deepEqual(events.at(-1).items, []);
});

test("stale eligibility check from preference refresh cannot exclude agent or wipe newer turn suggestions", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-stale-elig";
  const events = [];
  const prefRefreshStarted = Promise.withResolvers();
  const prefRefreshResult = Promise.withResolvers();
  let watchRefreshCount = 0;

  const watchPaseo = createPaseo({
    refresh() {
      watchRefreshCount += 1;
      if (watchRefreshCount === 1) {
        return Promise.resolve(agentSnapshot(agentId, { status: "running" }));
      }
      if (watchRefreshCount === 2) {
        prefRefreshStarted.resolve();
        return prefRefreshResult.promise;
      }
      return Promise.resolve(agentSnapshot(agentId));
    },
    refetch: async () => ({ entries: [] }),
  });

  const turnPaseo = createPaseo({
    refresh: async () => agentSnapshot(agentId),
    refetch: async () => ({
      entries: replyTurn("t-new", ["Fresh turn"], { user: "Go", messageId: "msg-fresh", seqStart: 10 }),
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo: watchPaseo, push: (ev) => events.push(ev) });
  t.after(unsub);

  harness.setPreferences({ genUiAutoYield: false });
  await prefRefreshStarted.promise;

  await harness.beginTurn(agentId);
  await harness.completeTurn(agentId, "t-new", turnPaseo);
  assert.deepEqual(events.at(-1).items, ["Fresh turn"]);

  prefRefreshResult.resolve(agentSnapshot(agentId, { background: true }));
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Fresh turn"]);

  await harness.completeTurn(
    agentId,
    "t-next",
    createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async () => ({
        entries: replyTurn("t-next", ["Still works"], {
          user: "Next",
          messageId: "msg-next",
          seqStart: 12,
        }),
      }),
    }),
  );
  assert.deepEqual(events.at(-1).items, ["Still works"]);
});

test("first watch interleaving with GenUI preference change still recovers suggestions under updated prefs", async (t) => {
  const harness = createHarness(t);
  const agentId = "agent-watch-pref-interleave";
  const events = [];
  const refreshStarted = Promise.withResolvers();
  const refreshResult = Promise.withResolvers();
  let timelineFetches = 0;

  const paseo = createPaseo({
    refresh() {
      refreshStarted.resolve();
      return refreshResult.promise;
    },
    async refetch() {
      timelineFetches += 1;
      return {
        entries: [
          { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Form" } },
          {
            turnId: "t1",
            seqEnd: 2,
            item: {
              type: "assistant_message",
              messageId: "msg-interleave",
              text: [
                "```ui",
                'Card("Q", [Form([Input($a)])])',
                "```",
                "```next-replies",
                "Recovered under updated prefs",
                "```",
              ].join("\n"),
            },
          },
        ],
      };
    },
  });

  const watchPromise = harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await refreshStarted.promise;

  harness.setPreferences({ genUiAutoYield: false });
  refreshResult.resolve(agentSnapshot(agentId));

  const unsub = await watchPromise;
  t.after(unsub);
  await setImmediate();

  assert.equal(timelineFetches, 1);
  assert.deepEqual(events.at(-1).items, ["Recovered under updated prefs"]);
});

test("preference refresh falls back to remaining subscriber when first subscriber fails", async (t) => {
  for (const status of [null, "running", "idle"]) {
    await t.test(`disconnects during access verification returning ${status}`, async (st) => {
      const harness = createHarness(st, { initialEnabled: false });
      const agentId = `agent-fallback-${status}`;
      const eventsB = [];
      const checkStarted = Promise.withResolvers();
      const checkResult = Promise.withResolvers();
      let blockA = false;
      let readsA = 0;
      const paseoA = createPaseo({
        async refresh() {
          if (!blockA) return agentSnapshot(agentId);
          checkStarted.resolve();
          return checkResult.promise;
        },
        async refetch() {
          readsA++;
          return { entries: replyTurn("t1", ["Disconnected A"]) };
        },
      });
      const paseoB = createPaseo({
        refresh: async () => agentSnapshot(agentId),
        refetch: async () => ({ entries: replyTurn("t1", ["Recovered B"]) }),
      });

      const unsubA = await harness.watch({ agentId }, { paseo: paseoA, push() {} });
      const unsubB = await harness.watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });
      st.after(unsubB);
      assert.equal(eventsB.at(-1).enabled, false);

      // Enabling an unattached session starts recovery without a competing access check.
      blockA = true;
      harness.setPreferences({ enabled: true });
      await checkStarted.promise;
      assert.equal(eventsB.at(-1).enabled, true);
      assert.deepEqual(eventsB.at(-1).items, []);

      unsubA();
      checkResult.resolve(status === null ? null : agentSnapshot(agentId, { status }));
      await setImmediate();
      assert.equal(readsA, 0);
      assert.deepEqual(eventsB.at(-1).items, ["Recovered B"]);
    });
  }

  await t.test("disconnects with error mid-tail timeline fetch", async (st) => {
    const harness = createHarness(st);
    const agentId = "agent-fallback-tail";
    const eventsB = [];
    const fetchStarted = Promise.withResolvers();
    const fetchResult = Promise.withResolvers();
    let blockFetchA = false;

    const entries = replyTurn("t1", ["Cached A"]);
    const paseoA = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch() {
        if (blockFetchA) {
          blockFetchA = false;
          fetchStarted.resolve();
          return fetchResult.promise;
        }
        return Promise.resolve({ entries });
      },
    });
    const paseoB = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async () => ({ entries: replyTurn("t1", ["Recovered B"]) }),
    });

    const unsubA = await harness.watch({ agentId }, { paseo: paseoA, push() {} });
    await setImmediate();
    const unsubB = await harness.watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });
    st.after(unsubB);
    assert.deepEqual(eventsB.at(-1).items, ["Cached A"]);

    blockFetchA = true;
    harness.setPreferences({ genUiAutoYield: false });
    await fetchStarted.promise;

    unsubA();
    fetchResult.resolve({ error: "disconnected" });
    await setImmediate();
    assert.deepEqual(eventsB.at(-1).items, ["Recovered B"]);
  });

  await t.test("disconnects with error during older-page lookback", async (st) => {
    const harness = createHarness(st);
    const agentId = "agent-fallback-older";
    const eventsB = [];
    const beforeStarted = Promise.withResolvers();
    const beforeResult = Promise.withResolvers();
    let failBeforeA = false;
    const bTimelineCalls = [];

    const tailEntries = [
      { turnId: "t-long", seqEnd: 39, item: { type: "tool_call", name: "read_file" } },
      {
        turnId: "t-long",
        seqEnd: 40,
        item: {
          type: "assistant_message",
          messageId: "msg-fb-older",
          text: "Done.\n\n```next-replies\nLong turn ok\n```",
        },
      },
    ];
    const olderEntries = [
      { turnId: "t-long", seqEnd: 9, item: { type: "user_message", text: "Start long turn" } },
    ];

    const paseoA = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch(query) {
        if (query.direction === "tail") {
          return Promise.resolve({ entries: tailEntries, hasOlder: true, startCursor: 10 });
        }
        if (failBeforeA) {
          failBeforeA = false;
          beforeStarted.resolve();
          return beforeResult.promise;
        }
        return Promise.resolve({ entries: olderEntries, hasOlder: false, startCursor: 9 });
      },
    });
    const paseoB = createPaseo({
      refresh: async () => agentSnapshot(agentId),
      refetch: async (query) => {
        bTimelineCalls.push(query.direction);
        return query.direction === "tail"
          ? { entries: tailEntries, hasOlder: true, startCursor: 10 }
          : { entries: olderEntries, hasOlder: false, startCursor: 9 };
      },
    });

    const unsubA = await harness.watch({ agentId }, { paseo: paseoA, push() {} });
    await setImmediate();
    const unsubB = await harness.watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });
    st.after(unsubB);
    assert.deepEqual(eventsB.at(-1).items, ["Long turn ok"]);

    // Keep genUiAutoYield: true so older lookback error forces conservative failure and fallback.
    failBeforeA = true;
    harness.setPreferences({ genUiFollowUpsFallback: false });
    await beforeStarted.promise;

    unsubA();
    beforeResult.resolve({ error: "disconnected" });
    await setImmediate();

    assert.deepEqual(bTimelineCalls, ["tail", "before"]);
    assert.deepEqual(eventsB.at(-1).items, ["Long turn ok"]);
  });
});
