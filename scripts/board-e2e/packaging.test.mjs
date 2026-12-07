// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { test } from "node:test";
import { PACKAGING_CHECK_TITLE, packagingResult, packagingTriggers } from "./packaging.mjs";
import { toReportDocument } from "./report.mjs";

test("a package.json, the lockfile, a Vite config or the externals checks call for the packaging check", () => {
  assert.deepEqual(
    packagingTriggers([
      "packages/server/package.json",
      "package.json",
      "pnpm-lock.yaml",
      "apps/desktop/vite.config.ts",
      "packages/server/vite.config.mts",
      "scripts/check-externals.mjs",
      "scripts/check-packaging-externals.mjs",
    ]),
    [
      "apps/desktop/vite.config.ts",
      "package.json",
      "packages/server/package.json",
      "packages/server/vite.config.mts",
      "pnpm-lock.yaml",
      "scripts/check-externals.mjs",
      "scripts/check-packaging-externals.mjs",
    ],
  );
  assert.deepEqual(
    packagingTriggers(["packages/server/src/mcp-apps/proxy.ts", "e2e/package-json.spec.ts", "docs/vite.config.md", "README.md"]),
    [],
  );
});

test("the check's outcome is one result of the report: a failure fails the run like a failed test", () => {
  const failed = packagingResult({
    exit: 1,
    output: 'building\n[check-externals] FAIL bundle imports "@modelcontextprotocol/sdk", which is not in RUNTIME_EXTERNALS\n',
  });
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.titlePath, [PACKAGING_CHECK_TITLE]);
  assert.match(failed.attempts[0].error.message, /exited 1[\s\S]*@modelcontextprotocol\/sdk/);

  const { doc } = toReportDocument([], { checks: [failed] });
  assert.deepEqual(doc.run.summary, { selected: 1, passed: 0, failed: 1, flaky: 0 });

  const passed = packagingResult({ exit: 0, output: "ok" });
  assert.equal(passed.status, "passed");
  assert.deepEqual(toReportDocument([], { checks: [passed] }).doc.run.summary, { selected: 1, passed: 1, failed: 0, flaky: 0 });

  // It could not start: still the card's failure to look at, with the reason.
  assert.match(packagingResult({ exit: null, output: "spawn ENOENT" }).attempts[0].error.message, /without starting[\s\S]*ENOENT/);
});
