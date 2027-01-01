import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();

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

// 3. Static cross-platform audit on client & shared code (no HTML tags, DOM globals, or node: imports).
const clientFiles = [
  "index.client.tsx",
  ...readdirSync(path.join(root, "shared"))
    .filter((file) => /\.(?:ts|tsx)$/.test(file))
    .map((file) => path.join("shared", file)),
];
const forbiddenClientPatterns = [
  { name: "node: import", re: /from\s+["']node:/ },
  { name: "HTML element", re: /<(?:div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|ul|ol|li|h[1-6]|table|pre|code)[ />]/ },
  { name: "className prop", re: /\bclassName=/ },
  { name: "onClick prop", re: /\bonClick=/ },
  { name: "unguarded DOM global", re: /(?<![.\w])(?:document|window|localStorage|navigator)\.[A-Za-z_$]/ },
];
for (const rel of clientFiles) {
  const src = readFileSync(path.join(root, rel), "utf8");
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
  "shared/contracts.ts",
  "shared/extract.ts",
  "shared/genui.ts",
  "shared/selection.ts",
  "shared/client-logic.ts",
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
