import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importsOf } from "./check-externals.mjs";

const scratch = mkdtempSync(join(tmpdir(), "check-externals-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const planted = (name, code) => {
  const path = join(scratch, name);
  writeFileSync(path, code);
  return importsOf(path);
};

test("Electron's original-fs, loaded through createRequire as the server bundle does, is a builtin", () => {
  const { names, dynamic } = planted(
    "original-fs.js",
    'import { createRequire } from "node:module";\nconst fs = createRequire(import.meta.url)("original-fs");\nexport { fs };\n',
  );
  assert.deepEqual([...names], []);
  assert.deepEqual(dynamic, []);
});

test("any other bare createRequire load still counts as an import", () => {
  const { names } = planted(
    "other.js",
    'import { createRequire } from "node:module";\nconst x = createRequire(import.meta.url)("left-pad");\nexport { x };\n',
  );
  assert.deepEqual([...names], ["left-pad"]);
});
