/**
 * Tracks composer text explicitly written by Quick Reply for the active turn so
 * user-typed drafts (even if a line matches a candidate or uses CRLF/blank lines)
 * are never guessed at, altered, or overwritten.
 */
export interface ManagedDraftState {
  /** Verbatim user draft captured before Quick Reply appended candidates. */
  baseDraft: string;
  /** Ordered candidates appended by Quick Reply for the active turn. */
  selected: string[];
  /** Exact full composer prompt written by Quick Reply: composePrompt(baseDraft, selected). */
  writtenPrompt: string;
  /** True while waiting for the host composer to echo `writtenPrompt` within the grace window. */
  pending: boolean;
  /** Ordered FIFO queue of prompts written by Quick Reply awaiting host echoes in the grace window. */
  pendingEchoes: string[];
}

interface EffectiveDraftState {
  baseDraft: string;
  selected: string[];
  isManaged: boolean;
}

/**
 * Combine a verbatim user draft with trailing selected quick-reply candidates.
 * Restoring `selected = []` returns `baseDraft` byte-for-byte without normalizing
 * CRLF, trailing spaces, or blank lines.
 */
export function composePrompt(
  baseDraft: string,
  selected: readonly string[],
): string {
  if (selected.length === 0) return baseDraft;
  const suffix = selected.join("\n");
  if (baseDraft.length === 0) return suffix;
  const separator =
    baseDraft.endsWith("\n") || baseDraft.endsWith("\r") ? "" : "\n";
  return `${baseDraft}${separator}${suffix}`;
}

/** Keep only unique selections that still belong to the active turn's candidate list. */
export function sanitizeSelectedItems(
  selected: readonly string[],
  items: readonly string[],
): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const entry of selected) {
    if (!items.includes(entry) || seen.has(entry)) continue;
    seen.add(entry);
    valid.push(entry);
  }
  return valid;
}

/** Toggle one candidate in or out of a multi-selection while preserving click order. */
export function toggleSelectedItem(
  current: readonly string[],
  item: string,
  items: readonly string[],
): string[] {
  const valid = sanitizeSelectedItems(current, items);
  if (!items.includes(item)) return valid;
  if (valid.includes(item)) {
    return valid.filter((entry) => entry !== item);
  }
  return [...valid, item];
}

/**
 * Resolve the active draft state from explicit plugin provenance.
 * Only treats trailing candidates as plugin-selected when the composer still holds
 * the exact text Quick Reply wrote (or a write is currently in flight). Any other
 * composer text is preserved verbatim as the user's `baseDraft`.
 */
export function resolveEffectiveDraft(
  managed: ManagedDraftState | null,
  currentPrompt: string,
  items: readonly string[],
): EffectiveDraftState {
  if (managed !== null && (managed.pending || currentPrompt === managed.writtenPrompt)) {
    return {
      baseDraft: managed.baseDraft,
      selected: sanitizeSelectedItems(managed.selected, items),
      isManaged: true,
    };
  }
  return {
    baseDraft: currentPrompt,
    selected: [],
    isManaged: false,
  };
}

/**
 * Compute the next composer prompt and managed provenance after an explicit user click/Tab action.
 */
export function applyDraftSelection(params: {
  currentManaged: ManagedDraftState | null;
  currentPrompt: string;
  nextSelected: readonly string[];
  items: readonly string[];
}): {
  nextPrompt: string;
  managed: ManagedDraftState | null;
} {
  const effective = resolveEffectiveDraft(
    params.currentManaged,
    params.currentPrompt,
    params.items,
  );
  const sanitized = sanitizeSelectedItems(params.nextSelected, params.items);
  const nextPrompt = composePrompt(effective.baseDraft, sanitized);

  const alreadySettled =
    !params.currentManaged?.pending && nextPrompt === params.currentPrompt;
  if (alreadySettled) {
    return {
      nextPrompt,
      managed:
        sanitized.length > 0
          ? {
              baseDraft: effective.baseDraft,
              selected: sanitized,
              writtenPrompt: nextPrompt,
              pending: false,
              pendingEchoes: [],
            }
          : null,
    };
  }

  const pendingEchoes = params.currentManaged?.pending
    ? [...params.currentManaged.pendingEchoes, nextPrompt]
    : [nextPrompt];

  return {
    nextPrompt,
    managed: {
      baseDraft: effective.baseDraft,
      selected: sanitized,
      writtenPrompt: nextPrompt,
      pending: true,
      pendingEchoes,
    },
  };
}

/**
 * Reconcile managed draft provenance against an incoming composer prompt update.
 * Consumes ordered pending echoes across rapid writes (including repeated targets like A -> B -> A
 * and host-coalesced echoes) during the grace window, and immediately yields to manual user edits.
 */
export function reconcileDraftOnPrompt(params: {
  managed: ManagedDraftState | null;
  prompt: string;
  items: readonly string[];
  withinGrace: boolean;
}): {
  managed: ManagedDraftState | null;
  keepWaiting: boolean;
} {
  const { managed, prompt, items, withinGrace } = params;
  if (managed === null) {
    return { managed: null, keepWaiting: false };
  }

  if (managed.pending && withinGrace && managed.pendingEchoes.length > 0) {
    const matchIdx = managed.pendingEchoes.indexOf(prompt);
    if (matchIdx >= 0) {
      const remainingEchoes = managed.pendingEchoes.slice(matchIdx + 1);
      if (remainingEchoes.length > 0) {
        return {
          managed: { ...managed, pendingEchoes: remainingEchoes },
          keepWaiting: true,
        };
      }
    }
  }

  const settled = settleDraftAfterGrace({
    managed,
    currentPrompt: prompt,
    items,
  });
  return { managed: settled, keepWaiting: false };
}

/**
 * Finalize a pending managed draft once the reconciliation grace timer expires.
 */
export function settleDraftAfterGrace(params: {
  managed: ManagedDraftState | null;
  currentPrompt: string;
  items: readonly string[];
}): ManagedDraftState | null {
  const { managed, currentPrompt, items } = params;
  if (managed === null) return null;
  const sanitized = sanitizeSelectedItems(managed.selected, items);
  const expected = composePrompt(managed.baseDraft, sanitized);
  if (currentPrompt === expected && sanitized.length > 0) {
    return {
      baseDraft: managed.baseDraft,
      selected: sanitized,
      writtenPrompt: expected,
      pending: false,
      pendingEchoes: [],
    };
  }
  return null;
}
