import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { PROJECT_CLAUDE_DENIED, validateExtraWritePath } from "../sandbox/policy.js";
import { AFTERMATH_DIR } from "../workdir.js";
import { isInsideDir } from "../fs/physical-path.js";
import { type ClaudeWorktree, linkedClaudeWorktree, segmentsBelow } from "./claude-worktrees.js";

/** A repository's top-level holds this entry: a directory, or a file in a linked worktree. */
const GIT_ENTRY = ".git";

/** The nearest ancestor of `path` (itself included) holding a `.git` entry, or null up to `/`. */
const gitTopLevel = (path: string): string | null => {
  let dir = path;
  for (;;) {
    if (existsSync(join(dir, GIT_ENTRY))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

/**
 * Claude config (`.claude`, `.mcp.json`) and any project's `.aftermath` (card worktrees, board
 * state). Case-folded, so a case variant on a case-insensitive volume is refused too (only
 * over-refuses).
 */
const REFUSED_NAMES: ReadonlySet<string> = new Set(
  [...PROJECT_CLAUDE_DENIED, AFTERMATH_DIR].map((name) => name.toLowerCase()),
);

/** What an outside-cwd ask may offer to remember. */
export interface RememberableFolders {
  /** "Always allow this folder". */
  readonly folder: string;
  /**
   * "Always allow all worktrees of this repo": `<repo>/.claude/worktrees`, offered only when `asked`
   * lies in a Claude Code worktree (`linkedClaudeWorktree`).
   */
  readonly worktrees?: string;
}

/** `validateExtraWritePath`, where `claude-dir` passes for a folder inside a Claude Code worktree hop. */
const folderOk = (folder: string, home: string, forbiddenRoots: ReadonlyArray<string>, worktree: ClaudeWorktree | null): boolean => {
  const issue = validateExtraWritePath(folder, home, forbiddenRoots);
  if (issue === "ok") return true;
  // `claude-dir` also names a credential root or the data dir, so it never passes on its own: the
  // folder must lie in the worktree hop, the repo itself must pass every rule, and no forbidden root
  // may be, hold or lie inside the folder. The folder's own segments below the hop were checked by
  // the caller.
  return (
    issue === "claude-dir" &&
    worktree !== null &&
    isInsideDir(worktree.container, folder) &&
    validateExtraWritePath(worktree.repoRoot, home, forbiddenRoots) === "ok" &&
    !forbiddenRoots.some((root) => isInsideDir(root, folder) || isInsideDir(folder, root))
  );
};

/**
 * Auto-mode approvals: the folders an ask for `asked` (an owner's outside-cwd path, physical) may
 * remember, or null when none may be offered. `folder`: the git top-level of `asked` when it lies in
 * a repository (a linked worktree's own top-level: its `.git` is a file), else its parent
 * directory. Null when that folder fails the extra-write-path rules (`/` or a top-level dir, the
 * home or above it, a persistence or credential location, a PATH dir, a credential root or the data
 * dir: `validateExtraWritePath`), or when the ask names Claude config or any project's `.aftermath`:
 * `asked` runs through a `.claude` directory, a `.mcp.json` or a `.aftermath` directory. The one
 * exception is a Claude Code worktree's hop (`<repo>/.claude/worktrees/<name>`, a real linked
 * worktree: `linkedClaudeWorktree`), which then also offers `worktrees`; a `.claude` below the
 * worktree's top-level is still refused.
 */
export const rememberableFolders = (
  asked: string,
  home: string,
  forbiddenRoots: ReadonlyArray<string>,
): RememberableFolders | null => {
  const worktree = linkedClaudeWorktree(asked);
  if (segmentsBelow(sep, asked, worktree, REFUSED_NAMES).some((segment) => REFUSED_NAMES.has(segment.toLowerCase()))) return null;
  const folder = gitTopLevel(asked) ?? dirname(asked);
  if (!folderOk(folder, home, forbiddenRoots, worktree)) return null;
  if (worktree === null || !folderOk(worktree.container, home, forbiddenRoots, worktree)) return { folder };
  return { folder, worktrees: worktree.container };
};

/** `rememberableFolders`' "Always allow this folder" alone. */
export const rememberableFolder = (
  asked: string,
  home: string,
  forbiddenRoots: ReadonlyArray<string>,
): string | null => rememberableFolders(asked, home, forbiddenRoots)?.folder ?? null;
