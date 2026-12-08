import { spawnSync } from "node:child_process";
import { test } from "vite-plus/test";

/*
 * Which system tools this environment can run. The merge queue runs a card's unit tests under the
 * harness check sandbox (`sandbox-exec` with `seatbeltProfile`).
 *
 * - git: the profile's developer-tools exec ban once stopped Xcode's git behind the `/usr/bin/git`
 *   shim ("can't exec …/Xcode.app/…/git (errno=Operation not permitted)"). `GIT_EXEC_RULES` in
 *   `kanban/test-run.ts` now allows git's own binaries, so git should run in checks; `GIT_RUNS` stays
 *   as a guard for a developer dir the rule does not cover.
 * - ps: `/bin/ps` is setuid root, and the kernel refuses a sandboxed process the exec of a setuid
 *   binary (`spawn EPERM`) whatever the profile allows. The only bypass (`process-exec` with
 *   `no-sandbox`) would run ps outside the sandbox, where `ps -E` prints the environment of the
 *   owner's other processes (the server's included), so the profile does not grant it. The
 *   production callers (`suite-pids`, `agent-pids`) run in the unsandboxed server; only their tests
 *   run inside a check, and those skip there.
 *
 * Where a tool cannot run, its tests are reported as skipped (loudly, below) instead of failing every
 * card that touches this package. Everywhere the tools run (a developer's shell, the board's own
 * runs) the tests run as before.
 */

const runs = (cmd: string, args: ReadonlyArray<string>): boolean =>
  spawnSync(cmd, args, { stdio: "ignore", timeout: 10_000 }).status === 0;

export const GIT_RUNS: boolean = runs("git", ["--version"]);
/** The same `ps` call shape as `suite-pids.ts` (`/bin/ps -axo …`), on this process only. */
export const PS_RUNS: boolean = runs("/bin/ps", ["-o", "pid=", "-p", String(process.pid)]);

/**
 * `AFTERMATH_REQUIRE_TOOLS`: a missing tool fails the tests instead of skipping them (a run that
 * must not go green by skipping). `1`: every tool (a developer's shell, a CI outside the check
 * sandbox); a comma list (`git`): those tools only. Follow-ups E: the merge queue's checks set
 * `git` (`CHECK_REQUIRED_TOOLS_ENV`), so a check whose sandbox stops git fails loudly instead of
 * quietly skipping the real-git tests; ps cannot run there at all, so it still skips.
 */
export const requiredTools = (raw: string | undefined): ((tool: string) => boolean) => {
  const value = (raw ?? "").trim();
  if (value === "1") return () => true;
  const names = new Set(
    value
      .split(",")
      .map((n) => n.trim())
      .filter((n) => n !== ""),
  );
  return (tool) => names.has(tool);
};

const requires = requiredTools(process.env.AFTERMATH_REQUIRE_TOOLS);

/**
 * A skip is never silent: each test file that skips says so on stderr, once, with the tool and
 * why, so a merge check's log shows how much it did not run.
 */
export const guarded = (tool: string, ok: boolean) => {
  if (ok) return test;
  if (requires(tool)) {
    process.stderr.write(`[test-support] ${tool} cannot run here, and AFTERMATH_REQUIRE_TOOLS requires it: this file's ${tool} tests run and fail.\n`);
    return test;
  }
  process.stderr.write(
    `[test-support] ${tool} cannot run here (sandboxed?): this file's ${tool} tests are SKIPPED, not passed. ` +
      "Set AFTERMATH_REQUIRE_TOOLS=1 to fail instead.\n",
  );
  return test.skip;
};

// Each wrapper is built where it is used (`git-test.ts`; `guarded("ps", PS_RUNS)` in agent-pids), so
// a file prints only the warnings of the tools it needs.
