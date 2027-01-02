import { scanFences } from "./fences.ts";

export const FENCE_LANG = "next-replies";
export const MAX_SUGGESTIONS = 3;
export const MAX_SUGGESTION_LEN = 120;
export const PROMPT_TAG = "[paseo-suggested-replies]";

export const SYSTEM_INSTRUCTION = `${PROMPT_TAG}
End final replies with a \`${FENCE_LANG}\` fenced block of 1-3 brief, actionable follow-up user prompts (one plain line each, user's language, no markdown/secrets). Even after a finished report or task summary, include likely follow-ups (e.g. verify, inspect remaining items, or proceed to a related check); skip only on trivial acknowledgments.`;

export const GENUI_COORDINATION_INSTRUCTION =
  `When replying with a \`ui\` block: omit \`FollowUps\` inside \`ui\` and still end with \`${FENCE_LANG}\` after display-only \`ui\` cards (including reports, tables, charts, status, acceptance, provenance, or local Copy/OpenUrl/Set buttons); skip \`${FENCE_LANG}\` only if the \`ui\` block already asks for user submission via Form, Plan, Decision, Findings, or Send/Queue buttons.`;

export function buildSystemInstruction(options?: { genUiActive?: boolean }): string {
  return options?.genUiActive
    ? `${SYSTEM_INSTRUCTION}\n${GENUI_COORDINATION_INSTRUCTION}`
    : SYSTEM_INSTRUCTION;
}

const SECRET_RE =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[bpas]-[A-Za-z0-9-]{16,})\b)/i;

const RECURSIVE_RM_FLAG_RE = /^(?:-[A-Za-z]*r[A-Za-z]*|--recursive)$/i;
const PROSE_TOKEN_BOUNDARY_CHARS = new Set("`：，。、；！？（）【】「」『』“”");

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z"));
}

/**
 * Returns true when `'` at `idx` is an English intra-word apostrophe (e.g. `Let's`, `don't`)
 * rather than a paired shell single-quote segment (e.g. `r'm'`, `'-rf'`).
 */
function isIntraWordApostrophe(text: string, idx: number): boolean {
  if (!isAsciiLetter(text[idx - 1]) || !isAsciiLetter(text[idx + 1])) {
    return false;
  }
  for (let k = idx + 1; k < text.length; k += 1) {
    const c = text[k]!;
    if (c === "'") return false;
    if (/[\s;|&()<>]/.test(c) || PROSE_TOKEN_BOUNDARY_CHARS.has(c)) break;
  }
  return true;
}

/**
 * Detects recursive `rm` invocations within a single shell command segment, handling quoted
 * option forms (`rm '-rf'`), fd/file redirections (`rm 2>&1 -rf`, `rm >-- -rf`, `rm -r>log`),
 * nested quoted shell commands (`sh -c "rm -rf ..."`), English apostrophes (`Let's run rm -rf`),
 * natural-language colon/punctuation boundaries (`请执行:rm -rf`), and CJK punctuation inside
 * filenames (`rm ./目录，副本 -rf`), without cross-command false positives
 * (`rm temp.log && grep -r pattern`).
 */
function hasDangerousRmCommand(text: string, depth: number): boolean {
  const nestedQuoted: string[] = [];
  let afterRm = false;
  let recursiveRm = false;
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let quoteBuf = "";
  let expectRedirectTarget = false;

  const flushToken = () => {
    if (!hasToken) return;
    if (expectRedirectTarget) {
      expectRedirectTarget = false;
    } else {
      const command = current.slice(current.lastIndexOf("/") + 1).toLowerCase();
      if (command === "rm") afterRm = true;
      if (current === "--") afterRm = false;
      if (afterRm && RECURSIVE_RM_FLAG_RE.test(current)) recursiveRm = true;
    }
    current = "";
    hasToken = false;
  };
  const flushSegment = () => {
    flushToken();
    expectRedirectTarget = false;
    afterRm = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (quote !== null) {
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += next;
        quoteBuf += next;
        hasToken = true;
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (depth < 2 && /[\s;|&]/.test(quoteBuf)) {
          nestedQuoted.push(quoteBuf);
        }
        quote = null;
        quoteBuf = "";
        continue;
      }
      current += ch;
      quoteBuf += ch;
      hasToken = true;
      continue;
    }

    if (ch === "'" && isIntraWordApostrophe(text, i)) {
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoteBuf = "";
      hasToken = true;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      current += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if (
      /\s/.test(ch) ||
      PROSE_TOKEN_BOUNDARY_CHARS.has(ch) ||
      (ch === ":" && next !== "/" && next !== "\\")
    ) {
      flushToken();
      continue;
    }
    // Bash combined redirection (`&>`, `&>>`) stays in the same command segment.
    if (ch === "&" && next === ">") {
      flushToken();
      expectRedirectTarget = true;
      i += text[i + 2] === ">" ? 2 : 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      flushSegment();
      continue;
    }
    if (ch === ">" || ch === "<") {
      flushToken();
      expectRedirectTarget = true;
      // Consume second char of fd (`2>&1`, `<&0`) or append/heredoc (`>>`, `<<`) redirections.
      if (next === "&" || next === ch) i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flushSegment();

  return recursiveRm || nestedQuoted.some((nested) => hasDangerousRmCommand(nested, depth + 1));
}

const DANGEROUS_SHELL_RE =
  /(?:\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bcurl\b[^|\n]*\|\s*(?:ba)?sh\b|\bwget\b[^|\n]*\|\s*(?:ba)?sh\b|:\(\)\s*\{)/i;

const CONTROL_RE = /[\u0000-\u001F\u007F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/;

function stripListPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*+•]|\d+[.)、])\s+/, "")
    .trim();
}

const OUTER_QUOTE_PAIRS: readonly [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["「", "」"],
  ["『", "』"],
  ["“", "”"],
];

function stripOuterQuotes(line: string): string {
  for (const [open, close] of OUTER_QUOTE_PAIRS) {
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
  if (SECRET_RE.test(cleaned) || hasDangerousRmCommand(cleaned, 0) || DANGEROUS_SHELL_RE.test(cleaned)) {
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
  return sanitizeCandidates(code.split(/\r\n?|\n/));
}

const PARTIAL_CLOSING_FENCE_RE = /^[ \t]*(?:`{1,2}|~{1,2})[ \t]*$/;

/**
 * Returns true when an unclosed ```next-replies block still looks like a valid
 * streaming/typewriter-revealed suggestion block (including a partial closing fence).
 */
export function isHideableUnclosedBlock(code: string): boolean {
  const lines = code.split(/\r\n?|\n/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  if (lines.length > 0 && PARTIAL_CLOSING_FENCE_RE.test(lines[lines.length - 1]!)) {
    lines.pop();
  }
  const nonEmpty = lines.filter((line) => line.trim() !== "");
  if (nonEmpty.length > MAX_SUGGESTIONS) return false;
  return nonEmpty.every((line) => sanitizeCandidate(line) !== null);
}

export function extractReplies(markdown: string): string[] {
  if (!markdown || !markdown.toLowerCase().includes(FENCE_LANG)) return [];

  const lines = markdown.split(/\r\n?|\n/);
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  for (const { language, start, end } of scanFences(lines, "commonmark")) {
    // Only a closed block at the end of the response can supply suggestions.
    if (language === FENCE_LANG && end === lines.length - 1) {
      return sanitizeCandidates(lines.slice(start, end));
    }
  }
  return [];
}
