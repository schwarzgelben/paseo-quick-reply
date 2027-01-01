import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  shouldDeclineTabForElement,
  shouldHideNextRepliesBlock,
  shouldShowStatusDot,
  shouldShowTabShortcut,
} from "./shared/client-logic.ts";

test("shouldHideNextRepliesBlock hides streaming and valid closed agent blocks only", () => {
  assert.equal(
    shouldHideNextRepliesBlock({
      context: "file",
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

test("shouldShowTabShortcut hides Tab hint on touch mobile platforms", () => {
  assert.equal(
    shouldShowTabShortcut({ platform: "web", canTabCycle: true, idx: 0, nextTabIdx: 0 }),
    true,
  );
  assert.equal(
    shouldShowTabShortcut({ platform: "macos", canTabCycle: true, idx: 1, nextTabIdx: 1 }),
    true,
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
  assert.equal(shouldDeclineTabForElement(makeEl("TEXTAREA", [".xterm"])), true);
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

// ---------------------------------------------------------------------------
// Real index.client.tsx React lifecycle & interaction harness
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientTestRuntime = {
  currentInstance: null,
  host: null,
};

function createHookHost() {
  let rootInstance = null;
  const instances = new Map();

  function depsChanged(prev, next) {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function unmountInstance(inst) {
    if (!inst) return;
    for (const child of inst.children.values()) {
      unmountInstance(child);
    }
    inst.children.clear();
    for (const hook of inst.hooks) {
      if (hook && hook.kind === "effect" && typeof hook.cleanup === "function") {
        hook.cleanup();
        hook.cleanup = null;
      }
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
      let inst = parentInst ? parentInst.children.get(id) : instances.get(id);
      if (inst && inst.type !== node.type) {
        unmountInstance(inst);
        inst = null;
      }
      if (!inst) {
        inst = {
          id,
          type: node.type,
          hooks: [],
          hookCursor: 0,
          pendingEffects: [],
          children: new Map(),
        };
        if (parentInst) parentInst.children.set(id, inst);
        else instances.set(id, inst);
      }
      inst.seen = true;
      inst.hookCursor = 0;
      inst.pendingEffects = [];
      for (const child of inst.children.values()) child.seen = false;

      const prevCurrent = clientTestRuntime.currentInstance;
      clientTestRuntime.currentInstance = inst;
      let rendered;
      try {
        rendered = node.type(node.props ?? {});
      } finally {
        clientTestRuntime.currentInstance = prevCurrent;
      }
      const tree = renderNode(rendered, id, inst);

      for (const [childId, child] of Array.from(inst.children.entries())) {
        if (!child.seen) {
          unmountInstance(child);
          inst.children.delete(childId);
        }
      }

      for (const eff of inst.pendingEffects) {
        if (typeof eff.cleanup === "function") {
          eff.cleanup();
          eff.cleanup = null;
        }
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === "function" ? cleanup : null;
      }
      inst.pendingEffects = [];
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
    depsChanged,
    render(element) {
      const rootKey = element.key != null ? `key:${String(element.key)}` : `type:${element.type.name || "root"}`;
      const prevRootId = rootInstance?.id;
      const nextRootId = `root/${rootKey}`;
      if (rootInstance && prevRootId !== nextRootId) {
        unmountInstance(rootInstance);
        instances.delete(prevRootId);
        rootInstance = null;
      }
      const tree = renderNode(element, "root", null);
      rootInstance = instances.get(nextRootId) ?? null;
      return tree;
    },
    unmount() {
      for (const inst of instances.values()) {
        unmountInstance(inst);
      }
      instances.clear();
      rootInstance = null;
    },
  };
}

globalThis.__quickReplyClientTest = {
  runtime: clientTestRuntime,
  hooks: {
    useState(initial) {
      const inst = clientTestRuntime.currentInstance;
      const idx = inst.hookCursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push({
          kind: "state",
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
      const inst = clientTestRuntime.currentInstance;
      const idx = inst.hookCursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push({ kind: "ref", value: { current: initial } });
      }
      return inst.hooks[idx].value;
    },
    useCallback(fn, deps) {
      const inst = clientTestRuntime.currentInstance;
      const idx = inst.hookCursor++;
      const prev = inst.hooks[idx];
      if (!prev || clientTestRuntime.host.depsChanged(prev.deps, deps)) {
        inst.hooks[idx] = { kind: "callback", fn, deps };
      }
      return inst.hooks[idx].fn;
    },
    useEffect(fn, deps) {
      const inst = clientTestRuntime.currentInstance;
      const idx = inst.hookCursor++;
      const prev = inst.hooks[idx];
      if (!prev) {
        const slot = { kind: "effect", fn, deps, cleanup: null };
        inst.hooks.push(slot);
        inst.pendingEffects.push(slot);
      } else if (clientTestRuntime.host.depsChanged(prev.deps, deps)) {
        prev.fn = fn;
        prev.deps = deps;
        inst.pendingEffects.push(prev);
      }
    },
  },
  sdkState: null,
};

let clientModulePromise = null;
function loadClientContribute() {
  if (clientModulePromise) return clientModulePromise;

  registerHooks({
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
      if (specifier === "./index.client.tsx") {
        return {
          shortCircuit: true,
          url: new URL("./index.client.tsx", import.meta.url).href,
        };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "qr-test:///react") {
        return {
          shortCircuit: true,
          format: "module",
          source: `
            const hooks = globalThis.__quickReplyClientTest.hooks;
            export const Fragment = Symbol.for("react.fragment");
            export const useState = (...a) => hooks.useState(...a);
            export const useRef = (...a) => hooks.useRef(...a);
            export const useCallback = (...a) => hooks.useCallback(...a);
            export const useEffect = (...a) => hooks.useEffect(...a);
            export default { Fragment, useState, useRef, useCallback, useEffect };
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
            const state = () => globalThis.__quickReplyClientTest.sdkState;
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
            export const useRpc = (contract) => (input) => state().rpc(contract.name, input);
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
        const raw = readFileSync(path.join(__dirname, "index.client.tsx"), "utf8");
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

  clientModulePromise = import("./index.client.tsx").then((mod) => mod.default);
  return clientModulePromise;
}

function collectNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) {
    for (const item of tree) collectNodes(item, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (tree.props?.children !== undefined) {
    collectNodes(tree.props.children, predicate, out);
  }
  return out;
}

function createClientFixture() {
  const composers = new Map();
  const agents = new Map();
  const scopes = new Map();
  const actionHandlers = new Map();
  const rpcCalls = [];
  const subListeners = new Map();
  const codeBlockRegistrations = [];
  let footerComponent = null;

  const makeComposer = (initialPrompt = "") => {
    const composer = {
      prompt: initialPrompt,
      setPromptCalls: [],
      focusCalls: [],
      setPrompt(next) {
        composer.setPromptCalls.push(next);
        composer.prompt = next;
      },
      async focus(opts) {
        composer.focusCalls.push(opts);
      },
    };
    return composer;
  };

  const sdkState = {
    agents,
    composers,
    scopes,
    actionHandlers,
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
    async rpc(method, input) {
      rpcCalls.push({ method, input });
      return true;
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

  return {
    sdkState,
    client,
    theme,
    makeComposer,
    rpcCalls,
    codeBlockRegistrations,
    getFooter: () => footerComponent,
    emit(event) {
      subListeners.get(event.agentId)?.(event);
    },
  };
}

test("QuickReplyFooter preserves hand-typed drafts, isolates agent switches, and clears on subscription close", async () => {
  const contribute = await loadClientContribute();
  const fixture = createClientFixture();
  globalThis.__quickReplyClientTest.sdkState = fixture.sdkState;
  const host = createHookHost();
  clientTestRuntime.host = host;

  const dispose = contribute(fixture.client);
  const Footer = fixture.getFooter();
  assert.ok(Footer, "BoundFooter must be registered");
  assert.equal(fixture.codeBlockRegistrations.length, 1);

  const composerA = fixture.makeComposer("先别提交\nRun tests");
  const composerB = fixture.makeComposer("Draft on B");
  fixture.sdkState.composers.set("agent-a", composerA);
  fixture.sdkState.composers.set("agent-b", composerB);
  fixture.sdkState.agents.set("agent-a", { status: "idle" });
  fixture.sdkState.agents.set("agent-b", { status: "idle" });

  const renderFor = (agentId) =>
    host.render({
      $$typeof: "el",
      type: Footer,
      key: null,
      props: {
        agentId,
        theme: fixture.theme,
        layout: { platform: "web", compact: false },
      },
    });

  // Mount agent-a and deliver candidates including "Run tests" (which matches user's hand-typed last line).
  renderFor("agent-a");
  fixture.emit({
    agentId: "agent-a",
    turnKey: "turn-1",
    items: ["Run tests", "Show diff"],
    attached: true,
    enabled: true,
    showStatusDot: true,
  });
  let tree = renderFor("agent-a");

  // Clicking "Show diff" preserves user's hand-typed "Run tests" line and appends below it.
  const chips = () =>
    collectNodes(
      tree,
      (n) => n.type === "Pressable" && n.props.accessibilityLabel !== "Dismiss quick replies",
    );
  assert.equal(chips().length, 2);
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false); // custom draft disables Tab
  chips()[1].props.onPress({ shiftKey: false });
  assert.equal(composerA.prompt, "先别提交\nRun tests\nShow diff");
  tree = renderFor("agent-a");

  // Switching to "Run tests" replaces only the appended suffix; hand-typed line remains intact.
  chips()[0].props.onPress({ shiftKey: false });
  assert.equal(composerA.prompt, "先别提交\nRun tests\nRun tests");
  tree = renderFor("agent-a");

  // Toggling off with Shift+click restores verbatim CRLF + trailing spaces draft on a fresh turn.
  const verbatimDraft = "a\r\nb\r\n\r\n   ";
  composerA.prompt = verbatimDraft;
  fixture.emit({
    agentId: "agent-a",
    turnKey: "turn-2",
    items: ["Run tests", "Show diff"],
    attached: true,
    enabled: true,
    showStatusDot: true,
  });
  tree = renderFor("agent-a");
  chips()[0].props.onPress({ shiftKey: false });
  assert.equal(composerA.prompt, `${verbatimDraft}\nRun tests`);
  tree = renderFor("agent-a");
  chips()[0].props.onPress({ shiftKey: true });
  assert.equal(composerA.prompt, verbatimDraft);
  tree = renderFor("agent-a");

  // Empty composer supports Tab cycling; hand-typed text identical to a candidate declines Tab.
  composerA.prompt = "";
  tree = renderFor("agent-a");
  assert.equal(fixture.sdkState.scopes.get("suggestions"), true);
  fixture.sdkState.actionHandlers.get("cycle-reply").handler();
  assert.equal(composerA.prompt, "Run tests");
  tree = renderFor("agent-a");

  composerA.prompt = "Show diff"; // manual edit drops plugin provenance
  tree = renderFor("agent-a");
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false);
  assert.deepEqual(fixture.sdkState.actionHandlers.get("cycle-reply").handler(), {
    handled: false,
  });

  // Switching to agent-b immediately remounts via key={agentId} with zero stale agent-a chips.
  tree = renderFor("agent-b");
  assert.equal(chips().length, 0);
  assert.equal(composerB.prompt, "Draft on B");

  // When subscription enters closed/error, chips clear and Tab scope disables immediately.
  fixture.emit({
    agentId: "agent-b",
    turnKey: "turn-b1",
    items: ["Option B"],
    attached: true,
    enabled: true,
    showStatusDot: true,
  });
  tree = renderFor("agent-b");
  assert.equal(chips().length, 1);

  fixture.sdkState.subscriptionStatus = { status: "closed" };
  tree = renderFor("agent-b");
  assert.equal(chips().length, 0);
  assert.equal(fixture.sdkState.scopes.get("suggestions"), false);

  // Disabling via event unregisters the code block renderer; re-enabling re-registers it.
  fixture.sdkState.subscriptionStatus = { status: "live" };
  fixture.emit({
    agentId: "agent-b",
    turnKey: "turn-b2",
    items: [],
    attached: false,
    enabled: false,
    showStatusDot: true,
  });
  assert.equal(fixture.codeBlockRegistrations[0].stopped, true);
  fixture.emit({
    agentId: "agent-b",
    turnKey: "turn-b3",
    items: ["Back online"],
    attached: true,
    enabled: true,
    showStatusDot: true,
  });
  assert.equal(fixture.codeBlockRegistrations.length, 2);

  host.unmount();
  await dispose();
});

test("QuickReplyFooter preserves Tab cycling and chip replacement across delayed A -> B -> A echoes", async () => {
  const contribute = await loadClientContribute();
  const fixture = createClientFixture();
  globalThis.__quickReplyClientTest.sdkState = fixture.sdkState;
  const host = createHookHost();
  clientTestRuntime.host = host;

  const dispose = contribute(fixture.client);
  const Footer = fixture.getFooter();

  // Delayed-echo composer: setPrompt records queued writes without updating composer.prompt yet.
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

  const renderDelay = () =>
    host.render({
      $$typeof: "el",
      type: Footer,
      key: null,
      props: {
        agentId: "agent-delay",
        theme: fixture.theme,
        layout: { platform: "web", compact: false },
      },
    });

  renderDelay();
  fixture.emit({
    agentId: "agent-delay",
    turnKey: "turn-delay",
    items: ["Run tests", "Show diff"],
    attached: true,
    enabled: true,
    showStatusDot: true,
  });
  let tree = renderDelay();

  // Press Tab three times before any echo arrives: Run tests -> Show diff -> Run tests.
  fixture.sdkState.actionHandlers.get("cycle-reply").handler();
  fixture.sdkState.actionHandlers.get("cycle-reply").handler();
  fixture.sdkState.actionHandlers.get("cycle-reply").handler();
  assert.deepEqual(queuedEchoes, ["Run tests", "Show diff", "Run tests"]);

  // Deliver all three delayed echoes in order.
  for (const echo of queuedEchoes) {
    delayedComposer.prompt = echo;
    tree = renderDelay();
  }

  // Provenance must survive: Tab scope stays active and clicking Show diff replaces instead of appending.
  assert.equal(fixture.sdkState.scopes.get("suggestions"), true);
  const chips = collectNodes(
    tree,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel !== "Dismiss quick replies",
  );
  queuedEchoes.length = 0;
  chips[1].props.onPress({ shiftKey: false });
  assert.deepEqual(queuedEchoes, ["Show diff"]);

  host.unmount();
  await dispose();
});
