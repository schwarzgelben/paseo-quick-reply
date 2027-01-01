import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertClientImportsSafe,
  collectModuleSpecifiers,
  isSourceFile,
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
    /imports Node built-in module "node:fs"/,
  );
  assert.throws(
    () => assertClientImportsSafe("b.ts", 'require("node:" + "path");'),
    /imports Node built-in module "node:path"/,
  );
  assert.throws(
    () => assertClientImportsSafe("b2.cts", '(0, require)("node:fs");'),
    /imports Node built-in module "node:fs"/,
  );
  assert.throws(
    () => assertClientImportsSafe("c.ts", "import(dynamicMod);"),
    /non-static dynamic import\/require/,
  );
  assert.throws(
    () => assertClientImportsSafe("c2.cts", "(0, require)(dynamicMod);"),
    /non-static dynamic import\/require/,
  );
  assert.doesNotThrow(() =>
    assertClientImportsSafe("clean.ts", 'import { z } from "zod"; export const x = 1;'),
  );
});

test("source enumeration covers .mts/.cts and excludes all test/spec files and directories consistently", () => {
  assert.equal(isSourceFile("shared/util.mts"), true);
  assert.equal(isSourceFile("shared/util.cts"), true);
  assert.equal(isSourceFile("shared/util.ts"), true);
  assert.equal(isSourceFile("shared/readme.md"), false);

  assert.equal(isTestFile("shared/foo.test.ts"), true);
  assert.equal(isTestFile("shared/foo.test.mjs"), true);
  assert.equal(isTestFile("shared/foo.spec.js"), true);
  assert.equal(isTestFile("shared/foo.spec.mts"), true);
  assert.equal(isTestFile("shared/__tests__/helper.ts"), true);
  assert.equal(isTestFile("tests/helper.ts"), true);
  assert.equal(isTestFile("shared/test/foo.ts"), true);
  assert.equal(isTestFile("shared/test.mjs"), true);
  assert.equal(isTestFile("shared/test-parser.js"), true);
  assert.equal(isTestFile("shared/spec_helper.ts"), true);
  assert.equal(isTestFile("shared/selection.ts"), false);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "qr-verify-pkg-"));
  try {
    mkdirSync(path.join(tmpDir, "shared", "__tests__"), { recursive: true });
    mkdirSync(path.join(tmpDir, "shared", "test"), { recursive: true });
    writeFileSync(path.join(tmpDir, "shared", "runtime.mts"), "export const a = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "runtime.cts"), "export const b = 2;\n");
    writeFileSync(path.join(tmpDir, "shared", "leak.test.ts"), "export const t = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "leak.spec.js"), "export const s = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "test.mjs"), "export const m = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "test-parser.js"), "export const p = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "test", "foo.ts"), "export const f = 1;\n");
    writeFileSync(path.join(tmpDir, "shared", "__tests__", "unit.ts"), "export const u = 1;\n");

    const found = walkSourceFiles(path.join(tmpDir, "shared"), "shared")
      .map((p) => p.replaceAll("\\", "/"))
      .sort();
    assert.deepEqual(found, ["shared/runtime.cts", "shared/runtime.mts"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
