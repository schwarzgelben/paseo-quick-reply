import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
import { FENCE_LANG } from "./shared/extract.ts";
import {
  shouldDeclineTabForElement,
  shouldHideNextRepliesBlock,
  shouldShowStatusDot,
  shouldShowTabShortcut,
} from "./shared/client-logic.ts";

test("shouldHideNextRepliesBlock hides streaming and valid closed agent blocks only", () => {
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "workspace",
      phase: "streaming",
      closed: false,
      code: "Run tests",
    }),
    false,
  );
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "agent",
      phase: "streaming",
      closed: false,
      code: "Run tests",
    }),
    true,
  );
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "agent",
      phase: "complete",
      closed: true,
      code: "Run tests\nShow diff",
    }),
    true,
  );
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "agent",
      phase: "complete",
      closed: true,
      code: "rm -rf /",
    }),
    false,
  );
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "agent",
      phase: "complete",
      closed: false,
      code: "Run tests\n``",
    }),
    true,
  );
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "agent",
      phase: "complete",
      closed: false,
      code: "Run tests\nrm -rf /",
    }),
    false,
  );
});

test("shouldShowTabShortcut hides Tab hint on touch mobile platforms and when cycling is disabled", () => {
  assert.equal(
    shouldShowTabShortcut({ platform: "web", canTabCycle: true, idx: 0, nextTabIdx: 0 }),
    true,
  );
  assert.equal(
    shouldShowTabShortcut({ platform: "macos", canTabCycle: true, idx: 1, nextTabIdx: 1 }),
    true,
  );
  assert.equal(
    shouldShowTabShortcut({ platform: "web", canTabCycle: false, idx: 0, nextTabIdx: 0 }),
    false,
  );
  assert.equal(
    shouldShowTabShortcut({ platform: "web", canTabCycle: true, idx: 0, nextTabIdx: 1 }),
    false,
  );
  assert.equal(
    shouldShowTabShortcut({ platform: "ios", canTabCycle: true, idx: 0, nextTabIdx: 0 }),
    false,
  );
  assert.equal(
    shouldShowTabShortcut({ platform: "android", canTabCycle: true, idx: 0, nextTabIdx: 0 }),
    false,
  );
});

test("shouldDeclineTabForElement declines terminal and unrelated inputs while allowing composer", () => {
  const makeEl = (tagName, matchedSelectors = [], isContentEditable = false) => ({
    tagName,
    isContentEditable,
    closest: (selector) => (matchedSelectors.includes(selector) ? {} : null),
  });

  assert.equal(shouldDeclineTabForElement(null), false);
  assert.equal(shouldDeclineTabForElement(makeEl("DIV", ["[data-testid='terminal-surface']"])), true);
  assert.equal(shouldDeclineTabForElement(makeEl("DIV", [".xterm"])), true);
  assert.equal(shouldDeclineTabForElement(makeEl("TEXTAREA")), true);
  assert.equal(
    shouldDeclineTabForElement(makeEl("TEXTAREA", ["[data-testid='message-input-root']"])),
    false,
  );
  assert.equal(shouldDeclineTabForElement(makeEl("INPUT")), true);
  assert.equal(shouldDeclineTabForElement(makeEl("SELECT")), true);
  assert.equal(shouldDeclineTabForElement(makeEl("DIV", [], true)), true);
  assert.equal(shouldDeclineTabForElement(makeEl("BODY")), false);
});

test("shouldShowStatusDot respects enabled, setting toggle, and attachment/running state", () => {
  assert.equal(
    shouldShowStatusDot({ enabled: true, attached: true, running: false, showStatusDot: true }),
    true,
  );
  assert.equal(
    shouldShowStatusDot({ enabled: true, attached: false, running: true, showStatusDot: true }),
    true,
  );
  assert.equal(
    shouldShowStatusDot({ enabled: true, attached: true, running: true, showStatusDot: false }),
    false,
  );
  assert.equal(
    shouldShowStatusDot({ enabled: false, attached: true, running: true, showStatusDot: true }),
    false,
  );
  assert.equal(
    shouldShowStatusDot({ enabled: true, attached: false, running: false, showStatusDot: true }),
    false,
  );
});

// Minimal hook host so the real client footer exercises React keys, effects, and cleanup.
let currentInstance;

function depsChanged(prev, next) {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((value, i) => !Object.is(value, next[i]));
}

function createHookHost() {
  const root = { children: new Map(), hooks: [] };

  function unmountInstance(inst) {
    for (const child of inst.children.values()) {
      unmountInstance(child);
    }
    inst.children.clear();
    for (const hook of inst.hooks) {
      hook.cleanup?.();
    }
  }

  function renderNode(node, parentPath, parentInst) {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => renderNode(child, `${parentPath}[${idx}]`, parentInst));
    }
    if (typeof node.type === "function") {
      const key = node.key != null ? `key:${String(node.key)}` : `type:${node.type.name || "anon"}`;
      const id = `${parentPath}/${key}`;
      let inst = parentInst.children.get(id);
      if (inst && inst.type !== node.type) {
        unmountInstance(inst);
        inst = null;
      }
      if (!inst) {
        inst = {
          type: node.type,
          hooks: [],
          children: new Map(),
        };
        parentInst.children.set(id, inst);
      }
      inst.seen = true;
      inst.hookCursor = 0;
      inst.pendingEffects = [];
      for (const child of inst.children.values()) child.seen = false;

      const prevCurrent = currentInstance;
      currentInstance = inst;
      let rendered;
      try {
        rendered = node.type(node.props ?? {});
      } finally {
        currentInstance = prevCurrent;
      }
      const tree = renderNode(rendered, id, inst);

      for (const [childId, child] of inst.children) {
        if (!child.seen) {
          unmountInstance(child);
          inst.children.delete(childId);
        }
      }

      for (const eff of inst.pendingEffects) {
        eff.cleanup?.();
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === "function" ? cleanup : null;
      }
      return tree;
    }

    if (typeof node === "object" && node.props) {
      const rawChildren = node.props.children;
      let renderedChildren = rawChildren;
      if (typeof rawChildren === "function") {
        renderedChildren = renderNode(
          rawChildren({ pressed: false, hovered: false }),
          `${parentPath}/fn`,
          parentInst,
        );
      } else if (rawChildren !== undefined) {
        renderedChildren = renderNode(rawChildren, `${parentPath}/c`, parentInst);
      }
      return {
        ...node,
        props: { ...node.props, children: renderedChildren },
      };
    }
    return node;
  }

  return {
    render: (element) => renderNode(element, "root", root),
    unmount: () => unmountInstance(root),
  };
}

globalThis.__suggestedRepliesClientTest = {
  hooks: {
    useState(initial) {
      const inst = currentInstance;
      const idx = inst.hookCursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push({
          value: typeof initial === "function" ? initial() : initial,
        });
      }
      const slot = inst.hooks[idx];
      const setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      return [slot.value, setter];
    },
    useRef(initial) {
      const inst = currentInstance;
      const idx = inst.hookCursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push({ value: { current: initial } });
      }
      return inst.hooks[idx].value;
    },
    useCallback(fn, deps) {
      const inst = currentInstance;
      const idx = inst.hookCursor++;
      const prev = inst.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.hooks[idx] = { fn, deps };
      }
      return inst.hooks[idx].fn;
    },
    useEffect(fn, deps) {
      const inst = currentInstance;
      const idx = inst.hookCursor++;
      const prev = inst.hooks[idx];
      if (prev && !depsChanged(prev.deps, deps)) return;
      const slot = { fn, deps, cleanup: prev?.cleanup };
      inst.hooks[idx] = slot;
      inst.pendingEffects.push(slot);
    },
  },
  sdkState: null,
};

async function loadClientContribute() {
  const registration = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "react" ||
        specifier === "react/jsx-runtime" ||
        specifier === "react-native" ||
        specifier === "@getpaseo/plugin/client" ||
        specifier === "@getpaseo/plugin/client/ui"
      ) {
        return { shortCircuit: true, url: `qr-test:///${specifier}` };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "qr-test:///react") {
        return {
          shortCircuit: true,
          format: "module",
          source: `
            export const { useState, useRef, useCallback, useEffect } = globalThis.__suggestedRepliesClientTest.hooks;
          `,
        };
      }
      if (url === "qr-test:///react/jsx-runtime") {
        return {
          shortCircuit: true,
          format: "module",
          source: `
            export const Fragment = Symbol.for("react.fragment");
            export function jsx(type, props, key) {
              return { $$typeof: "el", type, props: props ?? {}, key: key ?? null };
            }
            export const jsxs = jsx;
          `,
        };
      }
      if (url === "qr-test:///react-native") {
        return {
          shortCircuit: true,
          format: "module",
          source: `
            export const Platform = { OS: "web", select: (o) => o.web ?? o.default };
            export const StyleSheet = { create: (s) => s };
            export const Easing = { out: (f) => f, in: (f) => f, cubic: () => 0, quad: () => 0 };
            export const Animated = {
              Value: class {
                constructor(v) { this.v = v; }
                setValue(v) { this.v = v; }
                interpolate() { return 0; }
              },
              loop: () => ({ start() {}, stop() {} }),
              sequence: () => ({}),
              timing: () => ({}),
              View: "Animated.View",
            };
            export const View = "View";
            export const Text = "Text";
            export const Pressable = "Pressable";
          `,
        };
      }
      if (url === "qr-test:///@getpaseo/plugin/client") {
        return {
          shortCircuit: true,
          format: "module",
          source: `
            const state = () => globalThis.__suggestedRepliesClientTest.sdkState;
            export const defineTranslations = (spec) => ({
              spec,
              message: (key) => spec.resources.en[key] ?? key,
            });
            export const useTranslation = (bundle) => ({
              t: (key) => bundle.spec.resources.en[key] ?? key,
            });
            export const useAgent = (agentId) => state().agents.get(agentId) ?? null;
            export const useComposers = ({ agentId }) => {
              const c = state().composers.get(agentId);
              return c ? [c] : [];
            };
            export const useRpc = (contract) => async (input) => {
              state().rpcCalls.push({ name: contract.name, input });
              return true;
            };
            export const useSettings = () => state().settings;
            export const useSubscription = (_contract, input, onEvent) => {
              state().onSubRender(input.agentId, onEvent);
              return state().subscriptionStatus;
            };
            export const useActionScope = (scope, opts) => {
              state().scopes.set(scope, Boolean(opts?.active));
              return scope;
            };
            export const useActionHandler = (action, handler, opts) => {
              state().actionHandlers.set(action, { handler, enabled: Boolean(opts?.enabled) });
            };
          `,
        };
      }
      if (url === "qr-test:///@getpaseo/plugin/client/ui") {
        return {
          shortCircuit: true,
          format: "module",
          source: `
            export const Icon = "Icon";
            export const ScrollView = "ScrollView";
            export const SettingsCard = "SettingsCard";
            export const SettingsSection = "SettingsSection";
            export const SettingsSwitch = "SettingsSwitch";
            export const Shortcut = "Shortcut";
          `,
        };
      }
      if (url.endsWith("/index.client.tsx")) {
        const raw = readFileSync(new URL(url), "utf8");
        const compiled = ts.transpileModule(raw, {
          fileName: "index.client.tsx",
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return { shortCircuit: true, format: "module", source: compiled.outputText };
      }
      return nextLoad(url, context);
    },
  });

  try {
    return (await import("./index.client.tsx")).default;
  } finally {
    registration.deregister();
  }
}

const contribute = await loadClientContribute();

function findNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (tree.props?.children !== undefined) {
    findNodes(tree.props.children, predicate, out);
  }
  return out;
}

function collectSuggestionButtons(tree) {
  return findNodes(
    tree,
    (node) =>
      node.props?.accessibilityRole === "button" &&
      typeof node.props.accessibilityState?.selected === "boolean",
  );
}

function findDismissButton(tree) {
  return findNodes(
    tree,
    (node) =>
      node.props?.accessibilityRole === "button" &&
      node.props.accessibilityState?.selected === undefined &&
      typeof node.props.onPress === "function",
  )[0];
}

function findAccessibleStatusIndicators(tree) {
  return findNodes(
    tree,
    (node) =>
      node.props?.accessible === true &&
      node.props?.accessibilityRole === "text" &&
      typeof node.props?.accessibilityLabel === "string" &&
      node.props.accessibilityLabel.length > 0,
  );
}

function createClientFixture(t) {
  const subListeners = new Map();
  const codeBlockRegistrations = [];
  let footerComponent = null;

  const makeComposer = (prompt) => ({
    prompt,
    setPrompt(next) {
      this.prompt = next;
    },
    async focus() {},
  });

  const sdkState = {
    agents: new Map(),
    composers: new Map(),
    scopes: new Map(),
    actionHandlers: new Map(),
    rpcCalls: [],
    subscriptionStatus: { status: "live" },
    settings: {
      status: "ready",
      values: {
        enabled: true,
        showStatusDot: true,
        genUiAutoYield: true,
        genUiFollowUpsFallback: true,
      },
      revision: 1,
      saving: false,
      save: async () => {},
    },
    onSubRender(agentId, onEvent) {
      subListeners.set(agentId, onEvent);
    },
  };

  const client = {
    addCodeBlockRenderer(def) {
      const record = { def, stopped: false };
      codeBlockRegistrations.push(record);
      return () => {
        record.stopped = true;
      };
    },
    addAction() {
      return () => {};
    },
    addKeybinding() {
      return () => {};
    },
    addChatFooterItem({ Component }) {
      footerComponent = Component;
      return () => {};
    },
    addSettingsScreen() {
      return () => {};
    },
  };

  const theme = {
    appearance: "dark",
    fontSize: { sm: 13, code: 13 },
    colors: {
      accent: "#0a0",
      accentForeground: "#fff",
      foreground: "#eee",
      foregroundMuted: "#999",
      border: "#333",
      surface1: "#111",
      surface2: "#222",
    },
  };

  globalThis.__suggestedRepliesClientTest.sdkState = sdkState;
  const host = createHookHost();
  const dispose = contribute(client);
  t.after(async () => {
    host.unmount();
    await dispose();
    globalThis.__suggestedRepliesClientTest.sdkState = null;
  });
  assert.ok(footerComponent, "BoundFooter must be registered");
  return {
    sdkState,
    makeComposer,
    codeBlockRegistrations,
    renderFor(agentId) {
      return host.render({
        type: footerComponent,
        props: { agentId, theme, layout: { platform: "web", compact: false } },
      });
    },
    emit(event) {
      subListeners.get(event.agentId)(event);
    },
  };
}

function makeTurnEvent(agentId, overrides = {}) {
  return {
    agentId,
    turnKey: "turn-1",
    items: ["Run tests", "Show diff"],
    attached: true,
    enabled: true,
    showStatusDot: true,
    ...overrides,
  };
}

test("SuggestedRepliesFooter preserves hand-typed drafts and restores verbatim text on Shift+click toggle-off", (t) => {
  const fixture = createClientFixture(t);
  const composer = fixture.makeComposer("先别提交\nRun tests");
  fixture.sdkState.composers.set("agent-a", composer);
  fixture.sdkState.agents.set("agent-a", { status: "idle" });

  fixture.renderFor("agent-a");
  const firstTurn = makeTurnEvent("agent-a");
  fixture.emit(firstTurn);
  let tree = fixture.renderFor("agent-a");

  const chips = () => collectSuggestionButtons(tree);
  assert.equal(chips().length, 2);
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false);

  // Clicking a suggestion appends below hand-typed text even when its last line matches another candidate.
  chips()[1].props.onPress({ shiftKey: false });
  assert.equal(composer.prompt, "先别提交\nRun tests\nShow diff");

  // Closing an idle agent keeps selection editable and exposes an accessible status indicator.
  fixture.sdkState.agents.set("agent-a", { status: "closed" });
  fixture.emit({ ...firstTurn, items: [...firstTurn.items] });
  tree = fixture.renderFor("agent-a");
  assert.equal(chips()[1].props.accessibilityState.selected, true);
  assert.equal(findAccessibleStatusIndicators(tree).length, 1);

  // Switching chips replaces only the appended suffix while keeping the hand-typed line intact.
  chips()[0].props.onPress({ shiftKey: false });
  assert.equal(composer.prompt, "先别提交\nRun tests\nRun tests");

  // Toggling off via Shift+click restores CRLF and trailing whitespace verbatim.
  const verbatimDraft = "a\r\nb\r\n\r\n   ";
  composer.prompt = verbatimDraft;
  fixture.emit(makeTurnEvent("agent-a", { turnKey: "turn-2" }));
  tree = fixture.renderFor("agent-a");
  chips()[0].props.onPress({ shiftKey: false });
  assert.equal(composer.prompt, `${verbatimDraft}\nRun tests`);
  tree = fixture.renderFor("agent-a");
  chips()[0].props.onPress({ shiftKey: true });
  assert.equal(composer.prompt, verbatimDraft);
});

test("SuggestedRepliesFooter supports Tab cycling on empty drafts, drops provenance on manual edit, and yields after a single option", (t) => {
  const fixture = createClientFixture(t);
  const composer = fixture.makeComposer("");
  fixture.sdkState.composers.set("agent-tab", composer);
  fixture.sdkState.agents.set("agent-tab", { status: "idle" });

  fixture.renderFor("agent-tab");
  fixture.emit(makeTurnEvent("agent-tab"));
  fixture.renderFor("agent-tab");

  assert.equal(fixture.sdkState.scopes.get("suggestions"), true);
  assert.equal(fixture.sdkState.actionHandlers.get("cycle-reply").enabled, true);
  fixture.sdkState.actionHandlers.get("cycle-reply").handler();
  assert.equal(composer.prompt, "Run tests");
  fixture.renderFor("agent-tab");

  // Manual edits drop plugin provenance even if the typed text equals a candidate.
  composer.prompt = "Show diff";
  fixture.renderFor("agent-tab");
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false);
  assert.deepEqual(fixture.sdkState.actionHandlers.get("cycle-reply").handler(), {
    handled: false,
  });
  assert.equal(composer.prompt, "Show diff");

  // A single-item turn inserts once on Tab, then releases Tab back to normal navigation.
  composer.prompt = "";
  fixture.emit(makeTurnEvent("agent-tab", { turnKey: "turn-single", items: ["Only option"] }));
  fixture.renderFor("agent-tab");
  const cycle = fixture.sdkState.actionHandlers.get("cycle-reply").handler;
  cycle();
  assert.equal(composer.prompt, "Only option");
  assert.deepEqual(cycle(), { handled: false });
  fixture.renderFor("agent-tab");
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false);

  composer.prompt = "";
  fixture.renderFor("agent-tab");
  assert.equal(fixture.sdkState.scopes.get("suggestions"), true);
});

test("SuggestedRepliesFooter isolates state across agent switches and clears on subscription close", (t) => {
  const fixture = createClientFixture(t);
  const composerA = fixture.makeComposer("");
  const composerB = fixture.makeComposer("Draft on B");
  fixture.sdkState.composers.set("agent-a", composerA);
  fixture.sdkState.composers.set("agent-b", composerB);
  fixture.sdkState.agents.set("agent-a", { status: "idle" });
  fixture.sdkState.agents.set("agent-b", { status: "idle" });

  fixture.renderFor("agent-a");
  fixture.emit(makeTurnEvent("agent-a"));
  let tree = fixture.renderFor("agent-a");
  assert.equal(collectSuggestionButtons(tree).length, 2);

  // Switching to agent-b remounts via key={agentId} without leaking agent-a chips.
  tree = fixture.renderFor("agent-b");
  assert.equal(collectSuggestionButtons(tree).length, 0);
  assert.equal(composerB.prompt, "Draft on B");

  composerB.prompt = "";
  fixture.emit(makeTurnEvent("agent-b", { turnKey: "turn-b1", items: ["Option B"] }));
  tree = fixture.renderFor("agent-b");
  assert.equal(collectSuggestionButtons(tree).length, 1);
  assert.equal(fixture.sdkState.scopes.get("suggestions"), true);

  fixture.sdkState.subscriptionStatus = { status: "closed" };
  tree = fixture.renderFor("agent-b");
  assert.equal(collectSuggestionButtons(tree).length, 0);
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false);

  fixture.sdkState.subscriptionStatus = { status: "live" };
  tree = fixture.renderFor("agent-b");
  assert.equal(collectSuggestionButtons(tree).length, 0);
  assert.equal(findAccessibleStatusIndicators(tree).length, 0);
});

test("SuggestedRepliesFooter dismisses active turn suggestions and sends dismiss RPC", (t) => {
  const fixture = createClientFixture(t);
  const composer = fixture.makeComposer("Keep this draft");
  fixture.sdkState.composers.set("agent-dismiss", composer);
  fixture.sdkState.agents.set("agent-dismiss", { status: "idle" });

  fixture.renderFor("agent-dismiss");
  fixture.emit(makeTurnEvent("agent-dismiss", { turnKey: "turn-dismiss" }));
  let tree = fixture.renderFor("agent-dismiss");

  assert.equal(collectSuggestionButtons(tree).length, 2);
  const dismissButton = findDismissButton(tree);
  assert.ok(dismissButton, "dismiss button should be rendered alongside chips");
  dismissButton.props.onPress();

  tree = fixture.renderFor("agent-dismiss");
  assert.equal(collectSuggestionButtons(tree).length, 0);
  assert.equal(composer.prompt, "Keep this draft");
  assert.deepEqual(fixture.sdkState.rpcCalls, [
    {
      name: "suggestions.dismiss",
      input: { agentId: "agent-dismiss", turnKey: "turn-dismiss" },
    },
  ]);
});

test("client contribution toggles the next-replies code block renderer with enabled state", (t) => {
  const fixture = createClientFixture(t);
  fixture.sdkState.agents.set("agent-toggle", { status: "idle" });
  assert.equal(fixture.codeBlockRegistrations.length, 1);
  const { def } = fixture.codeBlockRegistrations[0];
  assert.deepEqual(def.languages, [FENCE_LANG]);
  const block = { language: FENCE_LANG, phase: "complete", closed: true, code: "Run tests" };
  assert.ok(def.render({ ...block, context: "agent" }));
  assert.equal(def.render({ ...block, context: "workspace" }), null);

  fixture.renderFor("agent-toggle");
  fixture.emit(makeTurnEvent("agent-toggle", { items: [], attached: false, enabled: false }));
  assert.equal(fixture.codeBlockRegistrations[0].stopped, true);

  fixture.emit(makeTurnEvent("agent-toggle", { turnKey: "turn-reopen", items: ["Back online"], enabled: true }));
  assert.equal(fixture.codeBlockRegistrations.length, 2);
  assert.equal(fixture.codeBlockRegistrations[1].stopped, false);
});

test("SuggestedRepliesFooter preserves Tab cycling and chip replacement across delayed A -> B -> A echoes", (t) => {
  const fixture = createClientFixture(t);
  const queuedEchoes = [];
  const delayedComposer = {
    prompt: "",
    setPrompt(next) {
      queuedEchoes.push(next);
    },
    async focus() {},
  };
  fixture.sdkState.composers.set("agent-delay", delayedComposer);
  fixture.sdkState.agents.set("agent-delay", { status: "idle" });

  const renderDelay = () => fixture.renderFor("agent-delay");
  renderDelay();
  fixture.emit(makeTurnEvent("agent-delay", { turnKey: "turn-delay" }));
  let tree = renderDelay();

  // Press Tab three times before any echo arrives: Run tests -> Show diff -> Run tests.
  const cycle = fixture.sdkState.actionHandlers.get("cycle-reply").handler;
  cycle();
  cycle();
  cycle();
  assert.deepEqual(queuedEchoes, ["Run tests", "Show diff", "Run tests"]);

  for (const echo of queuedEchoes) {
    delayedComposer.prompt = echo;
    tree = renderDelay();
  }

  assert.equal(fixture.sdkState.scopes.get("suggestions"), true);
  const chips = collectSuggestionButtons(tree);
  queuedEchoes.length = 0;
  chips[1].props.onPress({ shiftKey: false });
  assert.deepEqual(queuedEchoes, ["Show diff"]);
});
