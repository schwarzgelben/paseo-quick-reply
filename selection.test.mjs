import test from "node:test";
import assert from "node:assert/strict";
import {
  formatSelectedPrompt,
  isSameSelection,
  matchSelectedItems,
  nextOptimisticAfterApply,
  reconcileOptimisticOnPrompt,
  sanitizeSelectedItems,
  toggleSelectedItem,
} from "./shared/selection.ts";

const ITEMS = [
  "Show git diff and summarize changes",
  "Run full test suite and typecheck",
  "Commit the regression tests",
];

test("toggleSelectedItem adds and removes items while preserving click order", () => {
  const first = toggleSelectedItem([], ITEMS[2], ITEMS);
  assert.deepEqual(first, [ITEMS[2]]);

  const second = toggleSelectedItem(first, ITEMS[0], ITEMS);
  assert.deepEqual(second, [ITEMS[2], ITEMS[0]]);
  assert.equal(
    formatSelectedPrompt(second),
    "Commit the regression tests\nShow git diff and summarize changes",
  );

  const removed = toggleSelectedItem(second, ITEMS[2], ITEMS);
  assert.deepEqual(removed, [ITEMS[0]]);

  const cleared = toggleSelectedItem(removed, ITEMS[0], ITEMS);
  assert.deepEqual(cleared, []);
  assert.equal(formatSelectedPrompt(cleared), "");
});

test("toggleSelectedItem ignores stale or unknown candidates", () => {
  const next = toggleSelectedItem(["Old turn item", ITEMS[0], ITEMS[0]], ITEMS[1], ITEMS);
  assert.deepEqual(next, [ITEMS[0], ITEMS[1]]);

  const ignored = toggleSelectedItem([ITEMS[0]], "Not in list", ITEMS);
  assert.deepEqual(ignored, [ITEMS[0]]);
});

test("matchSelectedItems reconstructs single and multi-line selections", () => {
  assert.deepEqual(matchSelectedItems("", ITEMS), []);
  assert.deepEqual(matchSelectedItems("   \n  ", ITEMS), []);
  assert.deepEqual(matchSelectedItems(`  ${ITEMS[1]}  `, ITEMS), [ITEMS[1]]);
  assert.deepEqual(
    matchSelectedItems(`${ITEMS[2]}\n${ITEMS[0]}`, ITEMS),
    [ITEMS[2], ITEMS[0]],
  );
  assert.deepEqual(
    matchSelectedItems(`${ITEMS[0]}\r\n\r\n${ITEMS[1]}\r\n`, ITEMS),
    [ITEMS[0], ITEMS[1]],
  );
});

test("matchSelectedItems returns empty array for custom drafts or duplicates", () => {
  assert.deepEqual(matchSelectedItems("Run something custom", ITEMS), []);
  assert.deepEqual(matchSelectedItems(`${ITEMS[0]}\nAlso check logs`, ITEMS), []);
  assert.deepEqual(matchSelectedItems(`${ITEMS[0]}\n${ITEMS[0]}`, ITEMS), []);
});

test("sanitizeSelectedItems and isSameSelection behave deterministically", () => {
  assert.deepEqual(
    sanitizeSelectedItems([ITEMS[1], "stale", ITEMS[1], ITEMS[0]], ITEMS),
    [ITEMS[1], ITEMS[0]],
  );
  assert.equal(isSameSelection([ITEMS[0], ITEMS[1]], [ITEMS[0], ITEMS[1]]), true);
  assert.equal(isSameSelection([ITEMS[0], ITEMS[1]], [ITEMS[1], ITEMS[0]]), false);
  assert.equal(isSameSelection([ITEMS[0]], []), false);
});

test("rapid Shift+click toggle-off keeps optimistic empty state against delayed draft echo", () => {
  // Composer starts empty. First Shift+click selects ITEMS[0] before host echoes draft.
  let latestPrompt = "";
  const first = nextOptimisticAfterApply({
    currentOptimistic: null,
    nextSelected: toggleSelectedItem([], ITEMS[0], ITEMS),
    latestPrompt,
    items: ITEMS,
  });
  assert.deepEqual(first.optimistic, [ITEMS[0]]);
  assert.equal(first.nextPrompt, ITEMS[0]);

  // Second rapid Shift+click toggles ITEMS[0] back off while latestPrompt is still "".
  const second = nextOptimisticAfterApply({
    currentOptimistic: first.optimistic,
    nextSelected: toggleSelectedItem(first.optimistic ?? [], ITEMS[0], ITEMS),
    latestPrompt,
    items: ITEMS,
  });
  assert.deepEqual(second.optimistic, []);
  assert.equal(second.nextPrompt, "");

  // Host now echoes the stale first write (ITEMS[0]) within the grace window.
  latestPrompt = ITEMS[0];
  const afterStaleEcho = reconcileOptimisticOnPrompt({
    optimistic: second.optimistic,
    trimmedPrompt: latestPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(afterStaleEcho.keepWaiting, true);
  assert.deepEqual(afterStaleEcho.optimistic, []);

  // User Shift+clicks ITEMS[1] before "" echo arrives; must select only ITEMS[1], not ITEMS[0]+ITEMS[1].
  const third = nextOptimisticAfterApply({
    currentOptimistic: afterStaleEcho.optimistic,
    nextSelected: toggleSelectedItem(afterStaleEcho.optimistic ?? [], ITEMS[1], ITEMS),
    latestPrompt,
    items: ITEMS,
  });
  assert.deepEqual(third.optimistic, [ITEMS[1]]);
  assert.equal(third.nextPrompt, ITEMS[1]);

  // Once the host echoes ITEMS[1], optimistic tracking settles back to null.
  const settled = reconcileOptimisticOnPrompt({
    optimistic: third.optimistic,
    trimmedPrompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(settled.keepWaiting, false);
  assert.equal(settled.optimistic, null);
});

test("reconcileOptimisticOnPrompt immediately yields to custom user typing or grace expiry", () => {
  const typed = reconcileOptimisticOnPrompt({
    optimistic: [ITEMS[0]],
    trimmedPrompt: "custom draft",
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(typed.keepWaiting, false);
  assert.equal(typed.optimistic, null);

  const expired = reconcileOptimisticOnPrompt({
    optimistic: [],
    trimmedPrompt: ITEMS[0],
    items: ITEMS,
    withinGrace: false,
  });
  assert.equal(expired.keepWaiting, false);
  assert.equal(expired.optimistic, null);
});
