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

/** `test`, skipped where git cannot run (see `GIT_RUNS`). */
export const gitTest = test.skipIf(!GIT_RUNS);
/** `test`, skipped where `ps` cannot run (see `PS_RUNS`). */
export const psTest = test.skipIf(!PS_RUNS);
