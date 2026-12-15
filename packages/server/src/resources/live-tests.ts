/*
 * The test runs the board started that are running now (the status bar's Resources): one entry per
 * `ProcessTree` (a suite, its app, the sandbox doctor) from its start to its kill, keyed by the
 * root's pid, with the suite's cwd (a card worktree's e2e folder, or the main check's temp
 * checkout). In memory only; the suite runner's own record (`suite-pids`) stays the floor.
 */

export interface LiveTestTree {
  readonly rootPid: number;
  readonly cwd: string;
  readonly startedAt: number;
}

const live = new Map<number, LiveTestTree>();

export const registerTestTree = (rootPid: number | undefined, cwd: string): void => {
  if (rootPid === undefined) return;
  live.set(rootPid, { rootPid, cwd, startedAt: Date.now() });
};

export const forgetTestTree = (rootPid: number | undefined): void => {
  if (rootPid !== undefined) live.delete(rootPid);
};

export const liveTestTrees = (): ReadonlyArray<LiveTestTree> => [...live.values()];
