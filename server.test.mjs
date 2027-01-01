import test from "node:test";
import assert from "node:assert/strict";
import contribute from "./index.server.ts";
import {
  MAX_TURN_KEY_LEN,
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
  initialPrefs = {},
  readSettings = null,
} = {}) {
  const hooks = new Map();
  const handlers = new Map();
  let settingsListener = null;
  let currentPrefs = {
    enabled: initialEnabled,
    showStatusDot: true,
    genUiAutoYield: true,
    genUiFollowUpsFallback: true,
    ...initialPrefs,
  };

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
    handlers,
    setEnabled(next) {
      currentPrefs = { ...currentPrefs, enabled: next };
      settingsListener?.({ status: "ready", values: { ...currentPrefs } });
    },
    setPreferences(patch) {
      currentPrefs = { ...currentPrefs, ...patch };
      settingsListener?.({ status: "ready", values: { ...currentPrefs } });
    },
    cleanup,
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("in-flight timeline refetch does not overwrite a newer turn", async () => {
  const harness = createHarness();
  const agentId = "agent-turn-race";
  const events = [];
  const refetchStarted = createDeferred();
  const deferredFetch = createDeferred();
  let refetchCount = 0;

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "running", labels: {} } };
          },
          timeline: {
            refetch() {
              refetchCount += 1;
              refetchStarted.resolve();
              return deferredFetch.promise;
            },
          },
        };
      },
    },
  };

  await harness.hooks.get("agent.open.before")({
    request: {
      agentId,
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

  const turnAfterPromise = harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "turn-1",
      outcome: { kind: "completed" },
    },
    { paseo },
  );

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
  const firstStarted = createDeferred();
  const firstFetch = createDeferred();
  const secondFetch = createDeferred();
  let fetchIndex = 0;

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "running", labels: {} } };
          },
          timeline: {
            refetch() {
              fetchIndex += 1;
              if (fetchIndex === 1) {
                firstStarted.resolve();
                return firstFetch.promise;
              }
              return secondFetch.promise;
            },
          },
        };
      },
    },
  };

  const openSession = () =>
    harness.hooks.get("agent.open.before")({
      request: {
        agentId,
        purpose: "interactive",
        background: false,
        labels: {},
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      },
    });

  await openSession();
  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

  const firstTurn = harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "old-turn",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  await firstStarted.promise;

  // Close and reopen the same agentId while the first refetch is still in flight.
  await harness.hooks.get("agent.close.after")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  await openSession();

  const secondTurn = harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "new-turn",
      outcome: { kind: "completed" },
    },
    { paseo },
  );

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
  const refetchStarted = createDeferred();
  const deferredFetch = createDeferred();

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "running", labels: {} } };
          },
          timeline: {
            refetch() {
              refetchStarted.resolve();
              return deferredFetch.promise;
            },
          },
        };
      },
    },
  };

  await harness.hooks.get("agent.open.before")({
    request: {
      agentId,
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

  const turn2 = harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "turn-2",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  await refetchStarted.promise;

  // Late dismiss targeting turn-1 arrives while turn-2 is fetching.
  const dismissed = await harness.handlers.get(suggestionsDismissRpc.name)(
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
  const refreshStarted = createDeferred();
  const deferredRefresh = createDeferred();
  let refetchCalled = 0;

  const paseo = {
    agents: {
      ref() {
        return {
          refresh() {
            refreshStarted.resolve();
            return deferredRefresh.promise;
          },
          timeline: {
            async refetch() {
              refetchCalled += 1;
              return { entries: [] };
            },
          },
        };
      },
    },
  };

  const watchPromise = harness.handlers.get(suggestionsWatchSub.name)(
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
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(refetchCalled, 0);
  unsub();
  await harness.cleanup();
});

test("new subscriber arriving during an in-flight turn.after does not cancel it even when refresh reports idle", async () => {
  const harness = createHarness();
  const agentId = "agent-watch-during-turn-after";
  const events = [];
  const refetchStarted = createDeferred();
  const deferredFetch = createDeferred();
  let refetchCount = 0;

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "idle", labels: {} } };
          },
          timeline: {
            refetch() {
              refetchCount += 1;
              if (refetchCount === 1) {
                refetchStarted.resolve();
                return deferredFetch.promise;
              }
              return Promise.resolve({ error: true });
            },
          },
        };
      },
    },
  };

  await harness.hooks.get("agent.open.before")({
    request: {
      agentId,
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });

  const turnAfter = harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "turn-live",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  await refetchStarted.promise;

  // Subscriber attaches mid-fetch; refresh() returns idle and must not start a competing refetch.
  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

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
  const refreshStarted = createDeferred();
  const deferredRefresh = createDeferred();
  let refetchCalled = 0;

  const paseo = {
    agents: {
      ref() {
        return {
          refresh() {
            refreshStarted.resolve();
            return deferredRefresh.promise;
          },
          timeline: {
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
          },
        };
      },
    },
  };

  const watchPromise = harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await refreshStarted.promise;

  await harness.hooks.get("agent.close.after")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });

  deferredRefresh.resolve({
    agent: { id: agentId, background: false, status: "idle", labels: {} },
  });
  const unsub = await watchPromise;
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(refetchCalled, 0);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("invalidated in-flight refresh does not block subsequent watch recovery after cancel or toggle", async () => {
  for (const mode of ["cancel", "toggle"]) {
    const harness = createHarness();
    const agentId = `agent-${mode}`;
    const firstFetch = createDeferred();
    const firstStarted = createDeferred();
    const secondDone = createDeferred();
    let refetchCalls = 0;

    const paseo = {
      agents: {
        ref() {
          return {
            async refresh() {
              return { agent: { id: agentId, background: false, status: "idle", labels: {} } };
            },
            timeline: {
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
            },
          };
        },
      },
    };

    const watch = harness.handlers.get(suggestionsWatchSub.name);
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
      harness.setEnabled(false);
      harness.setEnabled(true);
    }

    const events = [];
    const unsub2 = await watch({ agentId }, { paseo, push: (ev) => events.push(ev) });
    await secondDone.promise;
    await new Promise((r) => setTimeout(r, 15));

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

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "idle", labels: {} } };
          },
          timeline: {
            async refetch() {
              return { entries: timelineEntries };
            },
          },
        };
      },
    },
  };

  await harness.hooks.get("agent.open.before")({
    request: {
      agentId,
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });

  const firstEvents = [];
  const watch = harness.handlers.get(suggestionsWatchSub.name);
  const unsub1 = await watch(
    { agentId },
    { paseo, push: (ev) => firstEvents.push(ev) },
  );

  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "turn-abc",
      outcome: { kind: "completed" },
    },
    { paseo },
  );

  const loaded = firstEvents.at(-1);
  assert.deepEqual(loaded.items, ["Run check"]);
  assert.equal(loaded.turnKey, "turn-abc");

  const dismiss = harness.handlers.get(suggestionsDismissRpc.name);
  assert.equal(await dismiss({ agentId, turnKey: loaded.turnKey }, { paseo }), true);
  unsub1();

  // Resubscribe to idle session without turnId -> must produce same turnKey and stay dismissed.
  const secondEvents = [];
  const unsub2 = await watch(
    { agentId },
    { paseo, push: (ev) => secondEvents.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(secondEvents.at(-1).items, []);
  unsub2();
  await harness.cleanup();
});

test("skips paseo-bots delegated sessions across open, turn.after, and watch", async () => {
  const harness = createHarness();
  const agentId = "bot-delegated-1";
  let refetchCalled = 0;

  const paseo = {
    agents: {
      ref() {
        return {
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
          timeline: {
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
          },
        };
      },
    },
  };

  const openRes = await harness.hooks.get("agent.open.before")({
    request: {
      agentId,
      purpose: "interactive",
      background: false,
      labels: { "paseo-bots.asked-by": "bot-leader" },
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });
  assert.equal(openRes, undefined);

  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    { paseo },
  );

  const events = [];
  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(refetchCalled, 0);
  assert.equal(events.at(-1).attached, false);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("agent.open.before injects GenUI coordination only when GenUI is active", async () => {
  const harness = createHarness();

  const plainRes = await harness.hooks.get("agent.open.before")({
    request: {
      agentId: "agent-plain",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
      tools: [],
    },
  });
  assert.deepEqual(plainRes.appendSystemPrompt, [SYSTEM_INSTRUCTION]);

  const toolRes = await harness.hooks.get("agent.open.before")({
    request: {
      agentId: "agent-genui-tool",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
      tools: [{ name: GENUI_RENDER_TOOL }],
    },
  });
  assert.deepEqual(toolRes.appendSystemPrompt, [
    `${SYSTEM_INSTRUCTION}\n${GENUI_COORDINATION_INSTRUCTION}`,
  ]);

  const promptRes = await harness.hooks.get("agent.open.before")({
    request: {
      agentId: "agent-genui-prompt",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [`${GENUI_PROMPT_MARKER}\n# Inline UI`],
      tools: [],
    },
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

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "running", labels: {} } };
          },
          timeline: {
            async refetch() {
              return { entries };
            },
          },
        };
      },
    },
  };

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t2",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t3",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  assert.deepEqual(events.at(-1).items, []);

  unsub();
  await harness.cleanup();
});

test("preserves previous turn suggestions across [genui] autoRepair unless repaired UI is interactive", async () => {
  const harness = createHarness();
  const agentId = "agent-genui-repair";
  const events = [];
  let entries = [];

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "idle", labels: {} } };
          },
          timeline: {
            async refetch() {
              return { entries };
            },
          },
        };
      },
    },
  };

  await harness.hooks.get("agent.open.before")({
    request: {
      agentId,
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
      tools: [{ name: GENUI_RENDER_TOOL }],
    },
  });

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t2",
      outcome: { kind: "completed" },
    },
    { paseo },
  );

  assert.deepEqual(events.at(-1).items, ["Check logs", "Run tests"]);
  assert.equal(events.at(-1).turnKey, "msg-orig");

  // Dismissing the preserved turnKey keeps it dismissed even on subsequent watch recovery.
  assert.equal(
    await harness.handlers.get(suggestionsDismissRpc.name)({ agentId, turnKey: "msg-orig" }, { paseo }),
    true,
  );
  unsub();

  const eventsAfterResub = [];
  const unsub2 = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => eventsAfterResub.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(eventsAfterResub.at(-1).items, []);
  unsub2();

  // If the repaired ui block turns out to be interactive, yield instead of restoring old suggestions.
  const events3 = [];
  const unsub3 = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId: "agent-genui-repair-interactive" },
    {
      paseo: {
        agents: {
          ref() {
            return {
              async refresh() {
                return {
                  agent: {
                    id: "agent-genui-repair-interactive",
                    background: false,
                    status: "idle",
                    labels: {},
                  },
                };
              },
              timeline: {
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
              },
            };
          },
        },
      },
      push: (ev) => events3.push(ev),
    },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(events3.at(-1).items, []);

  unsub3();
  await harness.cleanup();
});

test("falls back to GenUI FollowUps from ui fences or render_ui blocks when next-replies is absent", async () => {
  const harness = createHarness();
  const agentId = "agent-genui-followups";
  const events = [];
  let entries = [];

  const paseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return { agent: { id: agentId, background: false, status: "idle", labels: {} } };
          },
          timeline: {
            async refetch() {
              return { entries };
            },
          },
        };
      },
    },
  };

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );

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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  assert.deepEqual(events.at(-1).items, ["Check coverage", "Run lint"]);
  assert.equal(events.at(-1).turnKey, "genui-render-1");
  assert.equal(events.at(-1).attached, false);

  // Dismissing the render_ui turnKey persists across resubscribe.
  assert.equal(
    await harness.handlers.get(suggestionsDismissRpc.name)(
      { agentId, turnKey: "genui-render-1" },
      { paseo },
    ),
    true,
  );
  unsub();

  const resubEvents = [];
  const unsub2 = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => resubEvents.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 15));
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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t2",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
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
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t3",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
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
  const unsub1 = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId: agentAttached },
    { paseo, push: (ev) => attachedEvents.push(ev) },
  );
  const unattachedEvents = [];
  const unsub2 = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId: agentUnattached },
    { paseo, push: (ev) => unattachedEvents.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 20));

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

  const paseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: agentId, status: "idle", background: false, labels: {} },
          }),
          timeline: {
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
          },
        };
      },
    },
  };

  const events = [];
  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 25));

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

  const paseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: agentId, status: "idle", background: false, labels: {} },
          }),
          timeline: {
            refetch: async () => ({ entries }),
          },
        };
      },
    },
  };

  const events = [];
  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.at(-1).showStatusDot, true);
  assert.deepEqual(events.at(-1).items, []);

  // Turning off status dot updates subscribers immediately.
  harness.setPreferences({ showStatusDot: false });
  assert.equal(events.at(-1).showStatusDot, false);

  // Turning off genUiAutoYield refreshes idle subscribers and exposes next-replies.
  harness.setPreferences({ genUiAutoYield: false });
  await new Promise((r) => setTimeout(r, 20));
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
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events.at(-1).items, []);

  harness.setPreferences({ genUiFollowUpsFallback: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events.at(-1).items, ["Follow up A"]);

  unsub();
  await harness.cleanup();
});

test("H3: watch and dismiss verify caller visibility before returning or mutating cached state", async () => {
  const harness = createHarness();
  const agentId = "agent-scoped";
  const authorizedEvents = [];
  const unauthorizedEvents = [];

  const authorizedPaseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: agentId, status: "idle", background: false, labels: {} },
          }),
          timeline: {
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
          },
        };
      },
    },
  };

  let unauthorizedRefreshCalls = 0;
  const unauthorizedPaseo = {
    agents: {
      ref() {
        return {
          refresh: async () => {
            unauthorizedRefreshCalls += 1;
            throw new Error("forbidden");
          },
          timeline: {
            refetch: async () => {
              throw new Error("should not reach timeline");
            },
          },
        };
      },
    },
  };

  const watch = harness.handlers.get(suggestionsWatchSub.name);
  const dismiss = harness.handlers.get(suggestionsDismissRpc.name);

  // Populate cache via authorized turn.after.
  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    { paseo: authorizedPaseo },
  );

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

test("M1: cold-start open waits for settings.read(), ignores stale read after subscribe, and fails closed on read error", async () => {
  // 1. Delayed settings.read() returning disabled prevents cold-start prompt injection.
  const readDeferred = createDeferred();
  const harness = createHarness({
    initialEnabled: false,
    readSettings: () => readDeferred.promise,
  });
  const openPromise = harness.hooks.get("agent.open.before")({
    request: {
      agentId: "agent-cold",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });
  readDeferred.resolve({
    status: "ready",
    values: {
      enabled: false,
      showStatusDot: true,
      genUiAutoYield: true,
      genUiFollowUpsFallback: true,
    },
  });
  const opened = await openPromise;
  assert.equal(opened, undefined);
  await harness.cleanup();

  // 2. Late settings.read() does not overwrite a newer subscribe() update.
  const lateRead = createDeferred();
  const harness2 = createHarness({
    initialEnabled: true,
    readSettings: () => lateRead.promise,
  });
  harness2.setEnabled(false);
  lateRead.resolve({
    status: "ready",
    values: {
      enabled: true,
      showStatusDot: true,
      genUiAutoYield: true,
      genUiFollowUpsFallback: true,
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  const opened2 = await harness2.hooks.get("agent.open.before")({
    request: {
      agentId: "agent-late-read",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });
  assert.equal(opened2, undefined);
  await harness2.cleanup();

  // 3. Rejected settings.read() fails closed (no prompt injection).
  const harness3 = createHarness({
    readSettings: () => Promise.reject(new Error("settings store unavailable")),
  });
  const opened3 = await harness3.hooks.get("agent.open.before")({
    request: {
      agentId: "agent-read-fail",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { appendSystemPrompt: true },
      appendSystemPrompt: [],
    },
  });
  assert.equal(opened3, undefined);
  await harness3.cleanup();
});

test("M2 & M3: preference refresh respects turn.before races and background eligibility", async () => {
  // M2: toggling GenUI preference while turn.before fires must not restore old suggestions.
  const harness = createHarness();
  const agentId = "agent-pref-race";
  const events = [];
  let refreshCount = 0;
  let timelineFetches = 0;
  const secondRefreshStarted = createDeferred();
  const secondRefresh = createDeferred();

  const paseo = {
    agents: {
      ref() {
        return {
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
          timeline: {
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
          },
        };
      },
    },
  };

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  harness.setPreferences({ genUiAutoYield: false });
  await secondRefreshStarted.promise;

  // New turn starts before preference refresh resolves.
  await harness.hooks.get("agent.turn.before")({
    agent: { id: agentId, background: false, parentAgentId: null },
  });
  secondRefresh.resolve({
    agent: { id: agentId, status: "idle", background: false, labels: {} },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(timelineFetches, 0);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();

  // M3: background agent subscribed while disabled must not fetch when re-enabled.
  const harnessBg = createHarness({ initialEnabled: false });
  let bgTimelineFetches = 0;
  const bgPaseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: "agent-bg", status: "idle", background: true, labels: {} },
          }),
          timeline: {
            refetch: async () => {
              bgTimelineFetches += 1;
              return { entries: [] };
            },
          },
        };
      },
    },
  };
  const bgEvents = [];
  const bgUnsub = await harnessBg.handlers.get(suggestionsWatchSub.name)(
    { agentId: "agent-bg" },
    { paseo: bgPaseo, push: (ev) => bgEvents.push(ev) },
  );
  harnessBg.setEnabled(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bgTimelineFetches, 0);
  assert.deepEqual(bgEvents.at(-1).items, []);
  bgUnsub();
  await harnessBg.cleanup();
});

test("M4: toggling GenUI settings while unsubscribed invalidates cached suggestions for future subscribers", async () => {
  const harness = createHarness();
  const agentId = "agent-offline-pref";
  let refetchCount = 0;
  const paseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: agentId, status: "idle", background: false, labels: {} },
          }),
          timeline: {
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
          },
        };
      },
    },
  };

  await harness.hooks.get("agent.turn.after")(
    {
      agent: { id: agentId, background: false, parentAgentId: null },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  assert.equal(refetchCount, 1);

  // Toggle FollowUps fallback off while nobody is subscribed.
  harness.setPreferences({ genUiFollowUpsFallback: false });

  // Resubscribe -> must NOT receive stale cached fallback; must recompute empty.
  const events = [];
  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(refetchCount, 2);
  assert.deepEqual(events.at(-1).items, []);
  unsub();
  await harness.cleanup();
});

test("M5: failed initial push cleans up subscriber and multi-client unsubscribe falls back to remaining caller", async () => {
  const harness = createHarness();
  const agentId = "agent-sub-cleanup";
  const makePaseo = (onRefresh) => ({
    agents: {
      ref() {
        return {
          refresh: async () => {
            onRefresh?.();
            return { agent: { id: agentId, status: "idle", background: false, labels: {} } };
          },
          timeline: {
            refetch: async () => ({ entries: [] }),
          },
        };
      },
    },
  });

  const watch = harness.handlers.get(suggestionsWatchSub.name);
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
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client1Refreshes, 2);
  assert.equal(client2Refreshes, 1);

  unsub1();
  await harness.cleanup();
});

test("M8: long tool-call turn walks older timeline page to detect interactive GenUI Form and auto-yield", async () => {
  const harness = createHarness();
  const agentId = "agent-long-genui-turn";
  const events = [];
  const fetchDirs = [];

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
        messageId: "msg-long-tail",
        text: "Finished.\n\n```next-replies\nShould yield to earlier Form\n```",
      },
    },
  ];
  const olderEntries = [
    { turnId: "t-long", seqEnd: 8, item: { type: "user_message", text: "Fill form" } },
    {
      turnId: "t-long",
      seqEnd: 9,
      item: {
        type: "plugin",
        pluginId: GENUI_PLUGIN_ID,
        kind: GENUI_BLOCK_KIND,
        data: { language: "ui", code: 'Card("Approval", [Form([Input($a)], submit: "Send")])' },
      },
    },
  ];

  const paseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: agentId, status: "idle", background: false, labels: {} },
          }),
          timeline: {
            refetch: async (query) => {
              fetchDirs.push(query.direction);
              if (query.direction === "tail") {
                return { entries: tailEntries, hasOlder: true, startCursor: 10 };
              }
              return { entries: olderEntries, hasOlder: false, startCursor: 8 };
            },
          },
        };
      },
    },
  };

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(fetchDirs, ["tail", "before"]);
  assert.deepEqual(events.at(-1).items, []);
  assert.equal(events.at(-1).attached, true);

  unsub();
  await harness.cleanup();
});

test("L1: turnKey is bounded to MAX_TURN_KEY_LEN and dismiss rejects empty turnKey", async () => {
  const harness = createHarness();
  const agentId = "agent-turnkey-contract";
  const events = [];
  const hugeId = `msg-${"x".repeat(320)}`;

  const paseo = {
    agents: {
      ref() {
        return {
          refresh: async () => ({
            agent: { id: agentId, status: "idle", background: false, labels: {} },
          }),
          timeline: {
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
          },
        };
      },
    },
  };

  const unsub = await harness.handlers.get(suggestionsWatchSub.name)(
    { agentId },
    { paseo, push: (ev) => events.push(ev) },
  );
  await new Promise((r) => setTimeout(r, 20));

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
  const dismiss = harness.handlers.get(suggestionsDismissRpc.name);
  assert.equal(await dismiss({ agentId, turnKey: "" }, { paseo }), false);
  assert.deepEqual(events.at(-1).items, ["Next step"]);

  // Matching bounded turnKey dismisses cleanly.
  assert.equal(await dismiss({ agentId, turnKey: latest.turnKey }, { paseo }), true);
  assert.deepEqual(events.at(-1).items, []);

  unsub();
  await harness.cleanup();
});
