import { join } from "node:path";
import type { SandboxPolicy, SandboxPrefs } from "@aftermath/contracts";
import { projectGitDenyPaths, projectGitDir, worktreePointerDenyPath } from "../git/project-git-dir.js";
import { MERGE_DIR } from "../git/worktree.js";
import { realpathCached, sandboxPolicyFor } from "./policy.js";

/**
 * AFT-615: whether a harness check's `cwd` may hold unix sockets: only a worktree the app made,
 * known from the app's own records, never from a file in it. That is one of the project's held
 * worktrees (the board's rows), or the merge queue's worktree under `<root>/.aftermath/merge/`
 * (the queue's own, with no row; a root chat cannot write `.aftermath`). Never the owner's
 * checkout (main's runs), where unsandboxed processes listen.
 */
export const harnessCwdSockets = (projectRoot: string, cwd: string, heldPaths: ReadonlyArray<string>): boolean => {
  const real = realpathCached(cwd);
  const within = (dir: string) => real === dir || real.startsWith(`${dir}/`);
  if (heldPaths.some((held) => within(realpathCached(held)))) return true;
  const realRoot = realpathCached(projectRoot);
  const mergeRoot = join(realRoot, MERGE_DIR);
  const slotsRoot = join(realRoot, ".aftermath", "slots");
  return real.startsWith(`${mergeRoot}/`) || real.startsWith(`${slotsRoot}/`);
};

/**
 * The sandbox policy of a command the harness runs on card code outside a turn (C3 merge checks):
 * as for a worktree turn, writable in `cwd` (the merge worktree), the temp roots and the caches,
 * with the project's `.git` and the worktree's `.git` pointer not writable (P10-R16: the harness
 * runs git there afterwards). Undefined when the project is not a usable git checkout or the
 * policy fails its checks (the caller waits).
 */
export const harnessCheckPolicy = (input: {
  readonly projectRoot: string;
  readonly cwd: string;
  readonly prefs: SandboxPrefs;
  readonly home: string;
  readonly accountConfigDirs: ReadonlyArray<string>;
  readonly dataDir: string;
  /** The project's held worktree paths (their project Claude config is denied too). */
  readonly heldPaths: ReadonlyArray<string>;
}): SandboxPolicy | undefined => {
  const check = projectGitDir(input.projectRoot);
  if (!check.ok) return undefined;
  const cwd = realpathCached(input.cwd);
  const policy = sandboxPolicyFor({
    cwd,
    cwdSockets: harnessCwdSockets(input.projectRoot, cwd, input.heldPaths),
    worktreeGitCommonDir: null,
    excluded: [...projectGitDenyPaths(check.gitDir), worktreePointerDenyPath(input.cwd)],
    prefs: input.prefs,
    home: input.home,
    accountConfigDirs: input.accountConfigDirs,
    dataDir: input.dataDir,
    turnConfigDir: null,
    // No thread: no attachment is readable.
    threadId: null,
    projectRoots: [input.projectRoot, ...input.heldPaths],
  });
  return policy.ok ? policy.policy : undefined;
};
