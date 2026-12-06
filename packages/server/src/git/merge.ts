import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { type HarnessGit, MERGE_DIR } from "./worktree.js";

/*
 * C3 §2, §2a (spec `2026-12-06-c3-merge-queue-design.md`): the merge queue's git. Every call goes
 * through `harnessGit` (hooks off, filter drivers emptied, no signing); nothing here moves a
 * branch of the checkout (that is `mergeFastForward` in `sync.ts`, under the locks).
 */

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Checkouts and merges of a whole tree may take a while on a big repository. */
export const MERGE_GIT_TIMEOUT_MS = 120_000;
const HARNESS_DIR = ".aftermath/";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

const sha = (out: string): string | null => {
  const s = out.trim();
  return FULL_SHA.test(s) ? s : null;
};

/** What `mergeOne` step 1 reads of the card's worktree. */
export interface CardTreeFacts {
  /** The pinned head `H`. */
  readonly head: string;
  /** Uncommitted changes (untracked included), the harness's own `.aftermath/` left out. */
  readonly dirty: boolean;
  /** Commits on `H` beyond the base. */
  readonly ahead: number;
}

export const cardTreeFacts = (git: HarnessGit, cardPath: string, baseSha: string) =>
  Effect.gen(function* () {
    const dir = yield* git.cardDir(cardPath);
    const head = sha(yield* git.run(dir, ["rev-parse", "--verify", "HEAD^{commit}"], { readOnly: true }));
    if (head === null) return null;
    const status = yield* git.records(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    const dirty = status.some((r) => r.length > 3 && !r.slice(3).startsWith(HARNESS_DIR));
    const count = (yield* git.run(dir, ["rev-list", "--count", `${baseSha}..${head}`], { readOnly: true })).trim();
    const ahead = Number.parseInt(count, 10);
    const facts: CardTreeFacts = { head, dirty, ahead: Number.isFinite(ahead) ? ahead : 0 };
    return facts;
  });

export type MergeTree = { readonly kind: "clean"; readonly tree: string } | { readonly kind: "conflict" };

/** §2 step 3: `git merge-tree --write-tree M H` (in core: no working tree touched). */
export const mergeTree = (git: HarnessGit, target: string, head: string) =>
  Effect.gen(function* () {
    const ran = yield* git.test(git.realRoot, ["merge-tree", "--write-tree", "--no-messages", target, head], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    if (!ran.ok) return { kind: "conflict" } as MergeTree;
    const tree = sha(ran.stdout.split("\n")[0] ?? "");
    if (tree === null) return { kind: "conflict" } as MergeTree;
    return { kind: "clean", tree } as MergeTree;
  });

/** §2 step 4: the merge commit `S` of `tree` with parents `M` and `H` (never on any branch). */
export const commitMerge = (git: HarnessGit, p: { tree: string; target: string; head: string; message: string }) =>
  Effect.gen(function* () {
    const out = yield* git.run(
      git.realRoot,
      [...git.identity, "commit-tree", p.tree, "-p", p.target, "-p", p.head, "-F", "-"],
      { input: p.message },
    );
    return sha(out);
  });

export const mergeWorktreePath = (realRoot: string, projectId: string): string | null =>
  SAFE_ID.test(projectId) ? join(realRoot, MERGE_DIR, projectId) : null;

const isDir = async (path: string) => {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * §2 step 4: `S` checked out in the project's reused detached merge worktree
 * (`.aftermath/merge/<projectId>`): `reset --hard S` each time, untracked files cleaned (ignored
 * ones, like an install's `node_modules`, kept for the next merge). Made with `worktree add
 * --detach` when missing; a folder there that is not that worktree is deleted first. Its path.
 */
export const prepareMergeWorktree = (git: HarnessGit, projectId: string, merged: string) =>
  Effect.gen(function* () {
    const path = mergeWorktreePath(git.realRoot, projectId);
    if (path === null) return null;
    const parent = join(git.realRoot, MERGE_DIR);
    yield* Effect.promise(() => mkdir(parent, { recursive: true }));
    // No symlink on the way: the folder is exactly where it should be.
    const real = yield* Effect.promise(() => realpath(parent).catch(() => null));
    if (real !== parent) return null;
    // The checks ran card code in this folder (sandboxed, its `.git` pointer denied): before any
    // git runs in it, its links into the project `.git` must be exactly the ones `worktree add`
    // writes (`worktreeGitDir`), or a rewritten pointer could hand git a planted config. Anything
    // else is deleted and made again.
    const reusable =
      (yield* Effect.promise(() => isDir(path))) &&
      git.trustedWorktree(path) &&
      (yield* git
        .run(path, ["rev-parse", "--path-format=absolute", "--show-toplevel"], { readOnly: true })
        .pipe(
          Effect.map((top) => top.trim() === path),
          Effect.orElseSucceed(() => false),
        ));
    if (reusable) {
      yield* git.run(path, ["reset", "--hard", "-q", merged], { timeoutMs: MERGE_GIT_TIMEOUT_MS });
      yield* git.run(path, ["clean", "-ffdq"], { timeoutMs: MERGE_GIT_TIMEOUT_MS });
      return path;
    }
    yield* Effect.promise(() => rm(path, { recursive: true, force: true }));
    yield* git.run(git.realRoot, ["worktree", "prune"]);
    yield* git.run(git.realRoot, ["worktree", "add", "--detach", "--force", "-q", path, merged], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    return path;
  });

/** The paths the merge `S` changes against the target `M` (the card's own change, as merged). */
export const mergedPaths = (git: HarnessGit, target: string, merged: string) =>
  git.records(git.realRoot, ["diff", "--name-only", "-z", "--no-renames", target, merged]);

/**
 * §2a: the conflict sent back. In the card's worktree (git as the harness; no card code runs):
 * `git merge --no-commit --no-ff M`, leaving the conflict markers. The conflicted paths.
 */
export const mergeTargetIntoCard = (git: HarnessGit, cardPath: string, target: string) =>
  Effect.gen(function* () {
    const dir = yield* git.cardDir(cardPath);
    // Exit 1: the merge stopped on conflicts (what is expected here).
    yield* git.test(dir, [...git.identity, "merge", "--no-commit", "--no-ff", "-q", target], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    return yield* git.records(dir, ["diff", "--name-only", "-z", "--diff-filter=U"]);
  });

/** Undoes `mergeTargetIntoCard` when the card was not sent back after all (`git merge --abort`). */
export const abortCardMerge = (git: HarnessGit, cardPath: string) =>
  Effect.gen(function* () {
    const dir = yield* git.cardDir(cardPath);
    yield* git.run(dir, ["merge", "--abort"], { timeoutMs: MERGE_GIT_TIMEOUT_MS });
  });

/** Whether `ancestor` is reachable from `of` (`merge-base --is-ancestor`). */
export const isAncestor = (git: HarnessGit, ancestor: string, of: string) =>
  FULL_SHA.test(ancestor) && FULL_SHA.test(of)
    ? git.test(git.realRoot, ["merge-base", "--is-ancestor", ancestor, of]).pipe(Effect.map((r) => r.ok))
    : Effect.succeed(false);
