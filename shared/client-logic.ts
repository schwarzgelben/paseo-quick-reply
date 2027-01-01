import { isHideableUnclosedBlock, parseCandidateLines } from "./extract.ts";

export interface CodeBlockVisibilityInput {
  context: string;
  phase: string;
  closed: boolean;
  code: string;
}

export function shouldHideNextRepliesBlock({
  context,
  phase,
  closed,
  code,
}: CodeBlockVisibilityInput): boolean {
  if (context !== "agent") return false;
  if (phase === "complete") {
    if (closed) {
      return parseCandidateLines(code).length > 0;
    }
    return isHideableUnclosedBlock(code);
  }
  return true;
}

export function shouldShowTabShortcut({
  platform,
  canTabCycle,
  idx,
  nextTabIdx,
}: {
  platform: string;
  canTabCycle: boolean;
  idx: number;
  nextTabIdx: number;
}): boolean {
  if (platform === "ios" || platform === "android") {
    return false;
  }
  return canTabCycle && idx === nextTabIdx;
}

export interface ActiveElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

/** Avoid hijacking Tab when web focus is inside a terminal or an unrelated form field. */
export function shouldDeclineTabForElement(
  el: ActiveElementLike | null | undefined,
): boolean {
  if (!el || typeof el.closest !== "function") return false;
  if (el.closest("[data-testid='terminal-surface']") || el.closest(".xterm")) {
    return true;
  }
  if (el.closest("[data-testid='message-input-root']")) {
    return false;
  }
  const tag = el.tagName?.toLowerCase();
  return Boolean(
    el.isContentEditable || tag === "input" || tag === "textarea" || tag === "select",
  );
}

export function shouldShowStatusDot({
  enabled,
  attached,
  running,
  showStatusDot,
}: {
  enabled: boolean;
  attached: boolean;
  running: boolean;
  showStatusDot: boolean;
}): boolean {
  return Boolean(enabled && showStatusDot && (attached || running));
}
