/** Join selected quick-reply candidates into a single composer prompt, preserving selection order. */
export function formatSelectedPrompt(selected: readonly string[]): string {
  return selected.join("\n");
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
 * Reconstruct the selected candidate sequence from the composer prompt.
 * Returns an empty array when the composer is empty or contains custom user text.
 */
export function matchSelectedItems(
  prompt: string,
  items: readonly string[],
): string[] {
  const trimmed = prompt.trim();
  if (!trimmed || items.length === 0) return [];
  if (items.includes(trimmed)) return [trimmed];

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];

  const seen = new Set<string>();
  for (const line of lines) {
    if (!items.includes(line) || seen.has(line)) {
      return [];
    }
    seen.add(line);
  }
  return lines;
}

export function isSameSelection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Decide the next optimistic selection after an explicit user click/Tab action.
 * Only skips optimistic tracking when no prior write is still in flight and the
 * composer prompt already matches the target selection.
 */
export function nextOptimisticAfterApply(params: {
  currentOptimistic: readonly string[] | null;
  nextSelected: readonly string[];
  latestPrompt: string;
  items: readonly string[];
}): {
  sanitized: string[];
  nextPrompt: string;
  optimistic: string[] | null;
} {
  const sanitized = sanitizeSelectedItems(params.nextSelected, params.items);
  const nextPrompt = formatSelectedPrompt(sanitized);
  const settledAlready =
    params.currentOptimistic === null && nextPrompt === params.latestPrompt;
  return {
    sanitized,
    nextPrompt,
    optimistic: settledAlready ? null : sanitized,
  };
}

/**
 * Decide whether an incoming composer draft update resolves the pending optimistic selection
 * or should stay suppressed during the async draft-sync grace window.
 */
export function reconcileOptimisticOnPrompt(params: {
  optimistic: readonly string[] | null;
  trimmedPrompt: string;
  items: readonly string[];
  withinGrace: boolean;
}): {
  optimistic: string[] | null;
  keepWaiting: boolean;
} {
  if (params.optimistic === null) {
    return { optimistic: null, keepWaiting: false };
  }
  const sanitized = sanitizeSelectedItems(params.optimistic, params.items);
  const expected = formatSelectedPrompt(sanitized);
  const matched = matchSelectedItems(params.trimmedPrompt, params.items);
  const isCustomDraft = params.trimmedPrompt.length > 0 && matched.length === 0;
  if (params.trimmedPrompt === expected || isCustomDraft || !params.withinGrace) {
    return { optimistic: null, keepWaiting: false };
  }
  return { optimistic: sanitized, keepWaiting: true };
}
