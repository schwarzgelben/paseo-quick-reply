import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SOURCE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests?)\/|(?:^|\/)(?:test|spec)(?:[-_.].+)?\.[A-Za-z0-9]+$|\.(?:test|spec)\.[A-Za-z0-9]+$/i;

const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => (mod.startsWith("node:") ? mod : `node:${mod}`)),
]);

export function isSourceFile(relPath) {
  return SOURCE_FILE_RE.test(relPath);
}

export function isTestFile(relPath) {
  const normalized = relPath.replaceAll("\\", "/");
  return TEST_FILE_RE.test(normalized);
}

export function walkSourceFiles(dir, relPrefix) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(relPrefix, entry.name);
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full, rel));
    } else if (entry.isFile() && isSourceFile(entry.name) && !isTestFile(rel)) {
      out.push(rel);
    }
  }
  return out;
}

function unwrapExpression(expr) {
  let node = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      node = node.expression;
      continue;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      node = node.right;
      continue;
    }
    break;
  }
  return node;
}

function evaluateStaticString(expr) {
  const node = unwrapExpression(expr);
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evaluateStaticString(node.left);
    const right = evaluateStaticString(node.right);
    if (left !== null && right !== null) return left + right;
    return null;
  }
  if (ts.isTemplateExpression(node)) {
    let acc = node.head.text;
    for (const span of node.templateSpans) {
      const part = evaluateStaticString(span.expression);
      if (part === null) return null;
      acc += part + span.literal.text;
    }
    return acc;
  }
  return null;
}

export function collectModuleSpecifiers(fileName, sourceText) {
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
  const unresolvedDynamic = [];

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapExpression(node.expression);
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(callee) && callee.text === "require";
      if (isDynamicImport || isRequireCall) {
        const resolved = evaluateStaticString(node.arguments[0]);
        if (resolved !== null) {
          specifiers.push(resolved);
        } else {
          unresolvedDynamic.push(node.getText(sf));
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
  return { specifiers, unresolvedDynamic };
}

export function assertClientImportsSafe(fileName, sourceText) {
  const { specifiers, unresolvedDynamic } = collectModuleSpecifiers(fileName, sourceText);
  for (const spec of specifiers) {
    const isNodeBuiltin = spec.startsWith("node:") || nodeBuiltins.has(spec);
    assert.equal(
      isNodeBuiltin,
      false,
      `${fileName} imports Node built-in module "${spec}" (breaks mobile/web client bundle)`,
    );
  }
  assert.equal(
    unresolvedDynamic.length,
    0,
    `${fileName} uses non-static dynamic import/require (${unresolvedDynamic.join(", ")})`,
  );
}

function runVerifyPackage(root = process.cwd()) {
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

  // 3. Static cross-platform audit on client & recursively enumerated shared runtime code.
  const sharedRuntimeFiles = walkSourceFiles(path.join(root, "shared"), "shared");
  const clientFiles = ["index.client.tsx", ...sharedRuntimeFiles];
  const forbiddenClientPatterns = [
    { name: "HTML element", re: /<(?:div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|ul|ol|li|h[1-6]|table|pre|code)[ />]/ },
    { name: "className prop", re: /\bclassName=/ },
    { name: "onClick prop", re: /\bonClick=/ },
    { name: "unguarded DOM global", re: /(?<![.\w])(?:document|window|localStorage|navigator)\.[A-Za-z_$]/ },
  ];
  for (const rel of clientFiles) {
    const src = readFileSync(path.join(root, rel), "utf8");
    assertClientImportsSafe(rel, src);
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
    ...sharedRuntimeFiles.map((p) => p.replaceAll("\\", "/")),
    ...declaredAssets.filter((asset) => !/^https?:\/\//i.test(asset)),
  ];
  for (const req of requiredTarballFiles) {
    assert.ok(files.has(req), `npm pack tarball missing required file: ${req}`);
  }
  for (const entry of files) {
    assert.equal(isTestFile(entry), false, `Test file leaked into npm tarball: ${entry}`);
    assert.equal(entry.startsWith("scripts/"), false, `Dev script leaked into npm tarball: ${entry}`);
  }

  console.log(`verify-package ok (${files.size} tarball files checked)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runVerifyPackage();
}
