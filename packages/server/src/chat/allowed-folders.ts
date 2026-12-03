import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { PROJECT_CLAUDE_DENIED, validateExtraWritePath } from "../sandbox/policy.js";
import { AFTERMATH_DIR } from "../workdir.js";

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

/**
 * Auto-mode approvals: the folder "Always allow this folder" remembers for `asked` (an owner's
 * outside-cwd path, physical), or null when none may be offered. The git top-level of `asked` when
 * it lies in a repository (a linked worktree's own top-level: its `.git` is a file), else its
 * parent directory. Null when that folder fails the extra-write-path rules (`/` or a top-level dir,
 * the home or above it, a persistence or credential location, a PATH dir, a credential root or the
 * data dir: `validateExtraWritePath`), or when the ask names the project's Claude config or any
 * project's `.aftermath`: `asked` runs through a `.claude` directory, a `.mcp.json` or a
 * `.aftermath` directory (so the folder is, holds or lies inside one).
 */
export const rememberableFolder = (
  asked: string,
  home: string,
  forbiddenRoots: ReadonlyArray<string>,
): string | null => {
  if (asked.split(sep).some((segment) => REFUSED_NAMES.has(segment.toLowerCase()))) return null;
  const folder = gitTopLevel(asked) ?? dirname(asked);
  if (validateExtraWritePath(folder, home, forbiddenRoots) !== "ok") return null;
  return folder;
};
