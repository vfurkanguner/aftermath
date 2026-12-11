import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { physicalPath } from "../fs/physical-path.js";

/**
 * Claude Code worktrees (owner request 2026-12-11): `claude --worktree` makes a git linked worktree
 * at `<repo>/.claude/worktrees/<name>`. That folder is project code on another branch, not Claude
 * config, so the approval gate treats it as any other folder outside the cwd ("Always allow this
 * folder" included). Everything else under `.claude` stays guarded.
 */
const CLAUDE_DIR = ".claude";
const WORKTREES_DIR = "worktrees";
const GIT_ENTRY = ".git";
const GITDIR_PREFIX = "gitdir:";

export interface ClaudeWorktree {
  /** The index of the hop's `.claude` segment in `path.split(sep)`; the hop is `.claude/worktrees/<name>`. */
  readonly hop: number;
  /** `<repo>`: the repository whose git dir (`<repo>/.git`) holds the worktree. */
  readonly repoRoot: string;
  /** `<repo>/.claude/worktrees`: "Always allow all worktrees of this repo" remembers it. */
  readonly container: string;
  /** `<repo>/.claude/worktrees/<name>`: the worktree's top-level. */
  readonly top: string;
}

/** A real directory: not a symlink, and spelled as its physical path. Throws when missing. */
const isPlainDir = (dir: string): boolean => {
  const stats = lstatSync(dir);
  return stats.isDirectory() && !stats.isSymbolicLink() && physicalPath(dir) === dir;
};

/**
 * The path a git pointer file names, resolved from `base`: a regular file with one link (no
 * symlink, no hardlink), holding `gitdir: <path>` (`prefixed`) or a bare path. Null otherwise.
 */
const readPointer = (file: string, base: string, prefixed: boolean): string | null => {
  const stats = lstatSync(file);
  if (!stats.isFile() || stats.nlink !== 1) return null;
  const text = readFileSync(file, "utf8").trim();
  if (prefixed && !text.startsWith(GITDIR_PREFIX)) return null;
  const named = (prefixed ? text.slice(GITDIR_PREFIX.length) : text).trim();
  return named === "" || named.includes("\n") ? null : resolve(base, named);
};

/**
 * The Claude Code worktree `path` (physical) lies in, or null. Fail closed, every check exact:
 * the first `.claude` segment followed by `worktrees` and a `<name>` (exact case: a case variant is
 * never one; a dot-name never); `<repo>`, `.claude`, `worktrees` and `<name>` real directories (no
 * symlink anywhere); `<repo>/.git` a real directory; `<name>/.git` a regular file whose `gitdir:`
 * is a direct child of `<repo>/.git/worktrees`, and whose own `gitdir` file points back at
 * `<name>/.git` (git's two-way link, so a fake `.git` naming another worktree's entry fails).
 */
export const linkedClaudeWorktree = (path: string): ClaudeWorktree | null => {
  const segments = path.split(sep);
  const hop = segments.indexOf(CLAUDE_DIR);
  if (hop < 1 || segments[hop + 1] !== WORKTREES_DIR) return null;
  const name = segments[hop + 2];
  if (name === undefined || name === "" || name.startsWith(".")) return null;
  try {
    const repoRoot = segments.slice(0, hop).join(sep) || sep;
    const container = join(repoRoot, CLAUDE_DIR, WORKTREES_DIR);
    const top = join(container, name);
    for (const dir of [repoRoot, join(repoRoot, CLAUDE_DIR), container, top]) if (!isPlainDir(dir)) return null;
    const gitDirs = join(repoRoot, GIT_ENTRY, WORKTREES_DIR);
    if (!isPlainDir(join(repoRoot, GIT_ENTRY)) || !isPlainDir(gitDirs)) return null;
    const dotGit = join(top, GIT_ENTRY);
    const named = readPointer(dotGit, top, true);
    if (named === null) return null;
    const admin = physicalPath(named);
    if (dirname(admin) !== gitDirs || !isPlainDir(admin)) return null;
    const back = readPointer(join(admin, "gitdir"), admin, false);
    if (back === null || physicalPath(back) !== dotGit) return null;
    return { hop, repoRoot, container, top };
  } catch {
    return null;
  }
};

/**
 * `spelled` (a target as written, before symlinks are followed) names `.claude` or its `worktrees`
 * in another case (`.Claude/worktrees`, `.claude/Worktrees`). The physical path a case-insensitive
 * volume returns is canonical, so this is the only place a case variant still shows: such a target
 * never gets the worktree exemption (fail closed: it asks as before).
 */
export const spelledCaseVariant = (spelled: string): boolean => {
  const segments = spelled.split(sep);
  return segments.some((segment, i) => {
    if (segment.toLowerCase() !== CLAUDE_DIR) return false;
    if (segment !== CLAUDE_DIR) return true;
    const next = segments[i + 1];
    return next !== undefined && next.toLowerCase() === WORKTREES_DIR && next !== WORKTREES_DIR;
  });
};

/**
 * The segments of `path` below `root` (`path` inside `root`), without the hop of `worktree` (a
 * `linkedClaudeWorktree(path)`), when that hop lies below where the scan starts. `widen`: the scan
 * starts at `root`'s own first segment in `guarded` when it has one (a remembered folder in a
 * `.claude/worktrees` covers only real worktrees: anything else under it keeps its `.claude`).
 */
export const segmentsBelow = (
  root: string,
  path: string,
  worktree: ClaudeWorktree | null,
  guarded: ReadonlySet<string>,
  widen = false,
): string[] => {
  const rootSegments = root === sep ? [""] : root.split(sep);
  let start = rootSegments.length;
  if (widen) {
    const first = rootSegments.findIndex((segment) => guarded.has(segment.toLowerCase()));
    if (first >= 0) start = Math.min(start, first);
  }
  return path
    .split(sep)
    .flatMap((segment, i) =>
      i < start || (worktree !== null && i >= worktree.hop && i <= worktree.hop + 2) ? [] : [segment],
    );
};
