import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => (mod.startsWith("node:") ? mod : `node:${mod}`)),
]);

function walkSourceFiles(dir, relPrefix) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(relPrefix, entry.name);
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full, rel));
    } else if (entry.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function collectModuleSpecifiers(fileName, sourceText) {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") || fileName.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      if (ts.isStringLiteralLike(firstArg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          specifiers.push(firstArg.text);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          specifiers.push(firstArg.text);
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

// 1. Validate paseo-plugin.json assets and translations.
const manifest = JSON.parse(readFileSync(path.join(root, "paseo-plugin.json"), "utf8"));
assert.ok(typeof manifest.id === "string" && manifest.id.trim().length > 0, "manifest.id required");
const declaredAssets = [
  ...(typeof manifest.icon === "string" ? [manifest.icon] : []),
  ...(Array.isArray(manifest.media) ? manifest.media : []),
  ...Object.values(manifest.translations ?? {}).flatMap((entry) =>
    Array.isArray(entry?.media) ? entry.media : [],
  ),
];
for (const asset of declaredAssets) {
  if (/^https?:\/\//i.test(asset)) continue;
  assert.ok(existsSync(path.join(root, asset)), `Declared manifest asset missing: ${asset}`);
}

// 2. Validate OVERVIEW*.md against Paseo registry forbidden installation commands.
const forbiddenOverviewPattern = /\b(?:paseo\s+plugin\s+add|npm\s+install|npm\s+i)\b/i;
for (const name of readdirSync(root)) {
  if (!/^OVERVIEW(?:\.[A-Za-z0-9-]+)?\.md$/.test(name)) continue;
  const content = readFileSync(path.join(root, name), "utf8");
  assert.equal(
    forbiddenOverviewPattern.test(content),
    false,
    `${name} contains a Paseo registry forbidden install command`,
  );
}

// 3. Static cross-platform audit on client & recursively enumerated shared code.
const clientFiles = [
  "index.client.tsx",
  ...walkSourceFiles(path.join(root, "shared"), "shared"),
];
const forbiddenClientPatterns = [
  { name: "HTML element", re: /<(?:div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|ul|ol|li|h[1-6]|table|pre|code)[ />]/ },
  { name: "className prop", re: /\bclassName=/ },
  { name: "onClick prop", re: /\bonClick=/ },
  { name: "unguarded DOM global", re: /(?<![.\w])(?:document|window|localStorage|navigator)\.[A-Za-z_$]/ },
];
for (const rel of clientFiles) {
  const src = readFileSync(path.join(root, rel), "utf8");
  for (const spec of collectModuleSpecifiers(rel, src)) {
    const isNodeBuiltin = spec.startsWith("node:") || nodeBuiltins.has(spec);
    assert.equal(
      isNodeBuiltin,
      false,
      `${rel} imports Node built-in module "${spec}" (breaks mobile/web client bundle)`,
    );
  }
  for (const rule of forbiddenClientPatterns) {
    assert.equal(
      rule.re.test(src),
      false,
      `${rel} matched forbidden cross-platform client pattern (${rule.name})`,
    );
  }
}

// 4. Verify npm pack tarball contents include runtime files and exclude tests/scripts.
const packRaw = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: root,
  encoding: "utf8",
});
const packInfo = JSON.parse(packRaw);
const packEntry = Array.isArray(packInfo) ? packInfo[0] : Object.values(packInfo)[0];
const files = new Set((packEntry?.files ?? []).map((entry) => entry.path));
const requiredTarballFiles = [
  "package.json",
  "paseo-plugin.json",
  "OVERVIEW.md",
  "OVERVIEW.zh-CN.md",
  "index.client.tsx",
  "index.server.ts",
  ...walkSourceFiles(path.join(root, "shared"), "shared").map((p) => p.replaceAll("\\", "/")),
  ...declaredAssets.filter((asset) => !/^https?:\/\//i.test(asset)),
];
for (const req of requiredTarballFiles) {
  assert.ok(files.has(req), `npm pack tarball missing required file: ${req}`);
}
for (const entry of files) {
  assert.equal(entry.endsWith(".test.mjs"), false, `Test file leaked into npm tarball: ${entry}`);
  assert.equal(entry.startsWith("scripts/"), false, `Dev script leaked into npm tarball: ${entry}`);
}

console.log(`verify-package ok (${files.size} tarball files checked)`);
