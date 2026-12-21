import type { RunnerBranch } from "@aftermath/contracts";
import { Effect } from "effect";
import { captureWorktree, MoveGitRefused } from "../git/move.js";
import { type HarnessGit, harnessGit, removeWorktree } from "../git/worktree.js";

/*
 * Runner runs (AFT-630) §Git. Out: the card's worktree is captured as a thread move captures it
 * (`captureWorktree`: commits past the base and a WIP commit, in a bundle); the runner applies it
 * with the thread move's `applyBundle`. Back: the runner captures its worktree the same way and
 * this Mac puts the result into the card's own worktree (`returnToWorktree`), only when that
 * worktree is still exactly what was sent (nothing ran here meanwhile), so no work is ever lost.
 */

const LONG_MS = 30 * 60_000;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const failed = () => new MoveGitRefused("failed");

/** The tree a captured branch stands for (its WIP commit's, else its tip's). */
const treeOf = (git: HarnessGit, dir: string, b: { tipSha: string; wipSha: string | null }) =>
  git.run(dir, ["rev-parse", "--verify", "-q", `${b.wipSha ?? b.tipSha}^{tree}`], { readOnly: true }).pipe(
    Effect.map((s) => s.trim()),
    Effect.mapError(failed),
  );

/**
 * Puts the branch a runner handed back into the card's worktree: its commits on the card branch
 * (a fast-forward of what was sent) and its uncommitted work back unstaged. Refused, changing
 * nothing, when the worktree is no longer what was sent (`branch-conflict`) or the bundle does not
 * hold what it claims (`refused`).
 */
export const returnToWorktree = (p: {
  readonly root: string;
  readonly worktreePath: string;
  readonly slug: string;
  /** What this Mac sent. */
  readonly sent: RunnerBranch;
  /** What the runner handed back, and its bundle (null: nothing past the base). */
  readonly result: RunnerBranch;
  readonly bundleFile: string | null;
  /** A scratch folder for the re-capture. */
  readonly staging: string;
  readonly runId: string;
}): Effect.Effect<{ readonly changed: boolean }, MoveGitRefused> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(p.root).pipe(Effect.mapError(failed));
    const dir = yield* git.cardDir(p.worktreePath).pipe(Effect.mapError(failed));
    if (!FULL_SHA.test(p.result.tipSha) || (p.result.wipSha !== null && !FULL_SHA.test(p.result.wipSha))) return yield* Effect.fail(new MoveGitRefused("refused"));
    // Still what was sent: the same tip and the same tree (committed and uncommitted work).
    const now = yield* captureWorktree({ root: p.root, worktreePath: p.worktreePath, slug: p.slug, storedBaseSha: p.sent.baseSha, staging: p.staging, moveId: `rr-${p.runId}` });
    if (now.tipSha !== p.sent.tipSha) return yield* Effect.fail(new MoveGitRefused("branch-conflict"));
    const nowTree = yield* treeOf(git, dir, now);
    const sentTree = yield* treeOf(git, dir, p.sent);
    if (nowTree !== sentTree) return yield* Effect.fail(new MoveGitRefused("branch-conflict"));
    if (p.bundleFile !== null) {
      const verified = yield* git.exec(dir, ["bundle", "verify", "-q", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(failed));
      if (verified.code !== 0) return yield* Effect.fail(new MoveGitRefused("refused"));
      yield* git.run(dir, ["bundle", "unbundle", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(failed));
    }
    const has = (rev: string) => git.test(dir, ["cat-file", "-e", rev]).pipe(Effect.map((r) => r.ok), Effect.orElseSucceed(() => false));
    if (!(yield* has(`${p.result.tipSha}^{commit}`))) return yield* Effect.fail(new MoveGitRefused("refused"));
    if (p.result.wipSha !== null && !(yield* has(`${p.result.wipSha}^{commit}`))) return yield* Effect.fail(new MoveGitRefused("refused"));
    // Only forward: the runner's tip must follow what was sent.
    const ff = yield* git.test(dir, ["merge-base", "--is-ancestor", p.sent.tipSha, p.result.tipSha]).pipe(Effect.mapError(failed));
    if (!ff.ok) return yield* Effect.fail(new MoveGitRefused("branch-conflict"));
    const resultTree = yield* treeOf(git, dir, p.result);
    if (p.result.tipSha === p.sent.tipSha && resultTree === sentTree) return { changed: false };
    // The worktree is exactly what was sent, and all of it is in the runner's result: replace it.
    yield* git.run(dir, ["reset", "-q", "--hard", p.result.tipSha], { timeoutMs: LONG_MS }).pipe(Effect.mapError(failed));
    yield* git.run(dir, ["clean", "-q", "-f", "-d"], { timeoutMs: LONG_MS }).pipe(Effect.mapError(failed));
    if (p.result.wipSha !== null) {
      yield* git.run(dir, ["restore", `--source=${p.result.wipSha}`, "--worktree", "--", "."], { timeoutMs: LONG_MS }).pipe(Effect.mapError(failed));
    }
    return { changed: true };
  });

/**
 * Runner: drops a run's worktree and its own branch (`aftermath/rr-<run>`) once the Mac took the
 * work back or gave it up. Force: the branch's commits now live on the card's branch on the Mac.
 */
export const dropRunWorktree = (root: string, applied: { readonly path: string; readonly branch: string }): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!applied.branch.startsWith("aftermath/rr-")) return;
    yield* removeWorktree(root, applied.path, applied.branch, { force: true, deleteBranch: false }).pipe(Effect.ignore);
    const git = yield* harnessGit(root);
    yield* git.run(git.realRoot, ["branch", "-q", "-D", applied.branch]);
  }).pipe(Effect.ignore);
