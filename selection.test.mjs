import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDraftSelection,
  composePrompt,
  reconcileDraftOnPrompt,
  resolveEffectiveDraft,
  sanitizeSelectedItems,
  settleDraftAfterGrace,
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
    composePrompt("", second),
    "Commit the regression tests\nShow git diff and summarize changes",
  );

  const removed = toggleSelectedItem(second, ITEMS[2], ITEMS);
  assert.deepEqual(removed, [ITEMS[0]]);

  const cleared = toggleSelectedItem(removed, ITEMS[0], ITEMS);
  assert.deepEqual(cleared, []);
  assert.equal(composePrompt("", cleared), "");
});

test("toggleSelectedItem and sanitizeSelectedItems ignore stale or duplicate candidates", () => {
  const next = toggleSelectedItem(["Old turn item", ITEMS[0], ITEMS[0]], ITEMS[1], ITEMS);
  assert.deepEqual(next, [ITEMS[0], ITEMS[1]]);

  const ignored = toggleSelectedItem([ITEMS[0]], "Not in list", ITEMS);
  assert.deepEqual(ignored, [ITEMS[0]]);

  assert.deepEqual(
    sanitizeSelectedItems([ITEMS[1], "stale", ITEMS[1], ITEMS[0]], ITEMS),
    [ITEMS[1], ITEMS[0]],
  );
});

test("hand-typed draft whose last line matches a candidate is preserved verbatim on click", () => {
  const handTyped = `先别提交\n${ITEMS[1]}`;

  assert.deepEqual(resolveEffectiveDraft(null, handTyped, ITEMS), {
    baseDraft: handTyped,
    selected: [],
    isManaged: false,
  });

  const clicked = applyDraftSelection({
    currentManaged: null,
    currentPrompt: handTyped,
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  assert.equal(clicked.nextPrompt, `${handTyped}\n${ITEMS[0]}`);

  const settled = reconcileDraftOnPrompt({
    managed: clicked.managed,
    prompt: clicked.nextPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(settled.keepWaiting, false);
  assert.deepEqual(resolveEffectiveDraft(settled.managed, clicked.nextPrompt, ITEMS), {
    baseDraft: handTyped,
    selected: [ITEMS[0]],
    isManaged: true,
  });

  const switched = applyDraftSelection({
    currentManaged: settled.managed,
    currentPrompt: clicked.nextPrompt,
    nextSelected: [ITEMS[2]],
    items: ITEMS,
  });
  assert.equal(switched.nextPrompt, `${handTyped}\n${ITEMS[2]}`);

  assert.deepEqual(resolveEffectiveDraft(null, ITEMS[0], ITEMS), {
    baseDraft: ITEMS[0],
    selected: [],
    isManaged: false,
  });
});

test("composePrompt and toggling all selections off restore original draft byte-for-byte", () => {
  const cases = [
    {
      original: "a\r\nb\r\n\r\n   ",
      appended: `a\r\nb\r\n\r\n   \n${ITEMS[0]}`,
      multi: `a\r\nb\r\n\r\n   \n${ITEMS[0]}\n${ITEMS[2]}`,
    },
    {
      original: "先别推送\n",
      appended: `先别推送\n${ITEMS[0]}`,
      multi: `先别推送\n${ITEMS[0]}\n${ITEMS[2]}`,
    },
    {
      original: "先别推送\r\n",
      appended: `先别推送\r\n${ITEMS[0]}`,
      multi: `先别推送\r\n${ITEMS[0]}\n${ITEMS[2]}`,
    },
    {
      original: "先别推送\r",
      appended: `先别推送\r${ITEMS[0]}`,
      multi: `先别推送\r${ITEMS[0]}\n${ITEMS[2]}`,
    },
    {
      original: "   ",
      appended: `   \n${ITEMS[0]}`,
      multi: `   \n${ITEMS[0]}\n${ITEMS[2]}`,
    },
    {
      original: "  indented line\n\nsecond paragraph",
      appended: `  indented line\n\nsecond paragraph\n${ITEMS[0]}`,
      multi: `  indented line\n\nsecond paragraph\n${ITEMS[0]}\n${ITEMS[2]}`,
    },
  ];

  for (const { original, appended, multi } of cases) {
    const first = applyDraftSelection({
      currentManaged: null,
      currentPrompt: original,
      nextSelected: [ITEMS[0]],
      items: ITEMS,
    });
    assert.equal(first.nextPrompt, appended);

    const settled = reconcileDraftOnPrompt({
      managed: first.managed,
      prompt: first.nextPrompt,
      items: ITEMS,
      withinGrace: true,
    });

    const addedSecond = applyDraftSelection({
      currentManaged: settled.managed,
      currentPrompt: first.nextPrompt,
      nextSelected: toggleSelectedItem(
        resolveEffectiveDraft(settled.managed, first.nextPrompt, ITEMS).selected,
        ITEMS[2],
        ITEMS,
      ),
      items: ITEMS,
    });
    assert.equal(addedSecond.nextPrompt, multi);

    const multiSettled = reconcileDraftOnPrompt({
      managed: addedSecond.managed,
      prompt: addedSecond.nextPrompt,
      items: ITEMS,
      withinGrace: true,
    });

    const removedAll = applyDraftSelection({
      currentManaged: multiSettled.managed,
      currentPrompt: addedSecond.nextPrompt,
      nextSelected: [],
      items: ITEMS,
    });
    assert.equal(removedAll.nextPrompt, original);
    assert.equal(composePrompt(original, []), original);

    const restored = reconcileDraftOnPrompt({
      managed: removedAll.managed,
      prompt: original,
      items: ITEMS,
      withinGrace: true,
    });
    assert.equal(restored.keepWaiting, false);
    assert.equal(resolveEffectiveDraft(restored.managed, original, ITEMS).isManaged, false);
  }
});

test("rapid Shift+click toggle-off keeps managed provenance against delayed draft echo", () => {
  let latestPrompt = "";
  const first = applyDraftSelection({
    currentManaged: null,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem([], ITEMS[0], ITEMS),
    items: ITEMS,
  });
  assert.equal(first.nextPrompt, ITEMS[0]);

  const second = applyDraftSelection({
    currentManaged: first.managed,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem(
      resolveEffectiveDraft(first.managed, latestPrompt, ITEMS).selected,
      ITEMS[0],
      ITEMS,
    ),
    items: ITEMS,
  });
  assert.equal(second.nextPrompt, "");

  latestPrompt = ITEMS[0];
  const afterStaleEcho = reconcileDraftOnPrompt({
    managed: second.managed,
    prompt: latestPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(afterStaleEcho.keepWaiting, true);
  assert.deepEqual(resolveEffectiveDraft(afterStaleEcho.managed, latestPrompt, ITEMS), {
    baseDraft: "",
    selected: [],
    isManaged: true,
  });

  const third = applyDraftSelection({
    currentManaged: afterStaleEcho.managed,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem(
      resolveEffectiveDraft(afterStaleEcho.managed, latestPrompt, ITEMS).selected,
      ITEMS[1],
      ITEMS,
    ),
    items: ITEMS,
  });
  assert.equal(third.nextPrompt, ITEMS[1]);

  const settled = reconcileDraftOnPrompt({
    managed: third.managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(settled.keepWaiting, false);
  assert.deepEqual(resolveEffectiveDraft(settled.managed, ITEMS[1], ITEMS), {
    baseDraft: "",
    selected: [ITEMS[1]],
    isManaged: true,
  });
  assert.equal(resolveEffectiveDraft(settled.managed, "manual edit", ITEMS).isManaged, false);
});

test("rapid clicks below custom draft keep verbatim prefix across stale echoes and toggle-off", () => {
  const draft = "请先不要 push\r\n";
  let latestPrompt = draft;

  const first = applyDraftSelection({
    currentManaged: null,
    currentPrompt: latestPrompt,
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  assert.equal(first.nextPrompt, `${draft}${ITEMS[0]}`);

  const second = applyDraftSelection({
    currentManaged: first.managed,
    currentPrompt: latestPrompt,
    nextSelected: [ITEMS[1]],
    items: ITEMS,
  });
  assert.equal(second.nextPrompt, `${draft}${ITEMS[1]}`);

  latestPrompt = `${draft}${ITEMS[0]}`;
  const stale = reconcileDraftOnPrompt({
    managed: second.managed,
    prompt: latestPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(stale.keepWaiting, true);
  assert.deepEqual(resolveEffectiveDraft(stale.managed, latestPrompt, ITEMS), {
    baseDraft: draft,
    selected: [ITEMS[1]],
    isManaged: true,
  });

  const cleared = applyDraftSelection({
    currentManaged: stale.managed,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem(
      resolveEffectiveDraft(stale.managed, latestPrompt, ITEMS).selected,
      ITEMS[1],
      ITEMS,
    ),
    items: ITEMS,
  });
  assert.equal(cleared.nextPrompt, draft);

  const settled = reconcileDraftOnPrompt({
    managed: cleared.managed,
    prompt: draft,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(settled.keepWaiting, false);
  assert.equal(resolveEffectiveDraft(settled.managed, draft, ITEMS).isManaged, false);
});

test("manual editing or grace divergence immediately drops plugin provenance", () => {
  const first = applyDraftSelection({
    currentManaged: null,
    currentPrompt: "先别推送",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  const settled = reconcileDraftOnPrompt({
    managed: first.managed,
    prompt: `先别推送\n${ITEMS[0]}`,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(resolveEffectiveDraft(settled.managed, first.nextPrompt, ITEMS).isManaged, true);

  const typedBelow = `先别推送\n${ITEMS[0]}\n另外检查日志`;
  const afterEdit = reconcileDraftOnPrompt({
    managed: settled.managed,
    prompt: typedBelow,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(afterEdit.keepWaiting, false);
  assert.deepEqual(resolveEffectiveDraft(afterEdit.managed, typedBelow, ITEMS), {
    baseDraft: typedBelow,
    selected: [],
    isManaged: false,
  });
  // Undoing a manual edit must not make the previous suffix replaceable again.
  const afterUndo = applyDraftSelection({
    currentManaged: afterEdit.managed,
    currentPrompt: first.nextPrompt,
    nextSelected: [ITEMS[1]],
    items: ITEMS,
  });
  assert.equal(afterUndo.nextPrompt, `${first.nextPrompt}\n${ITEMS[1]}`);

  assert.equal(
    settleDraftAfterGrace({
      managed: first.managed,
      currentPrompt: "diverged draft",
      items: ITEMS,
    }),
    null,
  );
  const kept = settleDraftAfterGrace({
    managed: first.managed,
    currentPrompt: `先别推送\n${ITEMS[0]}`,
    items: ITEMS,
  });
  assert.deepEqual(resolveEffectiveDraft(kept, `先别推送\n${ITEMS[0]}`, ITEMS), {
    baseDraft: "先别推送",
    selected: [ITEMS[0]],
    isManaged: true,
  });
  assert.equal(resolveEffectiveDraft(kept, "manual edit", ITEMS).isManaged, false);
});

function assertSettledSelection(managed) {
  assert.deepEqual(resolveEffectiveDraft(managed, ITEMS[0], ITEMS), {
    baseDraft: "",
    selected: [ITEMS[0]],
    isManaged: true,
  });
  assert.equal(resolveEffectiveDraft(managed, "manual edit", ITEMS).isManaged, false);
  const nextClick = applyDraftSelection({
    currentManaged: managed,
    currentPrompt: ITEMS[0],
    nextSelected: [ITEMS[1]],
    items: ITEMS,
  });
  assert.equal(nextClick.nextPrompt, ITEMS[1]);
}

test("repeated writes A -> B -> A handle ordered, coalesced, and expired echoes", () => {
  const w1 = applyDraftSelection({
    currentManaged: null,
    currentPrompt: "",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  const w2 = applyDraftSelection({
    currentManaged: w1.managed,
    currentPrompt: "",
    nextSelected: [ITEMS[1]],
    items: ITEMS,
  });
  const w3 = applyDraftSelection({
    currentManaged: w2.managed,
    currentPrompt: "",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });

  const expired = reconcileDraftOnPrompt({
    managed: w3.managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: false,
  });
  assert.equal(expired.keepWaiting, false);
  assert.equal(resolveEffectiveDraft(expired.managed, ITEMS[1], ITEMS).isManaged, false);

  // 1. Ordered echoes A, B, A: first A must not settle early before B and final A arrive.
  const e1 = reconcileDraftOnPrompt({
    managed: w3.managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(e1.keepWaiting, true);
  assert.equal(resolveEffectiveDraft(e1.managed, ITEMS[0], ITEMS).isManaged, true);

  const e2 = reconcileDraftOnPrompt({
    managed: e1.managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(e2.keepWaiting, true);
  assert.deepEqual(resolveEffectiveDraft(e2.managed, ITEMS[1], ITEMS).selected, [ITEMS[0]]);

  const e3 = reconcileDraftOnPrompt({
    managed: e2.managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(e3.keepWaiting, false);
  assertSettledSelection(e3.managed);

  // 2. Host-coalesced echo skipping intermediate A: B then final A.
  const c1 = reconcileDraftOnPrompt({
    managed: w3.managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(c1.keepWaiting, true);
  const c2 = reconcileDraftOnPrompt({
    managed: c1.managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(c2.keepWaiting, false);
  assertSettledSelection(c2.managed);

  // 3. Only the first A arrives before the grace timer expires.
  const afterGrace = settleDraftAfterGrace({
    managed: e1.managed,
    currentPrompt: ITEMS[0],
    items: ITEMS,
  });
  assertSettledSelection(afterGrace);

  // 4. Multi-select -> toggle off -> re-select rapid sequence.
  const m2 = applyDraftSelection({
    currentManaged: w1.managed,
    currentPrompt: "",
    nextSelected: [ITEMS[0], ITEMS[1]],
    items: ITEMS,
  });
  const m3 = applyDraftSelection({
    currentManaged: m2.managed,
    currentPrompt: "",
    nextSelected: [],
    items: ITEMS,
  });
  const m4 = applyDraftSelection({
    currentManaged: m3.managed,
    currentPrompt: "",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  let cur = m4.managed;
  let lastResult;
  for (const echo of [ITEMS[0], `${ITEMS[0]}\n${ITEMS[1]}`, "", ITEMS[0]]) {
    lastResult = reconcileDraftOnPrompt({
      managed: cur,
      prompt: echo,
      items: ITEMS,
      withinGrace: true,
    });
    cur = lastResult.managed;
  }
  assert.equal(lastResult.keepWaiting, false);
  assertSettledSelection(cur);
});
