import { spawnSync } from "node:child_process";
import { test } from "vite-plus/test";

/*
 * Which system tools this environment can run. The merge queue runs a card's unit tests under the
 * harness check sandbox (`sandbox-exec`), where macOS refuses to exec Xcode's git behind the
 * `/usr/bin/git` shim ("can't exec …/Xcode.app/…/git (errno=Operation not permitted)") and the
 * setuid `/bin/ps` (`spawn EPERM`). There, the tests that drive a real repo or read the process
 * table cannot run: they are reported as skipped instead of failing every card that touches this
 * package. Everywhere the tools run (a developer's shell, the board's own runs) the tests run as
 * before.
 */

const runs = (cmd: string, args: ReadonlyArray<string>): boolean =>
  spawnSync(cmd, args, { stdio: "ignore", timeout: 10_000 }).status === 0;

export const GIT_RUNS: boolean = runs("git", ["--version"]);
/** The same `ps` call shape as `suite-pids.ts` (`/bin/ps -axo …`), on this process only. */
export const PS_RUNS: boolean = runs("/bin/ps", ["-o", "pid=", "-p", String(process.pid)]);

/**
 * `AFTERMATH_REQUIRE_TOOLS=1`: a missing tool fails the tests instead of skipping them (a run that
 * must not go green by skipping: a developer's shell, a CI outside the check sandbox).
 */
const REQUIRE_TOOLS = process.env.AFTERMATH_REQUIRE_TOOLS === "1";

/**
 * A skip is never silent: each test file that skips says so on stderr, once, with the tool and
 * why, so a merge check's log shows how much it did not run.
 */
export const guarded = (tool: string, ok: boolean) => {
  if (ok || REQUIRE_TOOLS) return test;
  process.stderr.write(
    `[test-support] ${tool} cannot run here (sandboxed?): this file's ${tool} tests are SKIPPED, not passed. ` +
      "Set AFTERMATH_REQUIRE_TOOLS=1 to fail instead.\n",
  );
  return test.skip;
};

// Each wrapper is built where it is used (`git-test.ts`; `guarded("ps", PS_RUNS)` in agent-pids), so
// a file prints only the warnings of the tools it needs.
