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
const SUBMITTING_BUTTON_ACTIONS = new Set(["Send", "Queue"]);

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
 * Paseo runs `agent.open.before` sorted by plugin id, so `genui` runs before `quick-reply`.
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

/**
 * Extracts top-level ```ui fenced blocks from Markdown while respecting CommonMark
 * fence lengths so examples inside wider outer fences are ignored.
 */
export function extractUiSpecsFromMarkdown(markdown: string): string[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const specs: string[] = [];

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let activeLang = "";
  let blockStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceChar === null) {
      const open = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/.exec(line);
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

    const close = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
    if (close.test(line)) {
      if (activeLang === "ui") {
        specs.push(lines.slice(blockStart, i).join("\n"));
      }
      fenceChar = null;
      fenceLen = 0;
      activeLang = "";
      blockStart = -1;
    }
  }

  // GenUI's streaming compiler still renders an unclosed trailing ```ui fence.
  if (fenceChar !== null && activeLang === "ui") {
    specs.push(lines.slice(blockStart).join("\n"));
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

function skipWsAndComments(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(i + 2, source.length);
      continue;
    }
    break;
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

function skipBalancedExpression(source: string, start: number, stopChars: string): number {
  let i = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  while (i < source.length) {
    i = skipWsAndComments(source, i);
    if (i >= source.length) break;
    const ch = source[i]!;
    if (paren === 0 && bracket === 0 && brace === 0 && stopChars.includes(ch)) {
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
      i = skipBalancedExpression(source, after, ",]");
      continue;
    }

    i = skipBalancedExpression(source, i, ",]");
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
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      out.push(" ");
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      out.push(" ");
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(i + 2, source.length);
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(" ");
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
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

function collectCallNames(code: string): Set<string> {
  const names = new Set<string>();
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
      names.add(code.slice(start, i));
    }
  }
  return names;
}

function isInteractiveButtonCall(argsCode: string): boolean {
  const nestedCalls = collectCallNames(argsCode);
  for (const name of SUBMITTING_BUTTON_ACTIONS) {
    if (nestedCalls.has(name)) return true;
  }
  for (const name of NON_SUBMITTING_BUTTON_ACTIONS) {
    if (nestedCalls.has(name)) return false;
  }
  // Button(label) without an explicit action defaults to Send(label) in GenUI.
  return true;
}

/**
 * Returns true when a GenUI spec asks for explicit submission/approval/selection
 * (Form, Plan, Decision, Findings, Other, Send/Queue/default Button, comments/editable).
 * FollowUps alone is NOT treated as blocking so Quick Reply can surface or mirror it.
 */
export function isInteractiveGenUiSpec(spec: string): boolean {
  if (!spec || !spec.trim()) return false;
  const code = stripStringsAndComments(spec);

  if (/\b(?:comments|editable)\s*:\s*true\b/.test(code)) {
    return true;
  }

  let i = 0;
  while (i < code.length) {
    if (!isIdentStart(code[i]!)) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < code.length && isIdentPart(code[i]!)) i += 1;
    const ident = code.slice(start, i);

    let prev = start - 1;
    while (prev >= 0 && /\s/.test(code[prev]!)) prev -= 1;
    if (prev >= 0 && code[prev] === ".") continue;

    let next = i;
    while (next < code.length && /\s/.test(code[next]!)) next += 1;
    if (code[next] !== "(") continue;

    if (SUBMITTING_INTERACTIVE_CALLS.has(ident)) {
      return true;
    }

    if (ident === "Button") {
      const closeIdx = findMatchingParen(code, next);
      const argsCode = code.slice(next + 1, closeIdx);
      if (isInteractiveButtonCall(argsCode)) {
        return true;
      }
    }
  }

  return false;
}

export function hasInteractiveGenUi(specs: readonly string[]): boolean {
  return specs.some(isInteractiveGenUiSpec);
}

function skipHorizontalWsAndComments(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      break;
    }
    if (ch === "/" && next === "*") {
      let end = i + 2;
      let hasNewline = false;
      while (end < source.length && !(source[end] === "*" && source[end + 1] === "/")) {
        if (source[end] === "\n") hasNewline = true;
        end += 1;
      }
      i = Math.min(end + 2, source.length);
      if (hasNewline) break;
      continue;
    }
    break;
  }
  return i;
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
    const next = source[i + 1];

    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      atStmtStart = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") atStmtStart = true;
        i += 1;
      }
      i = Math.min(i + 2, source.length);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      atStmtStart = false;
      i = readStringLiteral(source, i).end;
      continue;
    }

    if (paren === 0 && bracket === 0 && brace === 0 && atStmtStart && isIdentStart(ch)) {
      const start = i;
      let end = i + 1;
      while (end < source.length && isIdentPart(source[end]!)) end += 1;
      const name = source.slice(start, end);
      const eqIdx = skipHorizontalWsAndComments(source, end);
      if (
        source[eqIdx] === "=" &&
        source[eqIdx + 1] !== "=" &&
        source[eqIdx + 1] !== ">"
      ) {
        const rhsIdx = skipWsAndComments(source, eqIdx + 1);
        if (source[rhsIdx] === "[") {
          const parsed = parseStringArrayLiteral(source, rhsIdx);
          const afterArr = skipHorizontalWsAndComments(source, parsed.end);
          let isStaticStmtEnd =
            afterArr >= source.length ||
            source[afterArr] === "\n" ||
            source[afterArr] === ";";
          // A newline after `[...]` does not end the binding if the next token continues the expression.
          if (isStaticStmtEnd && source[afterArr] === "\n") {
            const nextTokenIdx = skipWsAndComments(source, afterArr);
            const nextChar = source[nextTokenIdx];
            if (
              nextChar !== undefined &&
              (".?[(+-*/%=!<>&|^:,~".includes(nextChar) ||
                ((source.startsWith("in", nextTokenIdx) &&
                  !isIdentPart(source[nextTokenIdx + 2] ?? "")) ||
                  (source.startsWith("instanceof", nextTokenIdx) &&
                    !isIdentPart(source[nextTokenIdx + 10] ?? ""))))
            ) {
              isStaticStmtEnd = false;
            }
          }
          if (parsed.closed && isStaticStmtEnd && parsed.items.length > 0) {
            bindings.set(name, parsed.items);
            i = afterArr;
            atStmtStart = false;
            continue;
          }
          // Dynamic chained expression (e.g. `x = ["raw"].map(f)`) invalidates any earlier static binding.
          bindings.delete(name);
          i = parsed.end;
          atStmtStart = false;
          continue;
        }
        bindings.delete(name);
        i = eqIdx + 1;
        atStmtStart = false;
        continue;
      }
      atStmtStart = false;
      i = end;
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
          prevSigChar = "]";
          i = afterArr;
          continue;
        }
        prevSigChar = "]";
        i = parsed.end;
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
