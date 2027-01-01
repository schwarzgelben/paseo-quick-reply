import test from "node:test";
import assert from "node:assert/strict";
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
