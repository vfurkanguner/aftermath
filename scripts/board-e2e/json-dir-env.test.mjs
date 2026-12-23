import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("e2e/run.mjs writes per-lane JSON into AFTERMATH_E2E_JSON_DIR even when PLAYWRIGHT_JSON_OUTPUT_FILE is set", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-e2e-json-env-"));
  try {
    const jsonDir = join(dir, "playwright");
    const hijacked = join(dir, "playwright-report.json");
    // `--grep` matches no test so no app launches, while Playwright still runs its JSON reporter.
    const r = spawnSync(
      process.execPath,
      [join(root, "e2e", "run.mjs"), "--all", "e2e/phase-1.spec.ts", "--grep", "__nonexistent_test_title__"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          AFTERMATH_E2E_TARGET: "dev",
          // 2026-12-23: this runs in the real checkout; its global setup must not wipe the committed
          // e2e/artifacts (e2e/helpers/global-setup.ts `NO_ARTIFACT_RESET_ENV`).
          AFTERMATH_E2E_NO_ARTIFACT_RESET: "1",
          AFTERMATH_E2E_JSON_DIR: jsonDir,
          PLAYWRIGHT_JSON_OUTPUT_FILE: hijacked,
        },
      },
    );
    assert.equal(r.status, 0, `e2e/run.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    const laneFile = join(jsonDir, "functional.json");
    assert.ok(existsSync(laneFile), `expected ${laneFile} to exist`);
    assert.ok(!existsSync(hijacked), `PLAYWRIGHT_JSON_OUTPUT_FILE (${hijacked}) must not hijack lane JSON`);
    const parsed = JSON.parse(readFileSync(laneFile, "utf8"));
    assert.ok(Array.isArray(parsed.suites), "lane JSON is a Playwright JSON report");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
