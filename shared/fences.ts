// GenUI accepts indented list content. Reply blocks follow CommonMark's three-space limit.
export function* scanFences(lines: readonly string[], mode: "commonmark" | "genui") {
  const indent = mode === "genui" ? "[ \\t]*" : " {0,3}";
  const opening = new RegExp(`^${indent}(\`{3,}|~{3,})([^\\n]*)$`);

  for (let i = 0; i < lines.length; i++) {
    const match = opening.exec(lines[i]!);
    if (!match) continue;
    const marker = match[1]!;
    const info = match[2]!.trim();
    if (marker[0] === "`" && info.includes("`")) continue;

    const language = info.split(/\s+/, 1)[0]!.toLowerCase();
    const closing = new RegExp(`^${indent}${marker[0]}{${marker.length},}[ \\t]*$`);
    const start = i + 1;
    i = start;
    while (i < lines.length && !closing.test(lines[i]!)) i++;
    // An end at lines.length represents an unfinished streaming block.
    yield { language, start, end: i };
  }
}
