import { scanFences } from "./fences.ts";
import { sanitizeCandidates } from "./extract.ts";

export const GENUI_PROMPT_MARKER = "[paseo-plugin-genui]";
export const GENUI_PLUGIN_ID = "genui";
export const GENUI_RENDER_TOOL = "render_ui";
export const GENUI_BLOCK_KIND = "genui-block";
const GENUI_REPAIR_MARKER = "[genui]";

const SUBMITTING_INTERACTIVE_CALLS = new Set([
  "Form",
  "Plan",
  "Decision",
  "Findings",
  "Send",
  "Queue",
  "Other",
]);

const NON_SUBMITTING_BUTTON_ACTIONS = new Set(["Copy", "OpenUrl", "Set"]);

interface GenUiOpenRequestLike {
  tools?: readonly { name?: unknown }[];
  appendSystemPrompt?: readonly string[];
}

interface GenUiTimelineEntryLike {
  seqEnd?: number;
  turnId?: string | null;
  item: {
    type: string;
    pluginId?: unknown;
    text?: unknown;
    kind?: unknown;
    data?: unknown;
  };
}

/**
 * Paseo runs `agent.open.before` sorted by plugin id, so `genui` runs before `suggested-replies`.
 * Check `render_ui` or the prompt marker instead of `BB_THREAD_STORAGE` because `genui`
 * sets storage env vars even when auto-instructions are disabled or opted out.
 */
export function isGenUiActiveOnOpen(request: GenUiOpenRequestLike): boolean {
  const hasTool = Boolean(request.tools?.some((tool) => tool?.name === GENUI_RENDER_TOOL));
  if (hasTool) return true;
  return Boolean(
    request.appendSystemPrompt?.some(
      (part) => typeof part === "string" && part.includes(GENUI_PROMPT_MARKER),
    ),
  );
}

export function isGenUiRepairMessage(text: unknown): boolean {
  return typeof text === "string" && text.trimStart().startsWith(GENUI_REPAIR_MARKER);
}

export function extractUiSpecsFromMarkdown(markdown: string): string[] {
  if (!markdown) return [];
  const lines = markdown.split(/\r\n?|\n/);
  const specs: string[] = [];
  // GenUI's streaming compiler also renders an unclosed trailing UI fence.
  for (const { language, start, end } of scanFences(lines, "genui")) {
    if (language === "ui") specs.push(lines.slice(start, end).join("\n"));
  }
  return specs;
}

function extractPluginGenUiSpec(item: GenUiTimelineEntryLike["item"]): string | null {
  if (item.type !== "plugin" || item.kind !== GENUI_BLOCK_KIND) return null;
  if (item.pluginId !== GENUI_PLUGIN_ID) return null;
  if (!item.data || typeof item.data !== "object") return null;
  const data = item.data as { language?: unknown; code?: unknown };
  if (data.language !== "ui" || typeof data.code !== "string") return null;
  return data.code;
}

export function pickLatestGenUiBlockKey(
  entries: readonly GenUiTimelineEntryLike[],
  fallbackTurnId: string | null,
): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (extractPluginGenUiSpec(entry.item) === null) continue;
    const data = entry.item.data as { messageId?: unknown };
    return (
      (typeof data.messageId === "string" && data.messageId) ||
      (typeof entry.turnId === "string" && entry.turnId) ||
      (typeof entry.seqEnd === "number" ? `seq:${entry.seqEnd}` : null) ||
      fallbackTurnId ||
      "0"
    );
  }
  return null;
}

export function collectUiSpecsFromSlice(
  entries: readonly GenUiTimelineEntryLike[],
  options?: { includeAssistantFences?: boolean; includePluginBlocks?: boolean },
): string[] {
  const includeAssistantFences = options?.includeAssistantFences ?? true;
  const includePluginBlocks = options?.includePluginBlocks ?? true;
  const specs: string[] = [];

  for (const entry of entries) {
    if (
      includeAssistantFences &&
      entry.item.type === "assistant_message" &&
      typeof entry.item.text === "string"
    ) {
      specs.push(...extractUiSpecsFromMarkdown(entry.item.text));
    } else if (includePluginBlocks) {
      const spec = extractPluginGenUiSpec(entry.item);
      if (spec !== null) specs.push(spec);
    }
  }

  return specs;
}

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function commentEnd(source: string, start: number): number {
  if (source.startsWith("//", start)) {
    const end = source.indexOf("\n", start + 2);
    return end < 0 ? source.length : end;
  }
  if (source.startsWith("/*", start)) {
    const end = source.indexOf("*/", start + 2);
    return end < 0 ? source.length : end + 2;
  }
  return start;
}

function skipWsAndComments(source: string, start: number, horizontalOnly = false): number {
  const whitespace = horizontalOnly ? /[ \t]/ : /\s/;
  let i = start;
  while (i < source.length) {
    if (whitespace.test(source[i]!)) {
      i++;
      continue;
    }
    const end = commentEnd(source, i);
    if (end === i) break;
    if (horizontalOnly && source.slice(i, end).includes("\n")) return end;
    i = end;
  }
  return i;
}

function readStringLiteral(source: string, start: number): { value: string | null; end: number } {
  const quote = source[start]!;
  let i = start + 1;
  let value = "";
  let dynamic = false;

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      const esc = source[i + 1];
      if (esc === undefined) {
        i += 1;
        break;
      }
      if (esc === "n" || esc === "r" || esc === "t") {
        value += " ";
        i += 2;
        continue;
      }
      if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(source.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      value += esc;
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && source[i + 1] === "{") {
      // Skip dynamic template interpolation; mark as non-static.
      dynamic = true;
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const inner = source[i]!;
        if (inner === '"' || inner === "'" || inner === "`") {
          i = readStringLiteral(source, i).end;
          continue;
        }
        if (inner === "{") depth += 1;
        else if (inner === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === quote) {
      return { value: dynamic ? null : value, end: i + 1 };
    }
    value += ch === "\n" || ch === "\r" ? " " : ch;
    i += 1;
  }

  return { value: null, end: i };
}

function skipArrayElement(source: string, start: number): number {
  let i = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  while (i < source.length) {
    i = skipWsAndComments(source, i);
    if (i >= source.length) break;
    const ch = source[i]!;
    if (paren === 0 && bracket === 0 && brace === 0 && (ch === "," || ch === "]")) {
      return i;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = readStringLiteral(source, i).end;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    i += 1;
  }
  return i;
}

function parseStringArrayLiteral(
  source: string,
  openBracketIdx: number,
): { items: string[]; end: number; closed: boolean } {
  const items: string[] = [];
  let i = openBracketIdx + 1;

  while (i < source.length) {
    i = skipWsAndComments(source, i);
    if (i >= source.length) break;
    if (source[i] === "]") {
      return { items, end: i + 1, closed: true };
    }
    if (source[i] === ",") {
      i += 1;
      continue;
    }

    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const lit = readStringLiteral(source, i);
      const after = skipWsAndComments(source, lit.end);
      // Only accept standalone string literals (not concatenated expressions like `"a" + x`).
      if (lit.value !== null && (after >= source.length || source[after] === "," || source[after] === "]")) {
        items.push(lit.value);
        i = after;
        continue;
      }
      i = skipArrayElement(source, after);
      continue;
    }

    i = skipArrayElement(source, i);
  }

  return { items, end: i, closed: false };
}

/**
 * Strips comments and string/template literal text while preserving `${...}` expressions
 * so keyword checks cannot false-positive on display copy mentioning component names.
 */
function stripStringsAndComments(source: string): string {
  const out: string[] = [];
  const templateBraceDepths: number[] = [];
  let i = 0;

  const scanTemplateChunk = () => {
    out.push(" ");
    i += 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === "$" && source[i + 1] === "{") {
        out.push(" ");
        templateBraceDepths.push(0);
        i += 2;
        break;
      }
      if (source[i] === "`") {
        i += 1;
        break;
      }
      i += 1;
    }
  };

  while (i < source.length) {
    const ch = source[i]!;
    const end = commentEnd(source, i);
    if (end !== i) {
      out.push(" ");
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'") {
      out.push(" ");
      i = readStringLiteral(source, i).end;
      continue;
    }

    if (ch === "`") {
      scanTemplateChunk();
      continue;
    }

    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
        out.push(ch);
        i += 1;
        continue;
      }
      if (ch === "}") {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          scanTemplateChunk();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function findMatchingParen(code: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return code.length;
}

function* componentCalls(code: string) {
  let i = 0;
  while (i < code.length) {
    if (!isIdentStart(code[i]!)) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < code.length && isIdentPart(code[i]!)) i += 1;

    let prev = start - 1;
    while (prev >= 0 && /\s/.test(code[prev]!)) prev -= 1;
    if (prev >= 0 && code[prev] === ".") continue;

    let next = i;
    while (next < code.length && /\s/.test(code[next]!)) next += 1;
    if (code[next] === "(") {
      yield { name: code.slice(start, i), open: next };
    }
  }
}

export function isInteractiveGenUiSpec(spec: string): boolean {
  if (!spec) return false;
  const code = stripStringsAndComments(spec);
  if (/\b(?:comments|editable)\s*:\s*true\b/.test(code)) return true;

  for (const { name, open } of componentCalls(code)) {
    if (SUBMITTING_INTERACTIVE_CALLS.has(name)) return true;
    if (name !== "Button") continue;

    // A button defaults to Send. The outer scan also sees nested Send/Queue calls
    // when a button combines a local action with a submitting one.
    const args = code.slice(open + 1, findMatchingParen(code, open));
    let localAction = false;
    for (const call of componentCalls(args)) {
      if (NON_SUBMITTING_BUTTON_ACTIONS.has(call.name)) {
        localAction = true;
        break;
      }
    }
    if (!localAction) return true;
  }
  return false;
}

export function hasInteractiveGenUi(specs: readonly string[]): boolean {
  return specs.some(isInteractiveGenUiSpec);
}

function endsStaticBinding(source: string, afterArray: number): boolean {
  if (afterArray >= source.length || source[afterArray] === ";") return true;
  if (source[afterArray] !== "\n") return false;

  // An operator on the next line continues the expression, e.g. a chained .map().
  const next = skipWsAndComments(source, afterArray);
  if (next >= source.length) return true;
  if (".?[(+-*/%=!<>&|^:,~".includes(source[next]!)) return false;
  for (const operator of ["in", "instanceof"]) {
    if (source.startsWith(operator, next) && !isIdentPart(source[next + operator.length] ?? "")) {
      return false;
    }
  }
  return true;
}

function collectTopLevelStringListBindings(spec: string): Map<string, string[]> {
  const bindings = new Map<string, string[]>();
  const source = spec.replace(/\r\n?/g, "\n");
  let i = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let atStmtStart = true;

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      atStmtStart = true;
      i += 1;
      continue;
    }
    const endComment = commentEnd(source, i);
    if (endComment !== i) {
      if (source.slice(i, endComment).includes("\n")) atStmtStart = true;
      i = endComment;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      atStmtStart = false;
      i = readStringLiteral(source, i).end;
      continue;
    }

    if (paren === 0 && bracket === 0 && brace === 0 && atStmtStart && isIdentStart(ch)) {
      atStmtStart = false;
      const start = i;
      i++;
      while (i < source.length && isIdentPart(source[i]!)) i++;
      const name = source.slice(start, i);
      const eq = skipWsAndComments(source, i, true);
      if (source[eq] !== "=" || source[eq + 1] === "=" || source[eq + 1] === ">") continue;

      // A dynamic reassignment invalidates a previous static binding.
      bindings.delete(name);
      i = eq + 1;
      const rhs = skipWsAndComments(source, i);
      if (source[rhs] !== "[") continue;
      const parsed = parseStringArrayLiteral(source, rhs);
      i = parsed.end;
      const afterArray = skipWsAndComments(source, i, true);
      if (parsed.closed && parsed.items.length > 0 && endsStaticBinding(source, afterArray)) {
        bindings.set(name, parsed.items);
        i = afterArray;
      }
      continue;
    }

    atStmtStart = false;
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    i += 1;
  }

  return bindings;
}

/**
 * Extracts static prompt strings from `FollowUps([...])`, `FollowUps(prompts: [...])`,
 * or `FollowUps(varName)` where `varName` is a top-level literal string list binding.
 */
export function extractGenUiFollowUps(specs: readonly string[]): string[] {
  const raw: string[] = [];

  for (const spec of specs) {
    if (!spec || !spec.includes("FollowUps")) continue;
    const bindings = collectTopLevelStringListBindings(spec);

    let i = 0;
    let prevSigChar = "";
    while (i < spec.length) {
      i = skipWsAndComments(spec, i);
      if (i >= spec.length) break;
      const ch = spec[i]!;
      if (ch === '"' || ch === "'" || ch === "`") {
        i = readStringLiteral(spec, i).end;
        prevSigChar = '"';
        continue;
      }
      if (!isIdentStart(ch)) {
        prevSigChar = ch;
        i += 1;
        continue;
      }

      const start = i;
      i += 1;
      while (i < spec.length && isIdentPart(spec[i]!)) i += 1;
      const ident = spec.slice(start, i);
      const isMemberCall = prevSigChar === ".";
      prevSigChar = "a";
      if (ident !== "FollowUps" || isMemberCall) continue;

      const openParen = skipWsAndComments(spec, i);
      if (spec[openParen] !== "(") continue;

      let argIdx = skipWsAndComments(spec, openParen + 1);
      // Support optional named parameter `prompts: [...]`
      if (spec.startsWith("prompts", argIdx) && !isIdentPart(spec[argIdx + 7] ?? "")) {
        const colonIdx = skipWsAndComments(spec, argIdx + 7);
        if (spec[colonIdx] === ":") {
          argIdx = skipWsAndComments(spec, colonIdx + 1);
        }
      }

      if (spec[argIdx] === "[") {
        const parsed = parseStringArrayLiteral(spec, argIdx);
        const afterArr = skipWsAndComments(spec, parsed.end);
        if (parsed.closed && (spec[afterArr] === "," || spec[afterArr] === ")")) {
          raw.push(...parsed.items);
        }
        prevSigChar = "]";
        i = afterArr;
        continue;
      }

      if (argIdx < spec.length && isIdentStart(spec[argIdx]!)) {
        let nameEnd = argIdx + 1;
        while (nameEnd < spec.length && isIdentPart(spec[nameEnd]!)) nameEnd += 1;
        const refName = spec.slice(argIdx, nameEnd);
        const afterRef = skipWsAndComments(spec, nameEnd);
        if (spec[afterRef] === "," || spec[afterRef] === ")") {
          const bound = bindings.get(refName);
          if (bound) raw.push(...bound);
          prevSigChar = "a";
          i = afterRef;
          continue;
        }
      }

      prevSigChar = "(";
      i = openParen + 1;
    }
  }

  return sanitizeCandidates(raw);
}
