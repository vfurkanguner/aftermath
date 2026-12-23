import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { removeTreeEffect } from "../fs/remove-tree.js";
import { isGeneratedPath } from "./generated-paths.js";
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
  /** Uncommitted changes (untracked included), the harness's own `.aftermath/` and generated e2e output left out. */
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
    // The harness's own `.aftermath/` and generated e2e output (`e2e/artifacts/**`, rewritten by
    // every test run) do not make the tree dirty: the merge takes the committed head only.
    const dirty = status.some((r) => r.length > 3 && !r.slice(3).startsWith(HARNESS_DIR) && !isGeneratedPath(r.slice(3)));
    const count = (yield* git.run(dir, ["rev-list", "--count", `${baseSha}..${head}`], { readOnly: true })).trim();
    const ahead = Number.parseInt(count, 10);
    const facts: CardTreeFacts = { head, dirty, ahead: Number.isFinite(ahead) ? ahead : 0 };
    return facts;
  });

export type MergeTree =
  | { readonly kind: "clean"; readonly tree: string }
  | { readonly kind: "conflict" }
  /** git failed (not a conflict): its message. */
  | { readonly kind: "error"; readonly message: string };

/** git's message, one line, bounded (stderr's first non-empty line). */
export const gitMessage = (stderr: string, fallback: string): string => {
  const line = stderr.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return line === undefined ? fallback : line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

/**
 * §2 step 3: `git merge-tree --write-tree M H` (in core: no working tree touched). A conflict is
 * exit 1 with its tree and the conflicted files' entries on stdout; any other failure (a git
 * error, a missing object) is an `error` with git's message, never a conflict.
 */
export const mergeTree = (git: HarnessGit, target: string, head: string) =>
  Effect.gen(function* () {
    const ran = yield* git.exec(git.realRoot, ["merge-tree", "--write-tree", "--no-messages", target, head], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    const lines = ran.stdout.split("\n").filter((l) => l !== "");
    const tree = sha(lines[0] ?? "");
    if (ran.code === 0 && tree !== null) return { kind: "clean", tree } as MergeTree;
    if (ran.code === 1 && tree !== null && lines.length > 1) return { kind: "conflict" } as MergeTree;
    return { kind: "error", message: gitMessage(ran.stderr, `git merge-tree exited ${ran.code}`) } as MergeTree;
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
      // `-x`: ignored files too (node_modules, a planted `.npmrc`): what the last checks' card code
      // left there must not reach the harness's unsandboxed dependency step (`merge-deps.ts`).
      yield* git.run(path, ["clean", "-ffdqx"], { timeoutMs: MERGE_GIT_TIMEOUT_MS });
      return path;
    }
    // Harness 2026-12-23: a tree that will not go is moved aside (`removeTree`); one that can be
    // neither removed nor moved is the same "no merge worktree" as an unsafe path, never a defect.
    const removed = yield* removeTreeEffect(path).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!removed) return null;
    yield* git.run(git.realRoot, ["worktree", "prune"]);
    yield* git.run(git.realRoot, ["worktree", "add", "--detach", "--force", "-q", path, merged], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    return path;
  });

/** The paths the merge `S` changes against the target `M` (the card's own change, as merged). */
export const mergedPaths = (git: HarnessGit, target: string, merged: string) =>
  git.records(git.realRoot, ["diff", "--name-only", "-z", "--no-renames", target, merged]);

export type CardMerge =
  /** The target is merged in (`MERGE_HEAD` = M), markers left in `files`. */
  | { readonly kind: "merged"; readonly files: ReadonlyArray<string> }
  /**
   * git did not merge it (a lock, a git error): git's message. `started`: a merge of M was left in
   * progress (the caller aborts it); otherwise nothing of M is in the card.
   */
  | { readonly kind: "failed"; readonly message: string; readonly started: boolean };

/**
 * §2a: the conflict sent back. In the card's worktree (git as the harness; no card code runs):
 * `git merge --no-commit M`, leaving the conflict markers. Merged only when git stopped on
 * conflicts (exit 1 with unmerged paths) or merged cleanly with the commit left to make (exit 0,
 * `MERGE_HEAD` = M); any other end is `failed` (the caller then leaves `base_sha` alone).
 */
export const mergeTargetIntoCard = (git: HarnessGit, cardPath: string, target: string) =>
  Effect.gen(function* () {
    const dir = yield* git.cardDir(cardPath);
    const ran = yield* git.exec(dir, [...git.identity, "merge", "--no-commit", "-q", target], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    const mergeHead = yield* git
      .run(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { readOnly: true })
      .pipe(Effect.map((s) => s.trim()), Effect.orElseSucceed(() => ""));
    const started = mergeHead === target;
    const failed = (fallback: string): CardMerge => ({ kind: "failed", message: gitMessage(ran.stderr, fallback), started });
    if (ran.code !== 0 && ran.code !== 1) return failed(`git merge exited ${ran.code}`);
    if (!started) return failed("git did not start the merge");
    const files = yield* git.records(dir, ["diff", "--name-only", "-z", "--diff-filter=U"]);
    if (ran.code === 1 && files.length === 0) return failed("git merge stopped without a conflict");
    return { kind: "merged", files } as CardMerge;
  });

/** Undoes `mergeTargetIntoCard` when the card was not sent back after all (`git merge --abort`). */
export const abortCardMerge = (git: HarnessGit, cardPath: string) =>
  Effect.gen(function* () {
    const dir = yield* git.cardDir(cardPath);
    yield* git.run(dir, ["merge", "--abort"], { timeoutMs: MERGE_GIT_TIMEOUT_MS });
  });

export type RevertCommit =
  /** The revert commit `R` (its only parent: the target the merge worktree was on). */
  | { readonly kind: "reverted"; readonly sha: string }
  /** git did not revert cleanly (a conflict, or a git error): its message; the worktree is reset. */
  | { readonly kind: "failed"; readonly message: string };

/**
 * C3 §3: the revert of the merge `merged` made in the merge worktree at `path`, which
 * `prepareMergeWorktree` left on the current target sha: `git revert --no-edit -m 1 <merged>`
 * (detached HEAD, so no branch moves). A conflict or any other failure aborts the revert and
 * resets the worktree to where it was; nothing of it stays.
 */
export const revertInWorktree = (git: HarnessGit, path: string, merged: string) =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(merged)) return { kind: "failed", message: "not a commit" } as RevertCommit;
    const before = sha(yield* git.run(path, ["rev-parse", "--verify", "HEAD^{commit}"], { readOnly: true }));
    if (before === null) return { kind: "failed", message: "the merge worktree has no HEAD" } as RevertCommit;
    const ran = yield* git.exec(path, [...git.identity, "revert", "--no-edit", "-m", "1", merged], {
      timeoutMs: MERGE_GIT_TIMEOUT_MS,
    });
    const after = sha(yield* git.run(path, ["rev-parse", "--verify", "HEAD^{commit}"], { readOnly: true }));
    if (ran.code === 0 && after !== null && after !== before) return { kind: "reverted", sha: after } as RevertCommit;
    yield* git.run(path, ["revert", "--abort"]).pipe(Effect.ignore);
    yield* git.run(path, ["reset", "--hard", "-q", before], { timeoutMs: MERGE_GIT_TIMEOUT_MS }).pipe(Effect.ignore);
    const message =
      ran.code === 0 ? "git made no revert commit" : gitMessage(ran.stderr || ran.stdout, `git revert exited ${ran.code}`);
    return { kind: "failed", message } as RevertCommit;
  });

/** Whether `ancestor` is reachable from `of` (`merge-base --is-ancestor`). */
export const isAncestor = (git: HarnessGit, ancestor: string, of: string) =>
  FULL_SHA.test(ancestor) && FULL_SHA.test(of)
    ? git.test(git.realRoot, ["merge-base", "--is-ancestor", ancestor, of]).pipe(Effect.map((r) => r.ok))
    : Effect.succeed(false);
