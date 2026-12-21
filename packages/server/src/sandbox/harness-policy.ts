import type { SandboxPolicy, SandboxPrefs } from "@aftermath/contracts";
import { projectGitDenyPaths, projectGitDir, worktreePointerDenyPath } from "../git/project-git-dir.js";
import { realpathCached, sandboxPolicyFor } from "./policy.js";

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
    // AFT-615: sockets in the cwd only when it is one of the project's worktrees (the board's
    // rows), never the owner's checkout (main's runs) where unsandboxed processes listen.
    cwdSockets: input.heldPaths.some((held) => {
      const root = realpathCached(held);
      return cwd === root || cwd.startsWith(`${root}/`);
    }),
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
