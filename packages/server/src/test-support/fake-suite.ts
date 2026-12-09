import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

/*
 * Test-only: fake e2e suites that never outlive their test (hotfix 2026-12-09).
 *
 * The suite runner starts every suite in its own process group (`spawnGroup`, detached), so a test
 * worker that died, or a test that timed out and stopped awaiting, used to leave the fake suite
 * running forever (32 of them, some for 1.5 days, load ~440). Three layers now:
 * - `fakeSuiteGuard()`: the fixture's first lines. The process notes its pid in the test's pid dir,
 *   and exits on its own after a hard self-timeout, or as soon as the test process that wrote it
 *   (or its own parent) is gone.
 * - `SuiteRuns`: every run of a test goes through it; `cleanup()` (in `afterEach`) interrupts the
 *   runs still going (the runner then kills their trees), waits for them, and SIGKILLs the group
 *   and pid of every noted process still alive, on success, failure and timeout alike.
 * - `cleanup()` resolves those it had to kill: the guard assertion (`toEqual([])`) that the runner
 *   and the fixtures cleaned up after themselves.
 *
 * No `ps` here: a sandboxed card thread may not run it, and the pid notes are exact.
 */

/** The hard limit of a fake suite's life. */
export const FAKE_SUITE_SELF_TIMEOUT_MS = 60_000;
/** How often a fake suite checks that its owner is alive. */
const OWNER_POLL_MS = 250;
export const EXIT_OWNER_GONE = 97;
export const EXIT_SELF_TIMEOUT = 98;
/** Overrides the owner pid the guard watches (a test of the guard itself). */
export const FAKE_SUITE_OWNER_ENV = "FAKE_SUITE_OWNER";

/**
 * JS (CommonJS) source to put first in a fake suite. It notes `process.pid` in `pidsDir`, and
 * exits when its owner (this test process, unless `FAKE_SUITE_OWNER` names another) or its parent
 * is gone, or after `selfTimeoutMs`. Its timers are `unref`'d: a suite that ends normally is never
 * held up by them.
 */
export interface GuardOptions {
  readonly selfTimeoutMs?: number;
  /** Also exit when the parent changes (default). Off for a test that the runner itself kills it. */
  readonly watchParent?: boolean;
}

export const fakeSuiteGuard = (
  pidsDir: string,
  { selfTimeoutMs = FAKE_SUITE_SELF_TIMEOUT_MS, watchParent = true }: GuardOptions = {},
): string => `;(() => {
  const fs = require("node:fs");
  const pids = ${JSON.stringify(pidsDir)};
  fs.mkdirSync(pids, { recursive: true });
  fs.writeFileSync(require("node:path").join(pids, String(process.pid)), "");
  const owner = Number(process.env.${FAKE_SUITE_OWNER_ENV}) || ${process.pid};
  const parent = process.ppid;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  setInterval(() => {
    if (${watchParent ? "process.ppid !== parent || process.ppid === 1 || " : ""}!alive(owner)) process.exit(${EXIT_OWNER_GONE});
  }, ${OWNER_POLL_MS}).unref();
  setTimeout(() => process.exit(${EXIT_SELF_TIMEOUT}), ${selfTimeoutMs}).unref();
})();
`;

/** Whether `pid` is alive (signal 0). */
export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The noted pids in `pidsDir` still alive. */
export const livePids = (pidsDir: string): number[] => {
  let names: string[];
  try {
    names = readdirSync(pidsDir);
  } catch {
    return [];
  }
  return names
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid)
    .filter(isAlive);
};

const kill = (target: number): void => {
  try {
    process.kill(target, "SIGKILL");
  } catch {
    // Gone already, or not a group leader.
  }
};

/** SIGKILLs the group (when the pid leads one) and the pid of every live noted process. */
export const killNoted = (pidsDir: string): number[] => {
  const left = livePids(pidsDir);
  for (const pid of left) {
    kill(-pid);
    kill(pid);
  }
  return left;
};

/** The runs, temp dirs and noted fake-suite pids of one test file; `cleanup()` in `afterEach`. */
export class SuiteRuns {
  readonly pidsDir: string;
  private readonly roots: string[] = [];
  private readonly runs: { readonly abort: AbortController; readonly settled: Promise<void> }[] = [];

  constructor() {
    this.pidsDir = join(tmpdir(), `fake-suite-pids-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  }

  /** The guard for this file's fake suites (`fakeSuiteGuard` noting into `pidsDir`). */
  guard(options?: GuardOptions): string {
    return fakeSuiteGuard(this.pidsDir, options);
  }

  /** A temp dir of this test (`<tmpdir>/<prefix>XXXXXX`), removed by `cleanup()`. */
  root(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    this.roots.push(dir);
    return dir;
  }

  /** Runs `effect` (a `runSuite`), interruptible by `cleanup()`. */
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    const abort = new AbortController();
    const outcome = Effect.runPromise(effect, { signal: abort.signal });
    this.runs.push({ abort, settled: outcome.then(() => undefined, () => undefined) });
    return outcome;
  }

  /**
   * Interrupts every run still going and waits for it (the runner kills its tree), then SIGKILLs
   * every noted fake-suite process still alive, and removes the temp dirs. Resolves the pids it had
   * to kill: empty when the runner and the fixtures cleaned up after themselves.
   */
  async cleanup(): Promise<number[]> {
    const runs = this.runs.splice(0);
    for (const r of runs) r.abort.abort();
    await Promise.all(runs.map((r) => r.settled));
    const left = killNoted(this.pidsDir);
    rmSync(this.pidsDir, { recursive: true, force: true });
    for (const dir of this.roots.splice(0)) rmSync(dir, { recursive: true, force: true });
    return left;
  }
}
