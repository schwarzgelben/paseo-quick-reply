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
import { GENUI_COORDINATION_INSTRUCTION, SYSTEM_INSTRUCTION } from "./shared/extract.ts";
import {
  GENUI_BLOCK_KIND,
  GENUI_PLUGIN_ID,
  GENUI_PROMPT_MARKER,
  GENUI_RENDER_TOOL,
} from "./shared/genui.ts";

function createHarness({
  initialEnabled = true,
  readSettings = null,
} = {}) {
  const hooks = new Map();
  const handlers = new Map();
  let settingsListener = null;
  let currentPrefs = suggestedRepliesSettings.schema.parse({ enabled: initialEnabled });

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

  return {
    hooks,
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
    completeTurn(agentId, turnId, paseo) {
      return hooks.get("agent.turn.after")(
        {
          agent: { id: agentId, background: false, parentAgentId: null },
          turnId,
          outcome: { kind: "completed" },
        },
        { paseo },
      );
    },
    setPreferences(patch) {
      currentPrefs = { ...currentPrefs, ...patch };
      settingsListener?.({ status: "ready", revision: "1", values: { ...currentPrefs } });
    },
    emitSettingsState(state) {
      settingsListener?.(state);
    },
    cleanup,
  };
}

function createPaseo({ refresh, refetch }) {
  return { agents: { ref: () => ({ refresh, timeline: { refetch } }) } };
}

test("in-flight timeline refetch does not overwrite a newer turn", async () => {
  const harness = createHarness();
  const agentId = "agent-turn-race";
  const events = [];
  const refetchStarted = Promise.withResolvers();
  const deferredFetch = Promise.withResolvers();
  let refetchCount = 0;

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "running", background: false, labels: {} } }),
    refetch() {
      refetchCount += 1;
      refetchStarted.resolve();
      return deferredFetch.promise;
    },
  });

  await harness.open(agentId);

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  const turnAfterPromise = harness.completeTurn(agentId, "turn-1", paseo);

  // Wait until timeline.refetch is actually in flight before starting turn-2.
  await refetchStarted.promise;
  assert.equal(refetchCount, 1);

  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
    turnId: "turn-2",
  });

  deferredFetch.resolve({
    entries: [
      {
        turnId: "turn-1",
        seqEnd: 10,
        item: {
          type: "assistant_message",
          text: "Done.\n\n```next-replies\nOld suggestion\n```",
        },
      },
    ],
  });
  await turnAfterPromise;

  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("pre-close in-flight refetch cannot overwrite a reopened session with the same agentId", async () => {
  const harness = createHarness();
  const agentId = "agent-reopen-race";
  const events = [];
  const firstStarted = Promise.withResolvers();
  const firstFetch = Promise.withResolvers();
  const secondFetch = Promise.withResolvers();
  let fetchIndex = 0;

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "running", background: false, labels: {} } }),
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

  const firstTurn = harness.completeTurn(agentId, "old-turn", paseo);
  await firstStarted.promise;

  // Close and reopen the same agentId while the first refetch is still in flight.
  await harness.hooks.get("agent.close.after")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  await harness.open(agentId);

  const secondTurn = harness.completeTurn(agentId, "new-turn", paseo);

  secondFetch.resolve({
    entries: [
      {
        turnId: "new-turn",
        seqEnd: 20,
        item: {
          type: "assistant_message",
          text: "New.\n\n```next-replies\nFresh suggestion\n```",
        },
      },
    ],
  });
  await secondTurn;

  // Now the pre-close fetch resolves late: it must not overwrite Fresh suggestion.
  firstFetch.resolve({
    entries: [
      {
        turnId: "old-turn",
        seqEnd: 10,
        item: {
          type: "assistant_message",
          text: "Old.\n\n```next-replies\nStale pre-close suggestion\n```",
        },
      },
    ],
  });
  await firstTurn;

  assert.equal(fetchIndex, 2);
  assert.deepEqual(events.at(-1).items, ["Fresh suggestion"]);
  unsub();
  await harness.cleanup();
});

test("stale dismiss from previous turn does not cancel a newer turn refetch", async () => {
  const harness = createHarness();
  const agentId = "agent-dismiss-race";
  const events = [];
  const refetchStarted = Promise.withResolvers();
  const deferredFetch = Promise.withResolvers();

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "running", background: false, labels: {} } }),
    refetch() {
      refetchStarted.resolve();
      return deferredFetch.promise;
    },
  });

  await harness.open(agentId);

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  const turn2 = harness.completeTurn(agentId, "turn-2", paseo);
  await refetchStarted.promise;

  // Late dismiss targeting turn-1 arrives while turn-2 is fetching.
  const dismissed = await harness.dismiss(
    {
      agentId,
      turnKey: "turn-1",
    },
    { paseo },
  );
  assert.equal(dismissed, false);

  deferredFetch.resolve({
    entries: [
      {
        turnId: "turn-2",
        seqEnd: 25,
        item: {
          type: "assistant_message",
          text: "Ready.\n\n```next-replies\nTurn 2 option\n```",
        },
      },
    ],
  });
  await turn2;

  assert.deepEqual(events.at(-1).items, ["Turn 2 option"]);
  unsub();
  await harness.cleanup();
});

test("watch refresh racing with turn.before does not fetch stale idle suggestions", async () => {
  const harness = createHarness();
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

  const watchPromise = harness.watch(
    { agentId },
    { paseo, push() {} },
  );
  await refreshStarted.promise;

  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
    turnId: "turn-new",
  });

  deferredRefresh.resolve({
    agent: { id: agentId, background: false, status: "idle", labels: {} },
  });
  const unsub = await watchPromise;
  await setImmediate();

  assert.equal(refetchCalled, 0);
  unsub();
  await harness.cleanup();
});

test("new subscriber arriving during an in-flight turn.after does not cancel it even when refresh reports idle", async () => {
  const harness = createHarness();
  const agentId = "agent-watch-during-turn-after";
  const events = [];
  const refetchStarted = Promise.withResolvers();
  const deferredFetch = Promise.withResolvers();
  let refetchCount = 0;

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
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

  // Subscriber attaches mid-fetch; refresh() returns idle and must not start a competing refetch.
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  deferredFetch.resolve({
    entries: [
      {
        turnId: "turn-live",
        seqEnd: 33,
        item: {
          type: "assistant_message",
          text: "Done.\n\n```next-replies\nContinue\n```",
        },
      },
    ],
  });
  await turnAfter;

  assert.equal(refetchCount, 1);
  assert.deepEqual(events.at(-1).items, ["Continue"]);
  unsub();
  await harness.cleanup();
});

test("first watch refresh racing with close.after does not fetch or restore suggestions", async () => {
  const harness = createHarness();
  const agentId = "agent-first-watch-close-race";
  const events = [];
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
      return {
        entries: [
          {
            turnId: "closed-turn",
            seqEnd: 5,
            item: {
              type: "assistant_message",
              text: "Old.\n\n```next-replies\nZombie suggestion\n```",
            },
          },
        ],
      };
    },
  });

  const watchPromise = harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await refreshStarted.promise;

  await harness.hooks.get("agent.close.after")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });

  deferredRefresh.resolve({
    agent: { id: agentId, background: false, status: "idle", labels: {} },
  });
  const unsub = await watchPromise;
  await setImmediate();

  assert.equal(refetchCalled, 0);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("invalidated in-flight refresh does not block subsequent watch recovery after cancel or toggle", async () => {
  for (const mode of ["cancel", "toggle"]) {
    const harness = createHarness();
    const agentId = `agent-${mode}`;
    const firstFetch = Promise.withResolvers();
    const firstStarted = Promise.withResolvers();
    const secondDone = Promise.withResolvers();
    let refetchCalls = 0;

    const paseo = createPaseo({
      refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
      refetch() {
        refetchCalls += 1;
        if (refetchCalls === 1) {
          firstStarted.resolve();
          return firstFetch.promise;
        }
        secondDone.resolve();
        return Promise.resolve({
          entries: [
            {
              turnId: "t-recover",
              seqEnd: 99,
              item: {
                type: "assistant_message",
                text: "Recovered.\n\n```next-replies\nRecovered option\n```",
              },
            },
          ],
        });
      },
    });

    const { watch } = harness;
    const unsub1 = await watch({ agentId }, { paseo, push() {} });
    await firstStarted.promise;
    unsub1();

    if (mode === "cancel") {
      await harness.hooks.get("agent.turn.before")({
        agent: { id: agentId, background: false, parentAgentId: null },
        turnId: "t-cancel",
      });
      await harness.hooks.get("agent.turn.after")(
        {
          agent: { id: agentId, background: false, parentAgentId: null },
          turnId: "t-cancel",
          outcome: { kind: "canceled", reason: "user" },
        },
        { paseo },
      );
      firstFetch.resolve({ entries: [] });
      await Promise.resolve();
    } else {
      harness.setPreferences({ enabled: false });
      harness.setPreferences({ enabled: true });
    }

    const events = [];
    const unsub2 = await watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
    await secondDone.promise;
    await setImmediate();

    firstFetch.resolve({ entries: [] });
    assert.equal(refetchCalls, 2);
    assert.deepEqual(events.at(-1).items, ["Recovered option"]);
    unsub2();
    await harness.cleanup();
  }
});

test("dismissed suggestions stay dismissed across resubscribe even without messageId", async () => {
  const harness = createHarness();
  const agentId = "agent-2";
  const timelineEntries = [
    {
      turnId: "turn-abc",
      seqEnd: 42,
      item: {
        type: "assistant_message",
        text: "Ready.\n\n```next-replies\nRun check\n```",
      },
    },
  ];

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    async refetch() {
      return { entries: timelineEntries };
    },
  });

  await harness.open(agentId);

  const firstEvents = [];
  const { watch } = harness;
  const unsub1 = await watch(
    { agentId },
    { paseo, push: (ev) => firstEvents.push(ev) },
  );

  await harness.completeTurn(agentId, "turn-abc", paseo);

  const loaded = firstEvents.at(-1);
  assert.deepEqual(loaded.items, ["Run check"]);
  assert.equal(loaded.turnKey, "turn-abc");

  assert.equal(await harness.dismiss({ agentId, turnKey: loaded.turnKey }, { paseo }), true);
  unsub1();

  // Resubscribe to idle session without turnId -> must produce same turnKey and stay dismissed.
  const secondEvents = [];
  const unsub2 = await watch(
    { agentId },
    { paseo, push: (ev) => secondEvents.push(ev) },
  );
  await setImmediate();

  assert.deepEqual(secondEvents.at(-1).items, []);
  unsub2();
  await harness.cleanup();
});

test("closed sessions recover the latest replies and indicator, respect dismissal and archive", async (t) => {
  const harness = createHarness();
  t.after(harness.cleanup);
  const agentId = "closed-history";
  const agent = { id: agentId, status: "closed", archivedAt: null, background: false };
  const entries = [
    { turnId: "t1", item: { type: "user_message", text: "Review" } },
    {
      turnId: "t1",
      item: { type: "assistant_message", text: "Done.\n\n```next-replies\nRun tests\nShow diff\n```" },
    },
  ];
  let reads = 0;
  const ref = {
    refresh: async () => ({ agent: { ...agent } }),
    timeline: {
      async refetch() {
        reads++;
        return { entries };
      },
    },
  };
  const paseo = { agents: { ref: () => ref } };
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
  await harness.hooks.get("agent.close.after")({ agent });
  assert.equal(await harness.dismiss({ agentId, turnKey: "older" }, { paseo }), false);
  const afterDismiss = events.length;
  const stop = await watch();
  assert.ok(events.slice(afterDismiss).every((ev) => ev.items.length === 0));
  assert.equal(events.at(-1).attached, true);

  agent.archivedAt = "2027-01-02T00:00:00Z";
  await harness.hooks.get("agent.archive.after")({ agent, archivedAt: agent.archivedAt });
  await harness.hooks.get("agent.close.after")({ agent });
  stop();
  const readsBeforeArchiveWatch = reads;
  const stopArchived = await watch();
  assert.equal(reads, readsBeforeArchiveWatch);
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, false);
  stopArchived();

  // Restoring a stored conversation need not start a provider runtime.
  agent.archivedAt = null;
  const stopRestored = await watch();
  assert.deepEqual(events.at(-1).items, ["Run tests", "Show diff"]);
  assert.equal(events.at(-1).attached, true);
  stopRestored();
});

function createRecoveryFixture(t) {
  const harness = createHarness();
  t.after(harness.cleanup);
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
  const watch = (push = (ev) => events.push(ev)) =>
    harness.watch({ agentId }, { paseo, push });
  const dismiss = (turnKey) =>
    harness.dismiss({ agentId, turnKey }, { paseo });
  const close = () => {
    agent.status = "closed";
    return harness.hooks.get("agent.close.after")({ agent });
  };
  const beginTurn = async () => {
    agent.status = "running";
    await harness.hooks.get("agent.turn.before")({ agent, turnId: "t2" });
  };
  const finishTurn = async (user, assistant, outcome = { kind: "completed" }) => {
    entries.push(
      { turnId: "t2", item: { type: "user_message", text: user } },
      { turnId: "t2", item: { type: "assistant_message", text: assistant } },
    );
    agent.status = "idle";
    await harness.hooks.get("agent.turn.after")({ agent, turnId: "t2", outcome }, { paseo });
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
  // The settings broadcast verifies the viewer before the recovery pass does.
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
  await finishTurn("Continue", "```next-replies\nPartial\n```", { kind: "canceled", reason: "user" });
  await close();
  assert.deepEqual(events.at(-1).items, []);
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
  const refetch = ref.timeline.refetch;
  ref.timeline.refetch = async () => {
    await reload.promise;
    return refetch();
  };
  harness.setPreferences({ genUiAutoYield: false });
  await setImmediate();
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

test("runtime cleanup retries interrupted history reads and rechecks each viewer", async (t) => {
  const harness = createHarness();
  t.after(harness.cleanup);
  const agentId = "closed-mid-read";
  const agent = { id: agentId, status: "idle", background: false };
  const pending = Promise.withResolvers();
  const viewers = [
    { allowed: true, events: [] },
    { allowed: true, events: [] },
  ];
  const { watch } = harness;
  let reads = 0;
  const page = (reply) => ({
    entries: [
      { turnId: "t1", item: { type: "user_message", text: "Review" } },
      { turnId: "t1", item: { type: "assistant_message", text: "```next-replies\n" + reply + "\n```" } },
    ],
  });
  for (const viewer of viewers) {
    const ref = {
      refresh: async () => ({ agent: viewer.allowed ? { ...agent } : null }),
      timeline: {
        async refetch() {
          reads++;
          return reads === 1 ? pending.promise : page("Continue");
        },
      },
    };
    const unsubscribe = await watch(
      { agentId },
      { paseo: { agents: { ref: () => ref } }, push: (ev) => viewer.events.push(ev) },
    );
    t.after(unsubscribe);
  }
  assert.equal(reads, 1);
  agent.status = "closed";
  await harness.hooks.get("agent.close.after")({ agent });
  assert.equal(reads, 2);
  pending.resolve(page("Stale"));
  await setImmediate();
  for (const { events } of viewers) {
    assert.deepEqual(events.at(-1).items, ["Continue"]);
    assert.equal(events.at(-1).attached, true);
  }

  viewers[0].allowed = false;
  await harness.hooks.get("agent.close.after")({ agent });
  assert.deepEqual(viewers[0].events.at(-1).items, []);
  assert.equal(viewers[0].events.at(-1).attached, false);
  assert.deepEqual(viewers[1].events.at(-1).items, ["Continue"]);
  assert.equal(viewers[1].events.at(-1).attached, true);
  assert.equal(reads, 2);
});

test("a close during initial access verification recovers only from a fresh closed snapshot", async (t) => {
  const harness = createHarness();
  t.after(harness.cleanup);
  const agentId = "closing-during-watch";
  const started = Promise.withResolvers();
  const first = Promise.withResolvers();
  let checks = 0;
  const ref = {
    async refresh() {
      checks++;
      if (checks === 1) {
        started.resolve();
        return first.promise;
      }
      return { agent: { id: agentId, status: "closed" } };
    },
    timeline: {
      refetch: async () => ({
        entries: [
          { turnId: "t1", item: { type: "assistant_message", text: "```next-replies\nResume\n```" } },
        ],
      }),
    },
  };
  const events = [];
  const watching = harness.watch(
    { agentId },
    { paseo: { agents: { ref: () => ref } }, push: (ev) => events.push(ev) },
  );
  await started.promise;
  await harness.hooks.get("agent.close.after")({ agent: { id: agentId } });
  first.resolve({ agent: { id: agentId, status: "idle" } });
  const stop = await watching;
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Resume"]);
  assert.equal(events.at(-1).attached, true);
  stop();
});

test("closed history can restore the indicator without reusing an earlier turn's replies", async (t) => {
  const harness = createHarness();
  t.after(harness.cleanup);
  const agentId = "closed-newer-turn";
  const events = [];
  const ref = {
    refresh: async () => ({ agent: { id: agentId, status: "closed" } }),
    timeline: {
      refetch: async () => ({
        entries: [
          { turnId: "t1", item: { type: "assistant_message", text: "```next-replies\nOld reply\n```" } },
          { turnId: "t2", item: { type: "user_message", text: "Thanks" } },
          { turnId: "t2", item: { type: "assistant_message", text: "OK" } },
        ],
      }),
    },
  };
  const stop = await harness.watch(
    { agentId },
    { paseo: { agents: { ref: () => ref } }, push: (ev) => events.push(ev) },
  );
  await setImmediate();
  assert.ok(events.every((ev) => ev.items.length === 0));
  assert.equal(events.at(-1).attached, true);
  stop();
});

test("skips paseo-bots delegated sessions across open, turn.after, and watch", async () => {
  const harness = createHarness();
  const agentId = "bot-delegated-1";
  let refetchCalled = 0;

  const paseo = createPaseo({
    async refresh() {
      return {
        agent: {
          id: agentId,
          background: false,
          status: "idle",
          labels: { "paseo-bots.asked-by": "bot-leader" },
        },
      };
    },
    async refetch() {
      refetchCalled += 1;
      return {
        entries: [
          {
            turnId: "t1",
            seqEnd: 1,
            item: {
              type: "assistant_message",
              text: "Reply\n\n```next-replies\nShould not appear\n```",
            },
          },
        ],
      };
    },
  });

  const openRes = await harness.open(agentId, { labels: { "paseo-bots.asked-by": "bot-leader" } });
  assert.equal(openRes, undefined);

  await harness.completeTurn(agentId, "t1", paseo);

  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();

  assert.equal(refetchCalled, 0);
  assert.equal(events.at(-1).attached, false);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("agent.open.before injects GenUI coordination only when GenUI is active", async () => {
  const harness = createHarness();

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
  assert.equal(promptRes.appendSystemPrompt.length, 2);
  assert.equal(
    promptRes.appendSystemPrompt[1],
    `${SYSTEM_INSTRUCTION}\n${GENUI_COORDINATION_INSTRUCTION}`,
  );

  await harness.cleanup();
});

test("yields suggestions on interactive ui fence or render_ui genui-block, keeps them on display-only ui", async () => {
  const harness = createHarness();
  const agentId = "agent-genui-yield";
  const events = [];
  let entries = [];

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "running", background: false, labels: {} } }),
    refetch: async () => ({ entries }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  // 1. Pure display UI mentioning interactive component names in text -> keep suggestions.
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
  entries = [
    ...entries,
    { turnId: "t3", seqEnd: 5, item: { type: "user_message", text: "Draft plan" } },
    {
      turnId: "t3",
      seqEnd: 6,
      item: {
        type: "plugin",
        pluginId: GENUI_PLUGIN_ID,
        kind: GENUI_BLOCK_KIND,
        data: { language: "ui", code: 'Card("Plan", [Plan([{title: "Step 1"}])])' },
      },
    },
    {
      turnId: "t3",
      seqEnd: 7,
      item: {
        type: "assistant_message",
        text: "Ready.\n\n```next-replies\nAlso hidden\n```",
      },
    },
  ];
  await harness.completeTurn(agentId, "t3", paseo);
  assert.deepEqual(events.at(-1).items, []);

  unsub();
  await harness.cleanup();
});

test("preserves previous turn suggestions across [genui] autoRepair unless repaired UI is interactive", async () => {
  const harness = createHarness();
  const agentId = "agent-genui-repair";
  const events = [];
  let entries = [];

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({ entries }),
  });

  await harness.open(agentId, { tools: [{ name: GENUI_RENDER_TOOL }] });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  // Original turn had broken ui + valid next-replies, followed by [genui] repair turn with fixed display ui.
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
          'Card("Broken", [Metric("A")])',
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

  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
    turnId: "t2",
  });
  await harness.completeTurn(agentId, "t2", paseo);

  assert.deepEqual(events.at(-1).items, ["Check logs", "Run tests"]);
  assert.equal(events.at(-1).turnKey, "msg-orig");

  // Dismissing the preserved turnKey keeps it dismissed even on subsequent watch recovery.
  assert.equal(
    await harness.dismiss({ agentId, turnKey: "msg-orig" }, { paseo }),
    true,
  );
  unsub();

  const eventsAfterResub = [];
  const unsub2 = await harness.watch({ agentId }, { paseo, push: (ev) => eventsAfterResub.push(ev) });
  await setImmediate();
  assert.deepEqual(eventsAfterResub.at(-1).items, []);
  unsub2();

  // If the repaired ui block turns out to be interactive, yield instead of restoring old suggestions.
  const events3 = [];
  const unsub3 = await harness.watch(
    { agentId: "agent-genui-repair-interactive" },
    {
      paseo: createPaseo({
        refresh: async () => ({
          agent: { id: "agent-genui-repair-interactive", status: "idle", background: false, labels: {} },
        }),
        async refetch() {
          return {
            entries: [
              { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Help choose" } },
              {
                turnId: "t1",
                seqEnd: 2,
                item: {
                  type: "assistant_message",
                  text: "Pick one.\n\n```next-replies\nOption A\n```",
                },
              },
              {
                turnId: "t2",
                seqEnd: 3,
                item: { type: "user_message", text: "[genui] Fix block 1" },
              },
              {
                turnId: "t2",
                seqEnd: 4,
                item: {
                  type: "assistant_message",
                  text: '```ui\nCard("Pick", [Decision([{name: "A", scores: [5]}], ["Cost"])])\n```',
                },
              },
            ],
          };
        },
      }),
      push: (ev) => events3.push(ev),
    },
  );
  await setImmediate();
  assert.deepEqual(events3.at(-1).items, []);

  unsub3();
  await harness.cleanup();
});

test("falls back to GenUI FollowUps from ui fences or render_ui blocks when next-replies is absent", async () => {
  const harness = createHarness();
  const agentId = "agent-genui-followups";
  const events = [];
  let entries = [];

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({ entries }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });

  // 1. render_ui block with FollowUps and no assistant_message -> extracts FollowUps with block messageId turnKey.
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

  // Dismissing the render_ui turnKey persists across resubscribe.
  assert.equal(
    await harness.dismiss(
      { agentId, turnKey: "genui-render-1" },
      { paseo },
    ),
    true,
  );
  unsub();

  const resubEvents = [];
  const unsub2 = await harness.watch({ agentId }, { paseo, push: (ev) => resubEvents.push(ev) });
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

  // 3. When Form coexists with FollowUps, submitting UI still yields.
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

  unsub2();
  await harness.cleanup();
});

test("recovers attached state from earlier next-replies in timeline tail after plugin reload", async () => {
  const harness = createHarness();
  const agentAttached = "agent-reload-attached";
  const agentUnattached = "agent-reload-unattached";

  const timelines = new Map([
    [
      agentAttached,
      [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Run checks" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            text: "All checks passed.\n\n```next-replies\nCommit changes\n```\n",
          },
        },
        { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Thanks" } },
        {
          turnId: "t2",
          seqEnd: 4,
          item: {
            type: "assistant_message",
            text: "Done.",
          },
        },
      ],
    ],
    [
      agentUnattached,
      [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hello" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            text: "Hi there.",
          },
        },
      ],
    ],
  ]);

  const paseo = {
    agents: {
      ref(id) {
        return {
          refresh: async () => ({
            agent: { id, status: "idle", background: false, labels: {} },
          }),
          timeline: {
            refetch: async () => ({ entries: timelines.get(id) ?? [] }),
          },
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
  await setImmediate();

  assert.equal(attachedEvents.at(-1).attached, true);
  assert.deepEqual(attachedEvents.at(-1).items, []);
  assert.equal(unattachedEvents.at(-1).attached, false);
  assert.deepEqual(unattachedEvents.at(-1).items, []);

  unsub1();
  unsub2();
  await harness.cleanup();
});

test("walks older timeline page to recover attached state across long tool-call turns", async () => {
  const harness = createHarness();
  const agentId = "agent-long-tool-chain";
  const calls = [];

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async (opts) => {
      calls.push(opts);
      if (opts.direction === "tail") {
        return {
          entries: [
            { turnId: "t2", seqEnd: 40, item: { type: "tool_call", name: "run_command" } },
            { turnId: "t2", seqEnd: 41, item: { type: "assistant_message", text: "Done." } },
          ],
          hasOlder: true,
          startCursor: 11,
        };
      }
      return {
        entries: [
          { turnId: "t1", seqEnd: 9, item: { type: "user_message", text: "Check" } },
          {
            turnId: "t1",
            seqEnd: 10,
            item: {
              type: "assistant_message",
              text: "Checked.\n\n```next-replies\nShip fix\n```\n",
            },
          },
        ],
        hasOlder: false,
        startCursor: null,
      };
    },
  });

  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].direction, "tail");
  assert.equal(calls[1].direction, "before");
  assert.equal(calls[1].cursor, 11);
  assert.equal(events.at(-1).attached, true);
  assert.deepEqual(events.at(-1).items, []);

  unsub();
  await harness.cleanup();
});

test("honors showStatusDot, genUiAutoYield, and genUiFollowUpsFallback preference toggles", async () => {
  const harness = createHarness();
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
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({ entries }),
  });

  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, []);

  // Turning off status dot updates subscribers after live access verification.
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, false);

  // Turning off genUiAutoYield refreshes idle subscribers and exposes next-replies.
  harness.setPreferences({ genUiAutoYield: false });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Keep showing when yield is off"]);

  // Turning off genUiFollowUpsFallback skips FollowUps-only extraction.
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

  unsub();
  await harness.cleanup();
});

test("watch and dismiss verify caller visibility before returning or mutating cached state", async () => {
  const harness = createHarness();
  const agentId = "agent-scoped";
  const authorizedEvents = [];
  const unauthorizedEvents = [];

  const authorizedPaseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-secret",
            text: "Done.\n\n```next-replies\nConfidential next step\n```",
          },
        },
      ],
    }),
  });

  let unauthorizedRefreshCalls = 0;
  const unauthorizedPaseo = createPaseo({
    refresh: async () => {
      unauthorizedRefreshCalls += 1;
      throw new Error("forbidden");
    },
    refetch: async () => {
      throw new Error("should not reach timeline");
    },
  });

  const { watch, dismiss } = harness;

  // Populate cache via authorized turn.after.
  await harness.completeTurn(agentId, "t1", authorizedPaseo);

  // Unauthorized caller must be rejected and receive zero cached events.
  await assert.rejects(
    () => watch({ agentId }, { paseo: unauthorizedPaseo, push: (ev) => unauthorizedEvents.push(ev) }),
    /Agent not accessible/,
  );
  assert.equal(unauthorizedRefreshCalls, 1);
  assert.equal(unauthorizedEvents.length, 0);

  // Unauthorized caller cannot dismiss cached suggestions.
  assert.equal(
    await dismiss({ agentId, turnKey: "msg-secret" }, { paseo: unauthorizedPaseo }),
    false,
  );

  // Authorized caller still receives the intact cached suggestion.
  const unsub = await watch(
    { agentId },
    { paseo: authorizedPaseo, push: (ev) => authorizedEvents.push(ev) },
  );
  assert.deepEqual(authorizedEvents.at(-1).items, ["Confidential next step"]);
  unsub();
  await harness.cleanup();
});

test("cold-start open waits for settings.read(), ignores stale read after subscribe, and fails closed on read error", async () => {
  // 1. Delayed settings.read() returning disabled prevents cold-start prompt injection.
  const readDeferred = Promise.withResolvers();
  const harness = createHarness({
    readSettings: () => readDeferred.promise,
  });
  const openPromise = harness.open("agent-cold");
  readDeferred.resolve({
    status: "ready",
    values: suggestedRepliesSettings.schema.parse({ enabled: false }),
  });
  const opened = await openPromise;
  assert.equal(opened, undefined);
  await harness.cleanup();

  // 2. Late settings.read() does not overwrite a newer subscribe() update.
  const lateRead = Promise.withResolvers();
  const harness2 = createHarness({
    readSettings: () => lateRead.promise,
  });
  harness2.setPreferences({ enabled: false });
  lateRead.resolve({
    status: "ready",
    values: suggestedRepliesSettings.schema.parse({ enabled: true }),
  });
  await setImmediate();
  const opened2 = await harness2.open("agent-late-read");
  assert.equal(opened2, undefined);
  await harness2.cleanup();

  // 3. Rejected settings.read() fails closed (no prompt injection).
  const harness3 = createHarness({
    readSettings: () => Promise.reject(new Error("settings store unavailable")),
  });
  const opened3 = await harness3.open("agent-read-fail");
  assert.equal(opened3, undefined);
  await harness3.cleanup();
});

test("preference refresh respects turn.before races and background eligibility", async () => {
  // Toggling GenUI preference while turn.before fires must not restore old suggestions.
  const harness = createHarness();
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
        return Promise.resolve({
          agent: { id: agentId, status: "running", background: false, labels: {} },
        });
      }
      secondRefreshStarted.resolve();
      return secondRefresh.promise;
    },
    async refetch() {
      timelineFetches += 1;
      return {
        entries: [
          { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
          {
            turnId: "t1",
            seqEnd: 2,
            item: { type: "assistant_message", text: "Done.\n\n```next-replies\nOld\n```" },
          },
        ],
      };
    },
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  harness.setPreferences({ genUiAutoYield: false });
  await secondRefreshStarted.promise;

  // New turn starts before preference refresh resolves.
  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  secondRefresh.resolve({
    agent: { id: agentId, status: "idle", background: false, labels: {} },
  });
  await setImmediate();
  assert.equal(timelineFetches, 0);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();

  // A background agent subscribed while disabled must not fetch when re-enabled.
  const harnessBg = createHarness({ initialEnabled: false });
  let bgTimelineFetches = 0;
  const bgPaseo = createPaseo({
    refresh: async () => ({
      agent: { id: "agent-bg", status: "idle", background: true, labels: {} },
    }),
    refetch: async () => {
      bgTimelineFetches += 1;
      return { entries: [] };
    },
  });
  const bgEvents = [];
  const bgUnsub = await harnessBg.watch(
    { agentId: "agent-bg" },
    { paseo: bgPaseo, push: (ev) => bgEvents.push(ev) },
  );
  harnessBg.setPreferences({ enabled: true });
  await setImmediate();
  assert.equal(bgTimelineFetches, 0);
  assert.deepEqual(bgEvents.at(-1).items, []);
  bgUnsub();
  await harnessBg.cleanup();
});

test("toggling GenUI settings while unsubscribed invalidates cached suggestions for future subscribers", async () => {
  const harness = createHarness();
  const agentId = "agent-offline-pref";
  let refetchCount = 0;
  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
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

  // Toggle FollowUps fallback off while nobody is subscribed.
  harness.setPreferences({ genUiFollowUpsFallback: false });

  // Resubscribe -> must NOT receive stale cached fallback; must recompute empty.
  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.equal(refetchCount, 2);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("failed initial push cleans up subscriber and multi-client unsubscribe falls back to remaining caller", async () => {
  const harness = createHarness();
  const agentId = "agent-sub-cleanup";
  const makePaseo = (onRefresh) => createPaseo({
    refresh: async () => {
      onRefresh?.();
      return { agent: { id: agentId, status: "idle", background: false, labels: {} } };
    },
    refetch: async () => ({ entries: [] }),
  });

  const { watch } = harness;
  let failedPushCalls = 0;
  await assert.rejects(
    () =>
      watch(
        { agentId },
        {
          paseo: makePaseo(),
          push() {
            failedPushCalls += 1;
            throw new Error("transport closed");
          },
        },
      ),
    /transport closed/,
  );
  assert.equal(failedPushCalls, 1);

  // Subsequent preference broadcasts must not invoke the failed subscriber again.
  harness.setPreferences({ showStatusDot: false });
  assert.equal(failedPushCalls, 1);

  // Two subscribers: second leaves -> preference refresh uses first subscriber's live paseo.
  let client1Refreshes = 0;
  let client2Refreshes = 0;
  const unsub1 = await watch(
    { agentId },
    { paseo: makePaseo(() => { client1Refreshes += 1; }), push() {} },
  );
  const unsub2 = await watch(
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

  unsub1();
  await harness.cleanup();
});

test("turnKey is bounded to MAX_TURN_KEY_LEN and dismiss rejects empty turnKey", async () => {
  const harness = createHarness();
  const agentId = "agent-turnkey-contract";
  const events = [];
  const hugeId = `msg-${"x".repeat(320)}`;

  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Go" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: hugeId,
            text: "Done.\n\n```next-replies\nNext step\n```",
          },
        },
      ],
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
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

  // Runtime guard also rejects empty turnKey and preserves current suggestions.
  assert.equal(await harness.dismiss({ agentId, turnKey: "" }, { paseo }), false);
  assert.deepEqual(events.at(-1).items, ["Next step"]);

  // Matching bounded turnKey dismisses cleanly.
  assert.equal(await harness.dismiss({ agentId, turnKey: latest.turnKey }, { paseo }), true);
  assert.deepEqual(events.at(-1).items, []);

  unsub();
  await harness.cleanup();
});

test("established subscription stops receiving suggestions once caller loses access, and stale broadcasts cannot overwrite newer clears", async () => {
  const harness = createHarness();
  const agentId = "agent-revoked-sub";
  const eventsA = [];
  const eventsB = [];
  let allowA = true;
  const delayedVerifyB = Promise.withResolvers();
  let delayNextB = false;

  const makePaseo = (isAllowed, onVerify) => createPaseo({
    async refresh() {
      if (onVerify) await onVerify();
      if (!isAllowed()) throw new Error("forbidden");
      return { agent: { id: agentId, status: "running", background: false, labels: {} } };
    },
    async refetch() {
      return {
        entries: [
          { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
          {
            turnId: "t1",
            seqEnd: 2,
            item: {
              type: "assistant_message",
              messageId: "msg-h1",
              text: "Done.\n\n```next-replies\nConfidential next\n```",
            },
          },
        ],
      };
    },
  });

  const paseoA = makePaseo(() => allowA);
  const paseoB = makePaseo(
    () => true,
    async () => {
      if (delayNextB) {
        delayNextB = false;
        await delayedVerifyB.promise;
      }
    },
  );

  const { watch } = harness;
  const unsubA = await watch({ agentId }, { paseo: paseoA, push: (ev) => eventsA.push(ev) });
  const unsubB = await watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });

  // Revoke caller A's permission mid-subscription.
  allowA = false;

  await harness.completeTurn(agentId, "t1", paseoB);

  // Caller A must NOT receive the new suggestions; caller B still does.
  assert.deepEqual(
    eventsA.map((e) => e.items),
    [[]],
  );
  assert.deepEqual(eventsB.at(-1).items, ["Confidential next"]);

  // Verify stale async broadcast verification cannot overwrite a subsequent turn.before clear.
  delayNextB = true;
  const turnAfterPromise = harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t2",
      outcome: { kind: "completed" },
    },
    {
      paseo: createPaseo({
        refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
        refetch: async () => ({
          entries: [
            { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Second" } },
            {
              turnId: "t2",
              seqEnd: 4,
              item: {
                type: "assistant_message",
                messageId: "msg-h1-2",
                text: "Done.\n\n```next-replies\nStale broadcast\n```",
              },
            },
          ],
        }),
      }),
    },
  );
  await setImmediate();
  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  delayedVerifyB.resolve();
  await turnAfterPromise;
  assert.deepEqual(eventsB.at(-1).items, []);

  unsubA();
  unsubB();
  await harness.cleanup();
});

test("stale eligibility check from preference refresh cannot exclude agent or wipe newer turn suggestions", async () => {
  const harness = createHarness();
  const agentId = "agent-stale-elig";
  const events = [];
  const prefRefreshStarted = Promise.withResolvers();
  const prefRefreshResult = Promise.withResolvers();
  let watchRefreshCount = 0;

  const watchPaseo = createPaseo({
    refresh() {
      watchRefreshCount += 1;
      if (watchRefreshCount === 1) {
        return Promise.resolve({
          agent: { id: agentId, status: "running", background: false, labels: {} },
        });
      }
      if (watchRefreshCount === 2) {
        prefRefreshStarted.resolve();
        return prefRefreshResult.promise;
      }
      return Promise.resolve({
        agent: { id: agentId, status: "idle", background: false, labels: {} },
      });
    },
    refetch: async () => ({ entries: [] }),
  });

  const turnPaseo = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({
      entries: [
        { turnId: "t-new", seqEnd: 10, item: { type: "user_message", text: "Go" } },
        {
          turnId: "t-new",
          seqEnd: 11,
          item: {
            type: "assistant_message",
            messageId: "msg-fresh",
            text: "Done.\n\n```next-replies\nFresh turn\n```",
          },
        },
      ],
    }),
  });

  const unsub = await harness.watch(
    { agentId },
    { paseo: watchPaseo, push: (ev) => events.push(ev) },
  );

  // Trigger preference refresh; its eligibility refresh hangs.
  harness.setPreferences({ genUiAutoYield: false });
  await prefRefreshStarted.promise;

  // Meanwhile, a new turn starts and completes cleanly with fresh suggestions.
  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  await harness.completeTurn(agentId, "t-new", turnPaseo);
  assert.deepEqual(events.at(-1).items, ["Fresh turn"]);

  // Stale preference eligibility check finally resolves with background: true -> must be ignored.
  prefRefreshResult.resolve({
    agent: { id: agentId, status: "idle", background: true, labels: {} },
  });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Fresh turn"]);

  // Subsequent turn.after must still work (agent was not poisoned into excludedAgents).
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t-next",
      outcome: { kind: "completed" },
    },
    {
      paseo: createPaseo({
        refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
        refetch: async () => ({
          entries: [
            { turnId: "t-next", seqEnd: 12, item: { type: "user_message", text: "Next" } },
            {
              turnId: "t-next",
              seqEnd: 13,
              item: {
                type: "assistant_message",
                messageId: "msg-next",
                text: "Done.\n\n```next-replies\nStill works\n```",
              },
            },
          ],
        }),
      }),
    },
  );
  assert.deepEqual(events.at(-1).items, ["Still works"]);

  unsub();
  await harness.cleanup();
});

test("first watch interleaving with GenUI preference change still recovers suggestions under updated prefs", async () => {
  const harness = createHarness();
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
              messageId: "msg-m3",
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

  // Toggle genUiAutoYield off BEFORE watch registers in subscribers.
  harness.setPreferences({ genUiAutoYield: false });
  refreshResult.resolve({
    agent: { id: agentId, status: "idle", background: false, labels: {} },
  });

  const unsub = await watchPromise;
  await setImmediate();

  assert.equal(timelineFetches, 1);
  assert.deepEqual(events.at(-1).items, ["Recovered under updated prefs"]);

  unsub();
  await harness.cleanup();
});

test("when first subscriber disconnects during preference refresh, remaining subscriber still recovers", async () => {
  const harness = createHarness();
  const agentId = "agent-m4-fallback";
  const eventsA = [];
  const eventsB = [];
  const prefCheckAStarted = Promise.withResolvers();
  const prefCheckA = Promise.withResolvers();
  let blockPrefCheckA = false;

  const paseoA = createPaseo({
    refresh() {
      if (blockPrefCheckA) {
        blockPrefCheckA = false;
        prefCheckAStarted.resolve();
        return prefCheckA.promise;
      }
      return Promise.resolve({
        agent: { id: agentId, status: "idle", background: false, labels: {} },
      });
    },
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-m4",
            text: "Done.\n\n```next-replies\nNext\n```",
          },
        },
      ],
    }),
  });

  const paseoB = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-m4",
            text: "Done.\n\n```next-replies\nNext\n```",
          },
        },
      ],
    }),
  });

  const { watch } = harness;
  const unsubA = await watch({ agentId }, { paseo: paseoA, push: (ev) => eventsA.push(ev) });
  await setImmediate();
  const unsubB = await watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });
  assert.deepEqual(eventsB.at(-1).items, ["Next"]);

  // Preference change starts verification on subscriber A.
  blockPrefCheckA = true;
  harness.setPreferences({ genUiAutoYield: false });
  await prefCheckAStarted.promise;

  // Subscriber A disconnects and its in-flight refresh fails.
  unsubA();
  prefCheckA.resolve(null);
  await setImmediate();

  // Remaining subscriber B must recover suggestions instead of staying stuck at [].
  assert.deepEqual(eventsB.at(-1).items, ["Next"]);

  unsubB();
  await harness.cleanup();
});

test("newly excluded agent receives empty payload on first watch and clears stale cached suggestions", async () => {
  const harness = createHarness();
  const agentId = "agent-m5-excluded";
  let isBackground = false;

  const paseo = createPaseo({
    refresh: async () => ({
      agent: { id: agentId, status: "idle", background: isBackground, labels: {} },
    }),
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-m5",
            text: "Done.\n\n```next-replies\nCached item\n```",
          },
        },
      ],
    }),
  });

  // Populate cache while eligible.
  await harness.completeTurn(agentId, "t1", paseo);

  // Agent subsequently becomes background (or delegated) before watch attaches.
  isBackground = true;
  const events = [];
  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].items, []);
  assert.equal(events[0].attached, false);

  unsub();
  await harness.cleanup();
});

test("long turns walk older pages for earlier GenUI Form and keep suggestions past budget unless lookback fails", async () => {
  // 1. 112-entry turn: 1 user_message + 1 Form + 109 tool_calls + 1 assistant_message with next-replies.
  const harness1 = createHarness();
  const agent1 = "agent-m6-112";
  const fetchDirs = [];
  const all112 = [
    { turnId: "t-112", seqEnd: 1, item: { type: "user_message", text: "Fill" } },
    {
      turnId: "t-112",
      seqEnd: 2,
      item: {
        type: "plugin",
        pluginId: GENUI_PLUGIN_ID,
        kind: GENUI_BLOCK_KIND,
        data: { language: "ui", code: 'Card("Form", [Form([Input($x)])])' },
      },
    },
    ...Array.from({ length: 109 }, (_, idx) => ({
      turnId: "t-112",
      seqEnd: 3 + idx,
      item: { type: "tool_call", name: "read_file" },
    })),
    {
      turnId: "t-112",
      seqEnd: 112,
      item: {
        type: "assistant_message",
        messageId: "msg-112",
        text: "Done.\n\n```next-replies\nShould yield\n```",
      },
    },
  ];
  const makePagedPaseo = (allEntries, { failBefore = false, stallCursor = false, dirs } = {}) => createPaseo({
    refresh: async () => ({ agent: { id: "paged", status: "idle", background: false, labels: {} } }),
    refetch: async (query) => {
      dirs?.push(query.direction);
      if (query.direction === "tail") {
        const start = Math.max(0, allEntries.length - query.limit);
        return {
          entries: allEntries.slice(start),
          hasOlder: start > 0,
          startCursor: start,
        };
      }
      if (failBefore) return { error: "timeout" };
      const end = query.cursor;
      const start = Math.max(0, end - query.limit);
      return {
        entries: allEntries.slice(start, end),
        hasOlder: start > 0,
        startCursor: stallCursor ? end : start,
      };
    },
  });

  const events1 = [];
  const unsub1 = await harness1.watch(
    { agentId: agent1 },
    { paseo: makePagedPaseo(all112, { dirs: fetchDirs }), push: (ev) => events1.push(ev) },
  );
  await setImmediate();
  assert.deepEqual(fetchDirs, ["tail", "before", "before", "before"]);
  assert.deepEqual(events1.at(-1).items, []);
  assert.equal(events1.at(-1).attached, true);
  unsub1();
  await harness1.cleanup();

  // 2. Ultra-long turn (> 230 entries) with display-only GenUI cards keeps next-replies
  // when pagination finishes its lookback budget cleanly or stalls without error.
  const all260 = [
    { turnId: "t-260", seqEnd: 1, item: { type: "user_message", text: "Huge turn" } },
    ...Array.from({ length: 258 }, (_, idx) => ({
      turnId: "t-260",
      seqEnd: 2 + idx,
      item: { type: "tool_call", name: "step" },
    })),
    {
      turnId: "t-260",
      seqEnd: 260,
      item: {
        type: "assistant_message",
        messageId: "msg-260",
        text: 'Summary.\n\n```ui\nCard("Report", [Metric("Speedup", "217x")])\n```\n\n```next-replies\nKeep long-turn reply\n```',
      },
    },
  ];

  for (const [label, opts] of [
    ["budget-exceeded", {}],
    ["stalled-cursor", { stallCursor: true }],
  ]) {
    const h = createHarness();
    const evs = [];
    const u = await h.watch(
      { agentId: `agent-m6-${label}` },
      { paseo: makePagedPaseo(all260, opts), push: (ev) => evs.push(ev) },
    );
    await setImmediate();
    assert.deepEqual(evs.at(-1).items, ["Keep long-turn reply"], `Expected suggestions kept for ${label}`);
    assert.equal(evs.at(-1).attached, true, `Expected attached preserved for ${label}`);
    u();
    await h.cleanup();
  }

  // 3. Explicit older-page pagination error still yields conservatively while genUiAutoYield is on,
  // and allows extraction when auto-yield is disabled.
  {
    const h = createHarness();
    const evs = [];
    const u = await h.watch(
      { agentId: "agent-m6-older-error" },
      { paseo: makePagedPaseo(all260, { failBefore: true }), push: (ev) => evs.push(ev) },
    );
    await setImmediate();
    assert.deepEqual(evs.at(-1).items, [], "Expected conservative yield on older-page error");
    assert.equal(evs.at(-1).attached, true, "Expected attached preserved on older-page error");

    h.setPreferences({ genUiAutoYield: false });
    await setImmediate();
    assert.deepEqual(evs.at(-1).items, ["Keep long-turn reply"], "Expected items when auto-yield off on older-page error");
    u();
    await h.cleanup();
  }
});

test("invalid settings subscribe update fails closed and early subscribe wakes cold-start hooks awaiting slow read", async () => {
  // 1. Subscribed invalid state immediately disables prompt injection and clears enabled flag.
  const harness = createHarness();
  const events = [];
  const paseo = createPaseo({
    refresh: async () => ({ agent: { id: "agent-l1", status: "running", background: false, labels: {} } }),
    refetch: async () => ({ entries: [] }),
  });
  const unsub = await harness.watch({ agentId: "agent-l1" }, { paseo, push: (ev) => events.push(ev) });

  harness.emitSettingsState({ status: "invalid", revision: "2", error: "malformed settings" });
  assert.equal(events.at(-1).enabled, false);
  const blockedOpen = await harness.open("agent-l1-open");
  assert.equal(blockedOpen, undefined);

  // Recovering to ready re-enables prompt injection.
  harness.emitSettingsState({
    status: "ready",
    revision: "3",
    values: suggestedRepliesSettings.schema.parse({ enabled: true }),
  });
  const recoveredOpen = await harness.open("agent-l1-open");
  assert.ok(recoveredOpen?.appendSystemPrompt?.length === 1);
  unsub();
  await harness.cleanup();

  // Slow cold-start read: hook awaiting prefsReady wakes immediately on early subscribe update.
  const slowRead = Promise.withResolvers();
  const harnessSlow = createHarness({ readSettings: () => slowRead.promise });
  let openResolved = false;
  const openPromise = harnessSlow.open("agent-l1-cold").then((res) => {
    openResolved = true;
    return res;
  });

  await setImmediate();
  assert.equal(openResolved, false);

  harnessSlow.emitSettingsState({
    status: "ready",
    revision: "1",
    values: suggestedRepliesSettings.schema.parse({ enabled: true }),
  });
  const opened = await openPromise;
  assert.equal(openResolved, true);
  assert.ok(opened?.appendSystemPrompt?.length === 1);

  // Late read resolving disabled afterward must still be ignored.
  slowRead.resolve({
    status: "ready",
    revision: "0",
    values: suggestedRepliesSettings.schema.parse({ enabled: false }),
  });
  await setImmediate();
  const stillEnabled = await harnessSlow.open("agent-l1-cold-2");
  assert.ok(stillEnabled?.appendSystemPrompt?.length === 1);
  await harnessSlow.cleanup();
});

test("stale first watch verification after close/reopen re-checks access and ineligible snapshot never leaks cached items", async () => {
  // 1. watch -> close -> reopened same ID produces Private -> stale watch resolves -> re-check denies access.
  const harness = createHarness();
  const agentId = "agent-h01-reopen";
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
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({
      entries: [
        { turnId: "t-new", seqEnd: 1, item: { type: "user_message", text: "Secret" } },
        {
          turnId: "t-new",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-private",
            text: "Done.\n\n```next-replies\nPrivate\n```",
          },
        },
      ],
    }),
  });

  const oldEvents = [];
  const oldWatch = harness.watch(
    { agentId },
    { paseo: oldCallerPaseo, push: (ev) => oldEvents.push(ev) },
  );
  await oldRefreshStarted.promise;

  // Close old agent, then reopen same ID and populate private cache.
  await harness.hooks.get("agent.close.after")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  await harness.completeTurn(agentId, "t-new", newSessionPaseo);

  // Old watch resolves with previously valid snapshot -> must re-verify and reject.
  oldFirstRefresh.resolve({
    agent: { id: agentId, status: "idle", background: false, labels: {} },
  });
  await assert.rejects(() => oldWatch, /Agent not accessible/);
  assert.equal(oldRefreshCalls, 2);
  assert.equal(oldEvents.length, 0);
  await harness.cleanup();

  // 2. Delayed first watch returns background: true after token changed -> initial payload must be empty.
  const harness2 = createHarness();
  const agent2 = "agent-h01-bg";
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
    refresh: async () => ({ agent: { id: agent2, status: "idle", background: false, labels: {} } }),
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-priv2",
            text: "Done.\n\n```next-replies\nPrivate\n```",
          },
        },
      ],
    }),
  });

  const bgEvents = [];
  const bgWatch = harness2.watch(
    { agentId: agent2 },
    { paseo: bgPaseo, push: (ev) => bgEvents.push(ev) },
  );
  await bgRefreshStarted.promise;

  // Token changes while bgWatch is waiting, and cache is populated.
  await harness2.completeTurn(agent2, "t1", normalPaseo);

  // Even when re-checked, caller sees background: true -> initial payload must be sanitized empty.
  bgRefresh.resolve({
    agent: { id: agent2, status: "idle", background: true, labels: {} },
  });
  const unsubBg = await bgWatch;
  assert.deepEqual(bgEvents[0].items, []);
  assert.equal(bgEvents[0].attached, false);
  unsubBg();
  await harness2.cleanup();
});

test("revoked subscriber never receives attached: true via interleaved preference broadcast", async () => {
  const harness = createHarness();
  const agentId = "agent-m01-attached-leak";
  const events = [];
  let allow = true;
  const openVerifyStarted = Promise.withResolvers();
  const openVerify = Promise.withResolvers();
  let callCount = 0;

  const paseo = createPaseo({
    refresh() {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          agent: { id: agentId, status: "running", background: false, labels: {} },
        });
      }
      if (callCount === 2) {
        openVerifyStarted.resolve();
        return openVerify.promise;
      }
      if (!allow) return Promise.reject(new Error("forbidden"));
      return Promise.resolve({
        agent: { id: agentId, status: "running", background: false, labels: {} },
      });
    },
    refetch: async () => ({ entries: [] }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  assert.equal(events.at(-1).attached, false);

  // Revoke access, then trigger agent.open.before (markAttached) and toggle showStatusDot before it settles.
  allow = false;
  await harness.open(agentId);
  await openVerifyStarted.promise;

  harness.setPreferences({ showStatusDot: false });
  openVerify.resolve(null);
  await setImmediate();

  assert.equal(
    events.some((ev) => ev.attached === true),
    false,
  );
  unsub();
  await harness.cleanup();
});

test("stale broadcast verification failure cannot prune a re-validated subscriber, and explicit revoke clears client UI", async () => {
  const harness = createHarness();
  const agentId = "agent-m02-stale-prune";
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
      return Promise.resolve({
        agent: { id: agentId, status: "idle", background: false, labels: {} },
      });
    },
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-m02",
            text: "Done.\n\n```next-replies\nPrivate\n```",
          },
        },
      ],
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  // 1. Broadcast #1 verification hangs; Broadcast #2 succeeds; Broadcast #1 later fails -> must NOT prune.
  interceptFirstPref = true;
  harness.setPreferences({ showStatusDot: false });
  await firstPrefVerifyStarted.promise;

  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, ["Private"]);

  firstPrefVerify.resolve(null);
  await setImmediate();

  // Subscriber must still be alive and receive subsequent turn.before clear.
  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  assert.deepEqual(events.at(-1).items, []);

  // Repopulate suggestions, then simulate transient error (must block without pruning) vs explicit denial (clears & prunes).
  await harness.completeTurn(agentId, "t1", paseo);
  assert.deepEqual(events.at(-1).items, ["Private"]);

  mode = "transient";
  const countBeforeTransient = events.length;
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.equal(events.length, countBeforeTransient);

  // Recovers once transient error clears.
  mode = "ok";
  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, ["Private"]);

  // Explicit access denial sends a sanitized clearing payload to wipe stale UI, then prunes subscriber.
  mode = "denied";
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, false);

  const countAfterRevoke = events.length;
  mode = "ok";
  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.length, countAfterRevoke);

  unsub();
  await harness.cleanup();
});

test("broadcast re-checks isEligibleAgent on fresh snapshot when agent becomes background", async () => {
  const harness = createHarness();
  const agentId = "agent-m03-bg-change";
  const events = [];
  let isBackground = false;

  const paseo = createPaseo({
    refresh: async () => ({
      agent: { id: agentId, status: "idle", background: isBackground, labels: {} },
    }),
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-m03",
            text: "Done.\n\n```next-replies\nPrivate\n```",
          },
        },
      ],
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  // Agent becomes background; toggling showStatusDot must block Private and broadcast sanitized clear.
  isBackground = true;
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, false);
  assert.equal(events.at(-1).showStatusDot, false);

  unsub();
  await harness.cleanup();
});

test("preference refresh falls back to remaining subscriber when first disconnects returning running or fails mid-timeline", async () => {
  // Scenario A: A disconnects while verifyAgentAccess is pending, then resolves with stale status: "running".
  const harnessA = createHarness();
  const agentA = "agent-m04-a";
  const eventsB1 = [];
  const checkAStarted = Promise.withResolvers();
  const checkA = Promise.withResolvers();
  let blockA = false;

  const makeEntries = () => ({
    entries: [
      { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
      {
        turnId: "t1",
        seqEnd: 2,
        item: {
          type: "assistant_message",
          messageId: "msg-m04a",
          text: "Done.\n\n```next-replies\nRecovered B\n```",
        },
      },
    ],
  });

  const paseoA1 = createPaseo({
    refresh() {
      if (blockA) {
        blockA = false;
        checkAStarted.resolve();
        return checkA.promise;
      }
      return Promise.resolve({
        agent: { id: agentA, status: "running", background: false, labels: {} },
      });
    },
    refetch: async () => makeEntries(),
  });
  const paseoB1 = createPaseo({
    refresh: async () => ({ agent: { id: agentA, status: "idle", background: false, labels: {} } }),
    refetch: async () => makeEntries(),
  });

  const watchA = harnessA.watch;
  const unsubA1 = await watchA({ agentId: agentA }, { paseo: paseoA1, push() {} });
  const unsubB1 = await watchA({ agentId: agentA }, { paseo: paseoB1, push: (ev) => eventsB1.push(ev) });
  await setImmediate();

  blockA = true;
  harnessA.setPreferences({ genUiAutoYield: false });
  await checkAStarted.promise;

  // A disconnects, then its stale refresh resolves as running -> must ignore A and check B.
  unsubA1();
  checkA.resolve({ agent: { id: agentA, status: "running", background: false, labels: {} } });
  await setImmediate();
  assert.deepEqual(eventsB1.at(-1).items, ["Recovered B"]);
  unsubB1();
  await harnessA.cleanup();

  // Scenario B: A passes eligibility check, enters timeline.refetch, disconnects and fails -> fallback to B.
  const harnessB = createHarness();
  const agentB = "agent-m04-b";
  const eventsB2 = [];
  const fetchAStarted = Promise.withResolvers();
  const fetchA = Promise.withResolvers();
  let interceptFetchA = false;

  const paseoA2 = createPaseo({
    refresh: async () => ({ agent: { id: agentB, status: "idle", background: false, labels: {} } }),
    refetch() {
      if (interceptFetchA) {
        interceptFetchA = false;
        fetchAStarted.resolve();
        return fetchA.promise;
      }
      return Promise.resolve(makeEntries());
    },
  });
  const paseoB2 = createPaseo({
    refresh: async () => ({ agent: { id: agentB, status: "idle", background: false, labels: {} } }),
    refetch: async () => makeEntries(),
  });

  const watchB = harnessB.watch;
  const unsubA2 = await watchB({ agentId: agentB }, { paseo: paseoA2, push() {} });
  await setImmediate();
  const unsubB2 = await watchB({ agentId: agentB }, { paseo: paseoB2, push: (ev) => eventsB2.push(ev) });
  assert.deepEqual(eventsB2.at(-1).items, ["Recovered B"]);

  interceptFetchA = true;
  harnessB.setPreferences({ genUiAutoYield: false });
  await fetchAStarted.promise;

  // A disconnects mid-timeline fetch and returns an error -> B must recover.
  unsubA2();
  fetchA.resolve({ error: "disconnected" });
  await setImmediate();
  assert.deepEqual(eventsB2.at(-1).items, ["Recovered B"]);
  unsubB2();
  await harnessB.cleanup();
});

test("idle runtime cleanup retains suggestions and invalidates pre-close broadcasts across turns", async () => {
  const harness = createHarness();
  const agentId = "agent-l01-reopen-seq";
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
      return Promise.resolve({
        agent: { id: agentId, status, background: false, labels: {} },
      });
    },
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-old",
            text: "Done.\n\n```next-replies\nOld session\n```",
          },
        },
      ],
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Old session"]);

  // A pending access check from before cleanup must not restore the old turn.
  interceptFirstBroadcast = true;
  harness.setPreferences({ showStatusDot: false });
  await staleBroadcastStarted.promise;

  const agent = { id: agentId, background: false, parentAgentId: null };
  status = "closed";
  await harness.hooks.get("agent.close.after")({ agent });
  assert.deepEqual(events.at(-1).items, ["Old session"]);
  assert.equal(events.at(-1).attached, true);
  assert.equal(events.at(-1).showStatusDot, false);

  status = "running";
  await harness.hooks.get("agent.turn.before")({ agent, turnId: "t2" });
  assert.deepEqual(events.at(-1).items, []);

  // Resolve the old broadcast verification -> monotonic sequence mismatch drops it.
  staleBroadcast.resolve({
    agent: { id: agentId, status: "idle", background: false, labels: {} },
  });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, []);

  unsub();
  await harness.cleanup();
});

test("revoking access while sensitive initial push is in flight queues a sanitized clear strictly after it", async () => {
  const harness = createHarness();
  const agentId = "agent-mr2-01";
  const events = [];
  const initialPushStarted = Promise.withResolvers();
  const initialPushRelease = Promise.withResolvers();
  let allow = true;

  const paseo = createPaseo({
    async refresh() {
      if (!allow) throw new Error("forbidden");
      return { agent: { id: agentId, status: "idle", background: false, labels: {} } };
    },
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-mr2-01",
            text: "Done.\n\n```next-replies\nPrivate\n```",
          },
        },
      ],
    }),
  });

  // Populate cache first.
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

  // Revoke access while initial sensitive push is still in flight, then trigger preference broadcast.
  allow = false;
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();

  // Release initial push -> sanitized clear must be delivered strictly after it.
  initialPushRelease.resolve();
  const unsub = await watchPromise;
  await setImmediate();

  assert.equal(events.length, 2);
  assert.deepEqual(events[0].items, ["Private"]);
  assert.deepEqual(events[1].items, []);
  assert.equal(events[1].attached, false);

  unsub();
  await harness.cleanup();
});

test("stale denial from preference recovery cannot prune a subscriber re-validated by a newer broadcast", async () => {
  const harness = createHarness();
  const agentId = "agent-mr2-02";
  const events = [];
  const prefVerifyStarted = Promise.withResolvers();
  const prefVerify = Promise.withResolvers();
  let interceptPrefVerify = false;

  const paseo = createPaseo({
    refresh() {
      if (interceptPrefVerify) {
        interceptPrefVerify = false;
        prefVerifyStarted.resolve();
        return prefVerify.promise;
      }
      return Promise.resolve({
        agent: { id: agentId, status: "idle", background: false, labels: {} },
      });
    },
    refetch: async () => ({
      entries: [
        { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "Hi" } },
        {
          turnId: "t1",
          seqEnd: 2,
          item: {
            type: "assistant_message",
            messageId: "msg-mr2-02",
            text: "Done.\n\n```next-replies\nPrivate\n```",
          },
        },
      ],
    }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  // Toggle GenUI preference -> preference recovery check hangs.
  interceptPrefVerify = true;
  harness.setPreferences({ genUiAutoYield: false });
  await prefVerifyStarted.promise;

  // Toggle showStatusDot -> newer broadcast verifies successfully on the same subscriber.
  harness.setPreferences({ showStatusDot: false });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, false);

  // Earlier preference recovery verification now resolves as denied -> must be ignored.
  prefVerify.resolve(null);
  await setImmediate();

  // Subscriber must remain alive and receive subsequent preference updates.
  harness.setPreferences({ showStatusDot: true });
  await setImmediate();
  assert.equal(events.at(-1).showStatusDot, true);
  assert.equal(events.at(-1).attached, true);

  unsub();
  await harness.cleanup();
});

test("transient verification error during turn.before still clears prior-turn suggestions and preserves subscription", async () => {
  const harness = createHarness();
  const agentId = "agent-mr2-03";
  const events = [];
  let failTransient = false;
  let turnEntries = [
    { turnId: "t1", seqEnd: 1, item: { type: "user_message", text: "First" } },
    {
      turnId: "t1",
      seqEnd: 2,
      item: {
        type: "assistant_message",
        messageId: "msg-t1",
        text: "Done.\n\n```next-replies\nPrivate\n```",
      },
    },
  ];

  const paseo = createPaseo({
    async refresh() {
      if (failTransient) throw new Error("network timeout");
      return { agent: { id: agentId, status: "idle", background: false, labels: {} } };
    },
    refetch: async () => ({ entries: turnEntries }),
  });

  const unsub = await harness.watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
  await setImmediate();
  assert.deepEqual(events.at(-1).items, ["Private"]);

  // Transient error happens during turn.before clearing broadcast.
  failTransient = true;
  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  assert.deepEqual(events.at(-1).items, []);

  // Next turn produces no suggestions; client stays cleared and subscription stays alive for later recovery.
  failTransient = false;
  turnEntries = [
    { turnId: "t2", seqEnd: 3, item: { type: "user_message", text: "Second" } },
    {
      turnId: "t2",
      seqEnd: 4,
      item: { type: "assistant_message", messageId: "msg-t2", text: "Just ok." },
    },
  ];
  await harness.completeTurn(agentId, "t2", paseo);
  assert.deepEqual(events.at(-1).items, []);

  // Later turn with fresh suggestions is delivered because subscription was NOT pruned.
  turnEntries = [
    { turnId: "t3", seqEnd: 5, item: { type: "user_message", text: "Third" } },
    {
      turnId: "t3",
      seqEnd: 6,
      item: {
        type: "assistant_message",
        messageId: "msg-t3",
        text: "Done.\n\n```next-replies\nFresh turn 3\n```",
      },
    },
  ];
  await harness.completeTurn(agentId, "t3", paseo);
  assert.deepEqual(events.at(-1).items, ["Fresh turn 3"]);

  unsub();
  await harness.cleanup();
});

test("when first subscriber fails on older-page lookback during preference refresh, remaining subscriber recovers", async () => {
  const harness = createHarness();
  const agentId = "agent-mr2-04";
  const eventsB = [];
  const beforeAStarted = Promise.withResolvers();
  const beforeAResult = Promise.withResolvers();
  let failBeforeA = false;
  let bTimelineCalls = 0;

  const tailEntries = [
    ...Array.from({ length: 29 }, (_, idx) => ({
      turnId: "t-long",
      seqEnd: 10 + idx,
      item: { type: "tool_call", name: "read_file" },
    })),
    {
      turnId: "t-long",
      seqEnd: 40,
      item: {
        type: "assistant_message",
        messageId: "msg-long-mr2",
        text: "Done.\n\n```next-replies\nLong turn ok\n```",
      },
    },
  ];
  const olderEntries = [
    { turnId: "t-long", seqEnd: 9, item: { type: "user_message", text: "Start long turn" } },
  ];

  const paseoA = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch(query) {
      if (query.direction === "tail") {
        return Promise.resolve({ entries: tailEntries, hasOlder: true, startCursor: 10 });
      }
      if (failBeforeA) {
        failBeforeA = false;
        beforeAStarted.resolve();
        return beforeAResult.promise;
      }
      return Promise.resolve({ entries: olderEntries, hasOlder: false, startCursor: 9 });
    },
  });

  const paseoB = createPaseo({
    refresh: async () => ({ agent: { id: agentId, status: "idle", background: false, labels: {} } }),
    refetch: async (query) => {
      bTimelineCalls += 1;
      if (query.direction === "tail") {
        return { entries: tailEntries, hasOlder: true, startCursor: 10 };
      }
      return { entries: olderEntries, hasOlder: false, startCursor: 9 };
    },
  });

  const { watch } = harness;
  const unsubA = await watch({ agentId }, { paseo: paseoA, push() {} });
  await setImmediate();
  const unsubB = await watch({ agentId }, { paseo: paseoB, push: (ev) => eventsB.push(ev) });
  assert.deepEqual(eventsB.at(-1).items, ["Long turn ok"]);

  // Toggle FollowUps fallback (keeping genUiAutoYield: true so older lookback is required).
  failBeforeA = true;
  harness.setPreferences({ genUiFollowUpsFallback: false });
  await beforeAStarted.promise;

  // Subscriber A disconnects mid-before-page fetch and returns an error -> must fall back to B.
  unsubA();
  beforeAResult.resolve({ error: "disconnected" });
  await setImmediate();

  assert.ok(bTimelineCalls >= 2, `Expected subscriber B to run tail+before lookback, got ${bTimelineCalls}`);
  assert.deepEqual(eventsB.at(-1).items, ["Long turn ok"]);

  unsubB();
  await harness.cleanup();
});
