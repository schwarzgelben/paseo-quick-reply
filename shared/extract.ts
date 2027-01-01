export const FENCE_LANG = "next-replies";
export const MAX_SUGGESTIONS = 3;
export const MAX_SUGGESTION_LEN = 120;
export const PROMPT_TAG = "[paseo-quick-reply]";

export const SYSTEM_INSTRUCTION = `${PROMPT_TAG}
End final replies with a \`${FENCE_LANG}\` fenced block of 1-3 brief, actionable next user prompts (one plain line each, user's language, no markdown/secrets). Skip on simple acknowledgments or when no concrete next step exists.`;

export const GENUI_COORDINATION_INSTRUCTION =
  `When replying with a \`ui\` block: omit \`FollowUps\` inside \`ui\` and put follow-up prompts in \`${FENCE_LANG}\` instead; skip \`${FENCE_LANG}\` if the \`ui\` block already asks for user submission via Form, Plan, Decision, Findings, or Send buttons.`;

export function buildSystemInstruction(options?: { genUiActive?: boolean }): string {
  return options?.genUiActive
    ? `${SYSTEM_INSTRUCTION}\n${GENUI_COORDINATION_INSTRUCTION}`
    : SYSTEM_INSTRUCTION;
}

const SECRET_RE =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[bpas]-[A-Za-z0-9-]{16,})\b)/i;

const DANGEROUS_RM_RE =
  /\brm(?=\s)(?:[^\n]*\s)(?:-[A-Za-z]*r[A-Za-z]*|--recursive)(?=\s|$)/i;

const DANGEROUS_SHELL_RE =
  /(?:\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bcurl\b[^|\n]*\|\s*(?:ba)?sh\b|\bwget\b[^|\n]*\|\s*(?:ba)?sh\b|:\(\)\s*\{)/i;

const CONTROL_RE = /[\u0000-\u001F\u007F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/;

function stripListPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*+•]|\d+[.)、])\s+/, "")
    .trim();
}

function stripOuterQuotes(line: string): string {
  const pairs: readonly [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["「", "」"],
    ["『", "』"],
    ["“", "”"],
  ];
  for (const [open, close] of pairs) {
    if (line.length >= 2 && line.startsWith(open) && line.endsWith(close)) {
      return line.slice(open.length, line.length - close.length).trim();
    }
  }
  return line;
}

function sanitizeCandidate(raw: string): string | null {
  const cleaned = stripOuterQuotes(stripListPrefix(raw)).replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length > MAX_SUGGESTION_LEN) return null;
  if (CONTROL_RE.test(cleaned)) return null;
  if (SECRET_RE.test(cleaned) || DANGEROUS_RM_RE.test(cleaned) || DANGEROUS_SHELL_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function sanitizeCandidates(candidates: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const candidate = sanitizeCandidate(raw);
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

export function parseCandidateLines(code: string): string[] {
  if (!code) return [];
  return sanitizeCandidates(code.replace(/\r\n?/g, "\n").split("\n"));
}

const PARTIAL_CLOSING_FENCE_RE = /^[ \t]*(?:`{1,2}|~{1,2})[ \t]*$/;

/**
 * Returns true when an unclosed ```next-replies block still looks like a valid
 * streaming/typewriter-revealed suggestion block (including a partial closing fence).
 */
export function isHideableUnclosedBlock(code: string): boolean {
  const lines = code.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  if (lines.length > 0 && PARTIAL_CLOSING_FENCE_RE.test(lines[lines.length - 1]!)) {
    lines.pop();
  }
  const nonEmpty = lines.filter((line) => line.trim() !== "");
  if (nonEmpty.length === 0) return true;
  if (nonEmpty.length > MAX_SUGGESTIONS) return false;
  return nonEmpty.every((line) => sanitizeCandidate(line) !== null);
}

/**
 * Extracts 1-3 candidate replies from a trailing fenced ```next-replies block.
 * Tracks CommonMark fence length and character so examples inside wider outer
 * fences are ignored, and ignores blocks that are not at the end of the reply.
 */
export function extractReplies(markdown: string): string[] {
  if (!markdown || !markdown.toLowerCase().includes(FENCE_LANG)) return [];

  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let activeLang = "";
  let blockStart = -1;
  let lastBlock: { lang: string; lines: string[]; endLine: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceChar === null) {
      const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (!open) continue;
      const marker = open[1]!;
      const info = open[2]!.trim();
      if (marker[0] === "`" && info.includes("`")) continue;
      fenceChar = marker[0] as "`" | "~";
      fenceLen = marker.length;
      activeLang = info.split(/\s+/)[0]?.toLowerCase() ?? "";
      blockStart = i + 1;
      continue;
    }

    const close = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
    if (close.test(line)) {
      lastBlock = {
        lang: activeLang,
        lines: lines.slice(blockStart, i),
        endLine: i,
      };
      fenceChar = null;
      fenceLen = 0;
      activeLang = "";
      blockStart = -1;
    }
  }

  // Unclosed fence or last fence was not a next-replies block.
  if (fenceChar !== null || !lastBlock || lastBlock.lang !== FENCE_LANG) return [];

  // Only accept a trailing block (only blank lines may follow it).
  for (let i = lastBlock.endLine + 1; i < lines.length; i++) {
    if (lines[i]!.trim() !== "") return [];
  }

  return parseCandidateLines(lastBlock.lines.join("\n"));
}
