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

  // No prior plugin write -> whole text is user's baseDraft, nothing is treated as selected.
  const initial = resolveEffectiveDraft(null, handTyped, ITEMS);
  assert.deepEqual(initial, { baseDraft: handTyped, selected: [], isManaged: false });

  // Clicking ITEMS[0] appends below without deleting the hand-typed ITEMS[1] line.
  const clicked = applyDraftSelection({
    currentManaged: null,
    currentPrompt: handTyped,
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  assert.equal(clicked.nextPrompt, `${handTyped}\n${ITEMS[0]}`);
  assert.equal(clicked.managed?.baseDraft, handTyped);

  // Settling after echo retains provenance so switching only replaces the appended suffix.
  const settled = reconcileDraftOnPrompt({
    managed: clicked.managed,
    prompt: clicked.nextPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(settled.keepWaiting, false);
  assert.equal(settled.managed?.baseDraft, handTyped);
  assert.deepEqual(settled.managed?.selected, [ITEMS[0]]);

  // Switching to ITEMS[2] keeps the user's hand-typed ITEMS[1] intact.
  const switched = applyDraftSelection({
    currentManaged: settled.managed,
    currentPrompt: clicked.nextPrompt,
    nextSelected: [ITEMS[2]],
    items: ITEMS,
  });
  assert.equal(switched.nextPrompt, `${handTyped}\n${ITEMS[2]}`);

  // Hand-typed prompt equal to a single candidate is also treated as custom baseDraft (not Tab-cyclable).
  const identicalHandTyped = resolveEffectiveDraft(null, ITEMS[0], ITEMS);
  assert.deepEqual(identicalHandTyped, {
    baseDraft: ITEMS[0],
    selected: [],
    isManaged: false,
  });
});

test("composePrompt and toggling all selections off restore original draft byte-for-byte", () => {
  const drafts = [
    "a\r\nb\r\n\r\n   ",
    "先别推送\n",
    "先别推送\r\n",
    "   ",
    "  indented line\n\nsecond paragraph",
  ];

  for (const original of drafts) {
    const appended = applyDraftSelection({
      currentManaged: null,
      currentPrompt: original,
      nextSelected: [ITEMS[0]],
      items: ITEMS,
    });
    const expectedSep = original.endsWith("\n") || original.endsWith("\r") ? "" : "\n";
    assert.equal(appended.nextPrompt, `${original}${expectedSep}${ITEMS[0]}`);

    const settled = reconcileDraftOnPrompt({
      managed: appended.managed,
      prompt: appended.nextPrompt,
      items: ITEMS,
      withinGrace: true,
    });

    // Multi-select a second candidate, then toggle both off -> must match `original` verbatim.
    const multi = applyDraftSelection({
      currentManaged: settled.managed,
      currentPrompt: appended.nextPrompt,
      nextSelected: toggleSelectedItem(settled.managed?.selected ?? [], ITEMS[2], ITEMS),
      items: ITEMS,
    });
    assert.equal(multi.nextPrompt, `${original}${expectedSep}${ITEMS[0]}\n${ITEMS[2]}`);

    const multiSettled = reconcileDraftOnPrompt({
      managed: multi.managed,
      prompt: multi.nextPrompt,
      items: ITEMS,
      withinGrace: true,
    });

    const removedAll = applyDraftSelection({
      currentManaged: multiSettled.managed,
      currentPrompt: multi.nextPrompt,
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
    assert.equal(restored.managed, null);
    assert.equal(restored.keepWaiting, false);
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
  assert.deepEqual(first.managed?.selected, [ITEMS[0]]);
  assert.equal(first.nextPrompt, ITEMS[0]);

  // Second rapid Shift+click toggles ITEMS[0] back off while latestPrompt is still "".
  const second = applyDraftSelection({
    currentManaged: first.managed,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem(first.managed?.selected ?? [], ITEMS[0], ITEMS),
    items: ITEMS,
  });
  assert.deepEqual(second.managed?.selected, []);
  assert.equal(second.nextPrompt, "");

  // Host now echoes the stale first write (ITEMS[0]) within the grace window.
  latestPrompt = ITEMS[0];
  const afterStaleEcho = reconcileDraftOnPrompt({
    managed: second.managed,
    prompt: latestPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(afterStaleEcho.keepWaiting, true);
  assert.deepEqual(afterStaleEcho.managed?.selected, []);

  // User Shift+clicks ITEMS[1] before "" echo arrives; must select only ITEMS[1].
  const third = applyDraftSelection({
    currentManaged: afterStaleEcho.managed,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem(afterStaleEcho.managed?.selected ?? [], ITEMS[1], ITEMS),
    items: ITEMS,
  });
  assert.deepEqual(third.managed?.selected, [ITEMS[1]]);
  assert.equal(third.nextPrompt, ITEMS[1]);

  // Once the host echoes ITEMS[1], managed state settles (`pending: false`) while preserving provenance.
  const settled = reconcileDraftOnPrompt({
    managed: third.managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(settled.keepWaiting, false);
  assert.equal(settled.managed?.pending, false);
  assert.deepEqual(settled.managed?.selected, [ITEMS[1]]);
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

  // Stale echo of first write keeps waiting within grace.
  latestPrompt = `${draft}${ITEMS[0]}`;
  const stale = reconcileDraftOnPrompt({
    managed: second.managed,
    prompt: latestPrompt,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(stale.keepWaiting, true);
  assert.deepEqual(stale.managed?.selected, [ITEMS[1]]);

  // Toggle ITEMS[1] off restores verbatim draft.
  const cleared = applyDraftSelection({
    currentManaged: stale.managed,
    currentPrompt: latestPrompt,
    nextSelected: toggleSelectedItem(stale.managed?.selected ?? [], ITEMS[1], ITEMS),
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
  assert.equal(settled.managed, null);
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

  // User types extra text below appended candidate -> provenance drops so full text becomes new baseDraft.
  const typedBelow = `先别推送\n${ITEMS[0]}\n另外检查日志`;
  const afterEdit = reconcileDraftOnPrompt({
    managed: settled.managed,
    prompt: typedBelow,
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(afterEdit.keepWaiting, false);
  assert.equal(afterEdit.managed, null);

  // Grace timer expiry keeps settled state only if prompt matches expected.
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
  assert.equal(kept?.pending, false);
  assert.deepEqual(kept?.selected, [ITEMS[0]]);
});

test("repeated writes A -> B -> A within grace preserve provenance across ordered and coalesced echoes", () => {
  // 1. Ordered echoes: A, B, A — first A must NOT settle early before B and final A arrive.
  let managed = null;
  const w1 = applyDraftSelection({
    currentManaged: managed,
    currentPrompt: "",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  managed = w1.managed;
  const w2 = applyDraftSelection({
    currentManaged: managed,
    currentPrompt: "",
    nextSelected: [ITEMS[1]],
    items: ITEMS,
  });
  managed = w2.managed;
  const w3 = applyDraftSelection({
    currentManaged: managed,
    currentPrompt: "",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  managed = w3.managed;
  assert.deepEqual(managed?.pendingEchoes, [ITEMS[0], ITEMS[1], ITEMS[0]]);

  // Echo 1 (first A): consumes index 0, keeps waiting for B and final A.
  const e1 = reconcileDraftOnPrompt({
    managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(e1.keepWaiting, true);
  assert.deepEqual(e1.managed?.pendingEchoes, [ITEMS[1], ITEMS[0]]);
  managed = e1.managed;

  // Echo 2 (B): consumes B, keeps waiting for final A.
  const e2 = reconcileDraftOnPrompt({
    managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(e2.keepWaiting, true);
  assert.deepEqual(e2.managed?.pendingEchoes, [ITEMS[0]]);
  managed = e2.managed;

  // Echo 3 (final A): drains queue and settles cleanly with provenance intact.
  const e3 = reconcileDraftOnPrompt({
    managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(e3.keepWaiting, false);
  assert.equal(e3.managed?.pending, false);
  assert.deepEqual(e3.managed?.selected, [ITEMS[0]]);

  // Clicking B afterward replaces A instead of appending A\nB.
  const nextClick = applyDraftSelection({
    currentManaged: e3.managed,
    currentPrompt: ITEMS[0],
    nextSelected: [ITEMS[1]],
    items: ITEMS,
  });
  assert.equal(nextClick.nextPrompt, ITEMS[1]);

  // 2. Host-coalesced echo: host skips intermediate A and echoes only B then final A.
  const c1 = reconcileDraftOnPrompt({
    managed: w3.managed,
    prompt: ITEMS[1],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(c1.keepWaiting, true);
  assert.deepEqual(c1.managed?.pendingEchoes, [ITEMS[0]]);
  const c2 = reconcileDraftOnPrompt({
    managed: c1.managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(c2.keepWaiting, false);
  assert.equal(c2.managed?.pending, false);
  assert.deepEqual(c2.managed?.selected, [ITEMS[0]]);

  // 3. Host-coalesced echo: host only emits a single A, then grace timer expires.
  const single = reconcileDraftOnPrompt({
    managed: w3.managed,
    prompt: ITEMS[0],
    items: ITEMS,
    withinGrace: true,
  });
  assert.equal(single.keepWaiting, true);
  const afterGrace = settleDraftAfterGrace({
    managed: single.managed,
    currentPrompt: ITEMS[0],
    items: ITEMS,
  });
  assert.equal(afterGrace?.pending, false);
  assert.deepEqual(afterGrace?.selected, [ITEMS[0]]);

  // 4. Multi-select -> toggle off -> re-select rapid sequence.
  const m1 = applyDraftSelection({
    currentManaged: null,
    currentPrompt: "",
    nextSelected: [ITEMS[0]],
    items: ITEMS,
  });
  const m2 = applyDraftSelection({
    currentManaged: m1.managed,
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
  for (const echo of [ITEMS[0], `${ITEMS[0]}\n${ITEMS[1]}`, "", ITEMS[0]]) {
    const res = reconcileDraftOnPrompt({
      managed: cur,
      prompt: echo,
      items: ITEMS,
      withinGrace: true,
    });
    cur = res.managed;
  }
  assert.equal(cur?.pending, false);
  assert.deepEqual(cur?.selected, [ITEMS[0]]);
});
