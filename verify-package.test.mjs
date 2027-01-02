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
  assert.equal(unresolvedDynamic.length, 2);

  assert.throws(
    () => assertClientImportsSafe("a.ts", 'import(("node:fs"));'),
    /built-in.*node:fs/i,
  );
  assert.throws(
    () => assertClientImportsSafe("b.ts", 'require("node:" + "path");'),
    /built-in.*node:path/i,
  );
  assert.throws(
    () => assertClientImportsSafe("b2.cts", '(0, require)("node:fs");'),
    /built-in.*node:fs/i,
  );
  assert.throws(
    () => assertClientImportsSafe("c.ts", "import(dynamicMod);"),
    /non-static/i,
  );
  assert.throws(
    () => assertClientImportsSafe("c2.cts", "(0, require)(dynamicMod);"),
    /non-static/i,
  );
  assert.doesNotThrow(() =>
    assertClientImportsSafe("clean.ts", 'import { z } from "zod"; export const x = 1;'),
  );
});

test("source enumeration covers .ts/.mts/.cts and excludes non-source and test/spec paths", () => {
  // Windows path separators and top-level test directories used by tarball verification.
  assert.equal(isTestFile("shared\\foo.test.ts"), true);
  assert.equal(isTestFile("tests/helper.ts"), true);
  assert.equal(isTestFile("shared/selection.ts"), false);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "qr-verify-pkg-"));
  try {
    mkdirSync(path.join(tmpDir, "shared", "__tests__"), { recursive: true });
    mkdirSync(path.join(tmpDir, "shared", "test"), { recursive: true });
    writeFileSync(path.join(tmpDir, "shared", "runtime.ts"), "export const t = 0;\n");
    writeFileSync(path.join(tmpDir, "shared", "runtime.mts"), "export const a = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "runtime.cts"), "export const b = 2;\n");
    writeFileSync(path.join(tmpDir, "shared", "readme.md"), "# docs\n");
    writeFileSync(path.join(tmpDir, "shared", "leak.test.ts"), "export const x = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "leak.spec.js"), "export const s = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "leak.spec.mts"), "export const sm = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "test.mjs"), "export const m = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "test-parser.js"), "export const p = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "spec_helper.ts"), "export const h = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "test", "foo.ts"), "export const f = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "__tests__", "unit.ts"), "export const u = 1;\n");

    const found = walkSourceFiles(path.join(tmpDir, "shared"), "shared")
      .map((p) => p.replaceAll("\\", "/"))
      .sort();
    assert.deepEqual(found, ["shared/runtime.cts", "shared/runtime.mts", "shared/runtime.ts"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
