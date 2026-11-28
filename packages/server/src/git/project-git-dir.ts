import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { WorktreeError } from "@aftermath/contracts";
import { Effect } from "effect";
import { fold } from "../sandbox/policy.js";

/*
 * Ruling R9-8: the project's git dir, decided WITHOUT asking git. Git follows a `commondir` file
 * in any gitdir (the main `.git` included) and a worktree's `.git` pointer, and every one of
 * those files sits where a sandboxed turn may write (the project root, a worktree, the project
 * `.git`). Asking git would let a planted file point the sandbox's write roots, or the app's own
 * branch and worktree commands, at another repository. So the shape is checked on disk, fresh on
 * every call (no cache: a later plant is seen at once):
 *   - `<root>/.git` is a real directory (lstat: not a file, not a symlink) whose native realpath,
 *     folded, is `realpath(root)/.git`, folded;
 *   - `<root>/.git/commondir` does not exist (in any form);
 *   - a worktree's `.git` is a regular file `gitdir: <path>`; that gitdir is a real directory
 *     `<project .git>/worktrees/<name>` (by native realpath, folded), and its `commondir`, when
 *     present, is a regular file resolving to exactly the project `.git`.
 * Only small pointer files are read; logs carry the issue tag, never a path.
 */

const GIT_DIR = ".git";
const COMMONDIR = "commondir";
const WORKTREES_DIR = "worktrees";
const GITDIR_PREFIX = "gitdir:";
/** A pointer file is one short line; anything larger is not one git wrote. */
const POINTER_MAX_BYTES = 4096;
/** What a project `.git` keeps out of every sandboxed turn's reach (with each worktree's `commondir`). */
const DENIED_IN_GIT_DIR = [COMMONDIR, "config", "hooks"] as const;

export const PROJECT_GIT_ISSUES = [
  /** The root or its `.git` cannot be resolved. */
  "unreadable",
  /** `<root>/.git` is a file (a submodule or a linked checkout) or a symlink. */
  "git-dir-not-a-directory",
  /** `<root>/.git` resolves somewhere other than `<root>/.git`. */
  "git-dir-outside",
  /** `<root>/.git/commondir` exists: git would follow it to another repository. */
  "commondir-present",
  /** The worktree's `.git` is not a `gitdir:` pointer file. */
  "worktree-pointer",
  /** The worktree's gitdir is not a real `<project .git>/worktrees/<name>` directory. */
  "worktree-gitdir-outside",
  /** The worktree gitdir's `commondir` does not resolve to the project `.git`. */
  "worktree-commondir",
] as const;
export type ProjectGitIssue = (typeof PROJECT_GIT_ISSUES)[number];

export type ProjectGitCheck =
  | { readonly ok: true; readonly gitDir: string }
  | { readonly ok: false; readonly issue: ProjectGitIssue };

const refused = (issue: ProjectGitIssue): ProjectGitCheck => ({ ok: false, issue });

const realpathOrNull = (path: string): string | null => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

/** `lstat`, or null when nothing is there (any other error is treated as "something is there"). */
const lstatOrNull = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** A short regular file's first line, or null (missing, a symlink, a dir, too large, unreadable). */
const pointerLine = (path: string): string | null => {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > POINTER_MAX_BYTES) return null;
    return readFileSync(path, "utf8").split("\n")[0]?.trim() ?? null;
  } catch {
    return null;
  }
};

const isRealDir = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

const same = (a: string, b: string): boolean => fold(a) === fold(b);

/** The project's own git dir (`<root>/.git`, its native realpath), or why it cannot be trusted. */
export const projectGitDir = (root: string): ProjectGitCheck => {
  try {
    const realRoot = realpathOrNull(root);
    if (realRoot === null) return refused("unreadable");
    const dotGit = join(root, GIT_DIR);
    if (!isRealDir(dotGit)) return refused("git-dir-not-a-directory");
    const gitDir = realpathOrNull(dotGit);
    if (gitDir === null) return refused("unreadable");
    if (!same(gitDir, join(realRoot, GIT_DIR))) return refused("git-dir-outside");
    if (lstatOrNull(join(gitDir, COMMONDIR)) !== null) return refused("commondir-present");
    return { ok: true, gitDir };
  } catch {
    return refused("unreadable");
  }
};

/**
 * A card worktree of the project: its links into the project `.git` are the ones git itself
 * writes for `git worktree add`, and nothing else. Returns the project's git dir (the only common
 * dir a worktree turn may write), or why the worktree cannot be trusted.
 */
export const worktreeGitDir = (root: string, worktree: string): ProjectGitCheck => {
  const project = projectGitDir(root);
  if (!project.ok) return project;
  try {
    const pointer = pointerLine(join(worktree, GIT_DIR));
    if (pointer === null || !pointer.startsWith(GITDIR_PREFIX)) return refused("worktree-pointer");
    const named = pointer.slice(GITDIR_PREFIX.length).trim();
    if (named === "") return refused("worktree-pointer");
    const gitdir = resolve(worktree, named);
    if (!isRealDir(gitdir)) return refused("worktree-gitdir-outside");
    const realGitdir = realpathOrNull(gitdir);
    if (realGitdir === null || !same(dirname(realGitdir), join(project.gitDir, WORKTREES_DIR))) {
      return refused("worktree-gitdir-outside");
    }
    const commondirFile = join(realGitdir, COMMONDIR);
    if (lstatOrNull(commondirFile) !== null) {
      const line = pointerLine(commondirFile);
      if (line === null || line === "") return refused("worktree-commondir");
      const common = realpathOrNull(resolve(realGitdir, line));
      if (common === null || !same(common, project.gitDir)) return refused("worktree-commondir");
    }
    return project;
  } catch {
    return refused("unreadable");
  }
};

/**
 * Deny-write entries for every sandboxed turn of the project: the project `.git`'s `commondir`,
 * `config` and `hooks` (a redirect, or a program run outside the sandbox by the owner's next git
 * command), and each worktree gitdir's `commondir`. Listed afresh on each call.
 */
export const projectGitDenyPaths = (gitDir: string): ReadonlyArray<string> => {
  const paths: Array<string> = DENIED_IN_GIT_DIR.map((entry) => join(gitDir, entry));
  try {
    for (const name of readdirSync(join(gitDir, WORKTREES_DIR))) {
      paths.push(join(gitDir, WORKTREES_DIR, name, COMMONDIR));
    }
  } catch {
    // No worktrees dir yet: nothing more to deny.
  }
  return paths;
};

/**
 * The app's own git operations on a project (branch creation, worktree add, re-attach, removal,
 * status) start here: a project whose `.git` is not in its checked shape is refused with
 * `WorktreeError{ unsafe-repo }`, so the app never follows a planted `commondir`.
 */
export const requireProjectGitDir = (root: string): Effect.Effect<string, WorktreeError> =>
  Effect.suspend(() => {
    const check = projectGitDir(root);
    if (check.ok) return Effect.succeed(check.gitDir);
    console.error(`[server] git: project repo refused (${check.issue})`);
    return Effect.fail(new WorktreeError({ reason: "unsafe-repo" }));
  });
