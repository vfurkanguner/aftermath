import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { runSuite, type SuiteOutcome } from "./test-run.js";

/*
 * AFT-610: the Test stage's suite gets the project environment's vars and secrets through its own
 * field (`SuiteSpec.projectEnv`), not the board's `extraEnv`, which a sandboxed suite never gets.
 * The board's own keys still win over a project entry of the same name.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

/** A runner that passes only when `AFT610_KEY` is `expected` (it never prints the value). */
const suite = (projectEnv: Record<string, string> | undefined): Promise<SuiteOutcome> => {
  const root = runs.root("test-run-project-env-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "suite.cjs");
  writeFileSync(
    script,
    `${runs.guard()}
const ok = process.env.AFT610_KEY === "sk-test-aft610" && process.env.APP_URL === undefined;
console.log(ok ? "  2 passed (1.0s)" : "  1 failed");
process.exit(ok ? 0 : 1);`,
  );
  return runs.run(
    runSuite({
      cwd: worktree,
      command: `'${process.execPath}' '${script}'`,
      outputRel: "test-results",
      reportDir: join(root, "kept"),
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
      ...(projectEnv === undefined ? {} : { projectEnv }),
    }),
  );
};

test("AFT-610: the suite gets the project's secrets through projectEnv", async () => {
  expect((await suite({ AFT610_KEY: "sk-test-aft610" })).kind).toBe("passed");
});

test("AFT-610: without projectEnv the suite has no project secret", async () => {
  expect((await suite(undefined)).kind).not.toBe("passed");
});
