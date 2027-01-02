// Only explicit plugin writes can be replaced. A manually typed suffix may match a suggestion.
export interface ManagedDraftState {
  baseDraft: string;
  selected: string[];
  writtenPrompt: string;
  pending: boolean;
  /** Preserve write order, including repeated targets like A → B → A. */
  pendingEchoes: string[];
}

interface EffectiveDraftState {
  baseDraft: string;
  selected: string[];
  isManaged: boolean;
}

/** Deselecting everything must restore CRLF, trailing spaces and blank lines verbatim. */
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
  return [...new Set(selected)].filter((entry) => items.includes(entry));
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

export function applyDraftSelection(params: {
  currentManaged: ManagedDraftState | null;
  currentPrompt: string;
  nextSelected: readonly string[];
  items: readonly string[];
}): {
  nextPrompt: string;
  managed: ManagedDraftState | null;
} {
  const { currentManaged, currentPrompt, items, nextSelected } = params;
  const { baseDraft } = resolveEffectiveDraft(currentManaged, currentPrompt, items);
  const selected = sanitizeSelectedItems(nextSelected, items);
  const nextPrompt = composePrompt(baseDraft, selected);
  const pending = Boolean(currentManaged?.pending) || nextPrompt !== currentPrompt;
  if (!pending && selected.length === 0) return { nextPrompt, managed: null };

  const pendingEchoes = currentManaged?.pending ? [...currentManaged.pendingEchoes] : [];
  if (pending) pendingEchoes.push(nextPrompt);
  return {
    nextPrompt,
    managed: { baseDraft, selected, writtenPrompt: nextPrompt, pending, pendingEchoes },
  };
}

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
  if (managed?.pending && withinGrace) {
    // The composer may coalesce writes. Consume through the first matching echo.
    const matchIdx = managed.pendingEchoes.indexOf(prompt);
    if (matchIdx >= 0 && matchIdx < managed.pendingEchoes.length - 1) {
      return {
        managed: { ...managed, pendingEchoes: managed.pendingEchoes.slice(matchIdx + 1) },
        keepWaiting: true,
      };
    }
  }

  const settled = settleDraftAfterGrace({
    managed,
    currentPrompt: prompt,
    items,
  });
  return { managed: settled, keepWaiting: false };
}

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
