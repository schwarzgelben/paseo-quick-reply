import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertClientImportsSafe,
  collectModuleSpecifiers,
  isTestFile,
  walkSourceFiles,
} from "./scripts/verify-package.mjs";

test("collectModuleSpecifiers unwraps parenthesized, comma, asserted, concatenated, and template dynamic imports", () => {
  const sample = `
    import(("node:fs"));
    require("node:" + "path");
    import(\`node:\${"crypto"}\`);
    import(("os" as string));
    (require)(("node:url"));
    (0, require)("node:fs");
    (0, 1, require)("node:" + "http");
    import((0, "node:net"));
    import(dynamicSpecifier);
    (0, require)(dynamicRequire);
  `;
  const { specifiers, unresolvedDynamic } = collectModuleSpecifiers("sample.ts", sample);
  assert.deepEqual(specifiers, [
    "node:fs",
    "node:path",
    "node:crypto",
    "os",
    "node:url",
    "node:fs",
    "node:http",
    "node:net",
  ]);
  assert.deepEqual(unresolvedDynamic, ["import(dynamicSpecifier)", "(0, require)(dynamicRequire)"]);
});

test("client verification rejects built-ins and unresolved module loads but accepts static packages", () => {
  for (const [file, source, diagnostic] of [
    ["a.ts", 'import(("node:fs"));', /built-in.*node:fs\b/i],
    ["b.ts", 'require("node:" + "path");', /built-in.*node:path\b/i],
    ["b2.cts", '(0, require)("node:fs");', /built-in.*node:fs\b/i],
    ["bare.ts", 'import { readFile } from "fs";', /built-in.*\bfs\b/i],
    ["c.ts", "import(dynamicMod);", /non-static.*dynamicMod/i],
    ["c2.cts", "(0, require)(dynamicMod);", /non-static.*dynamicMod/i],
  ]) {
    assert.throws(() => assertClientImportsSafe(file, source), {
      code: "ERR_ASSERTION",
      message: diagnostic,
    });
  }
  assert.doesNotThrow(() =>
    assertClientImportsSafe("clean.ts", 'import { z } from "zod"; import("zod"); require("zod");'),
  );
});

test("source enumeration covers .ts/.mts/.cts and excludes non-source and test/spec paths", () => {
  // Windows path separators and top-level test directories used by tarball verification.
  assert.equal(isTestFile("shared\\__tests__\\helper.ts"), true);
  assert.equal(isTestFile("shared/foo.test.mjs"), true);
  assert.equal(isTestFile("tests/helper.ts"), true);
  assert.equal(isTestFile("shared/selection.ts"), false);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "qr-verify-pkg-"));
  try {
    mkdirSync(path.join(tmpDir, "shared", "__tests__"), { recursive: true });
    mkdirSync(path.join(tmpDir, "shared", "test"), { recursive: true });
    const runtime = ["runtime.cts", "runtime.js", "runtime.mjs", "runtime.mts", "runtime.ts"];
    const excluded = [
      "readme.md",
      "leak.test.ts",
      "leak.spec.js",
      "leak.spec.mts",
      "test.mjs",
      "test-parser.js",
      "spec_helper.ts",
      "test/foo.ts",
      "__tests__/unit.ts",
    ];
    for (const file of [...runtime, ...excluded]) {
      writeFileSync(path.join(tmpDir, "shared", file), "");
    }

    const found = walkSourceFiles(path.join(tmpDir, "shared"), "shared")
      .map((p) => p.replaceAll("\\", "/"))
      .sort();
    assert.deepEqual(found, runtime.map((file) => `shared/${file}`));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
