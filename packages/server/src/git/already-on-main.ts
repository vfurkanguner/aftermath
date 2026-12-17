import { Effect } from "effect";
import type { BugProof } from "@aftermath/contracts";
import { type AlreadyOnMainFacts, type BugTestOnMain, shortSha, TEST_OUTPUT_TAIL } from "../kanban/already-on-main.js";
import type { CheckOutcome } from "../kanban/merge-checks.js";
import { countsAsDirty } from "./card-sync.js";
import { readHeads } from "./sync.js";
import { type HarnessGit, harnessGit } from "./worktree.js";

/*
 * Harness 2026-12-14: the git facts of "already on main" (`kanban/already-on-main.ts` decides).
 * Read only. Main is the project checkout's branch the card was made from (`baseRef`), as the
 * update from main reads it; a checkout on another branch, a detached one, or any git failure
 * answers null (nothing is decided).
 */

const FULL_SHA = /^[0-9a-f]{40}$/;
const sha = (s: string): string | null => (FULL_SHA.test(s.trim()) ? s.trim() : null);

/**
 * AFT-581: how the base already holds the card's head. `ancestor`: the head is an ancestor of the
 * base (the branch was merged by hand, or through another card); `holder` is the base commit that
 * brought it in (the merge commit, or the head itself when the base fast-forwarded onto it).
 * `patch`: every commit of the card's own beyond the base has a patch-identical commit on it
 * (`git cherry` lists only `-`: cherry-picked or rebased); `holder` is the base's commit.
 */
export type BaseHolds = { readonly kind: "ancestor" | "patch"; readonly holder: string };

/** Whether `base` already holds `head` (`BaseHolds`), or null. Read only; git failures answer null. */
export const baseHolds = (git: HarnessGit, head: string, base: string): Effect.Effect<BaseHolds | null> =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(head) || !FULL_SHA.test(base)) return null;
    const ro = { readOnly: true } as const;
    if ((yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", head, base])).ok) {
      if (head === base) return { kind: "ancestor", holder: head } as const;
      // The base's first-parent line, kept to the commits that descend from the head: the oldest
      // of them has the head as its first parent (the base moved onto it) or is the merge that
      // brought the head in.
      const shas = (args: ReadonlyArray<string>) =>
        git.run(git.realRoot, ["rev-list", ...args], ro).pipe(Effect.map((s) => s.split("\n").map(sha).filter((x): x is string => x !== null)));
      const descendants = new Set(yield* shas(["--ancestry-path", `${head}..${base}`]));
      const line = (yield* shas(["--first-parent", base, `^${head}`])).filter((s) => descendants.has(s));
      const last = line.at(-1);
      if (last === undefined) return { kind: "ancestor", holder: head } as const;
      const parent = sha(yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${last}^1`], ro).pipe(Effect.orElseSucceed(() => "")));
      return { kind: "ancestor", holder: parent === head ? head : last } as const;
    }
    const cherry = (yield* git.run(git.realRoot, ["cherry", base, head], ro)).split("\n").map((l) => l.trim()).filter((l) => l !== "");
    if (cherry.length === 0 || !cherry.every((l) => l.startsWith("-"))) return null;
    // Only when merging the head would change nothing (a merge of main into the card may carry a
    // change of its own that `git cherry`, which skips merges, never sees).
    const merged = yield* git.exec(git.realRoot, ["merge-tree", "--write-tree", base, head]);
    const mergedTree = merged.code === 0 ? sha(merged.stdout.split("\n")[0] ?? "") : null;
    const baseTree = sha(yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${base}^{tree}`], ro));
    return mergedTree !== null && mergedTree === baseTree ? ({ kind: "patch", holder: base } as const) : null;
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/** Main's commit and tree, then the branch's net change against it. `named`: shas to look up on main. */
export const readAlreadyOnMain = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly baseRef: string | null;
  readonly named: ReadonlyArray<string>;
  /**
   * AFT-581: the card's recorded base (`worktrees.base_sha`): the card's own commits are counted
   * since it, so a branch already merged into main (none of its commits beyond main) still has them.
   */
  readonly baseSha?: string;
}): Effect.Effect<AlreadyOnMainFacts | null> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktreePath);
    const checkout = yield* readHeads(git.realRoot);
    if (!checkout.ref.startsWith("refs/heads/")) return null;
    const main = checkout.ref.slice("refs/heads/".length);
    const baseRef = input.baseRef === null ? null : input.baseRef.replace(/^refs\/heads\//, "");
    if (baseRef !== null && baseRef !== main) return null;
    const mainSha = sha(checkout.head);
    const head = sha((yield* readHeads(dir)).head);
    if (mainSha === null || head === null) return null;
    const ro = { readOnly: true } as const;
    const treeOf = (commit: string) => git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${commit}^{tree}`], ro).pipe(Effect.map(sha));
    const mainTree = yield* treeOf(mainSha);
    const headTree = yield* treeOf(head);
    if (mainTree === null || headTree === null) return null;
    // Uncommitted work (the harness's own files aside) is work main does not hold.
    const status = yield* git.records(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    const dirty = status.some(countsAsDirty);
    // What a merge of the branch into main would write: main's own tree means nothing to add.
    const merged = yield* git.exec(git.realRoot, ["merge-tree", "--write-tree", mainSha, head]);
    const mergedTree = merged.code === 0 ? sha(merged.stdout.split("\n")[0] ?? "") : null;
    const list = (args: ReadonlyArray<string>) =>
      git.run(git.realRoot, ["rev-list", "--no-merges", ...args], ro).pipe(
        Effect.map((s) => s.split("\n").map(sha).filter((x): x is string => x !== null)),
        Effect.orElseSucceed((): string[] => []),
      );
    const beyondMain = (yield* list([head, `^${mainSha}`])).length;
    // AFT-581: the card's own commits since its recorded base, along the branch's first parents
    // (the card's side of every update from main), so a branch merged into main by hand (nothing
    // beyond main) still has them, and main's commits an update brought in never count.
    const recordedBase = input.baseSha !== undefined && FULL_SHA.test(input.baseSha) ? input.baseSha : null;
    const own = recordedBase === null ? [] : yield* list(["--first-parent", head, `^${recordedBase}`]);
    const ownCommits = Math.max(beyondMain, own.length);
    // Which base commit holds the card's newest commit of its own (merged in, or patch-identical).
    const newest = own[0] ?? head;
    const held = dirty ? null : yield* baseHolds(git, newest, mainSha);
    const netEmpty = !dirty && ((mergedTree !== null && mergedTree === mainTree) || (held?.kind === "ancestor" && newest === head));
    const commits: string[] = held === null || !netEmpty ? [] : [shortSha(held.holder)];
    for (const word of input.named) {
      const full = yield* git
        .run(git.realRoot, ["rev-parse", "--verify", "-q", `${word}^{commit}`], ro)
        .pipe(Effect.map(sha), Effect.catch(() => Effect.succeed(null)));
      if (full === null || commits.includes(shortSha(full))) continue;
      if ((yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", full, mainSha])).ok) commits.push(shortSha(full));
    }
    return {
      main,
      mainSha,
      netEmpty,
      ownCommits,
      treeIsMain: !dirty && headTree === mainTree,
      commits,
    };
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/** How long the regression test may run on main's code. */
export const BUG_TEST_ON_MAIN_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs the agent-written test command (review 2026-12-14: never in the harness's own process or
 * env). The engine's runner is the merge queue's (`runCheck` under `harnessSandbox`: the sandbox
 * policy and the safe env, never the owner's credentials); null: no sandbox could be built, so the
 * command does not run.
 */
export type BugTestRunner = (cwd: string, command: string, timeoutMs: number) => Effect.Effect<CheckOutcome | null>;

/** A check's outcome as the bug test's result on main. */
export const bugTestOfCheck = (outcome: CheckOutcome | null, timeoutMs: number): BugTestOnMain => {
  if (outcome === null) return { kind: "unchecked", why: "no sandbox could be built to run it" };
  if (outcome.kind === "passed") return { kind: "passed" };
  if (outcome.timedOut) return { kind: "unchecked", why: `the command ran past ${Math.round(timeoutMs / 1000)} s` };
  const tail = outcome.tail.trim().slice(-TEST_OUTPUT_TAIL);
  return { kind: "failed", detail: tail === "" ? `exit code ${outcome.exitCode}` : tail };
};

/**
 * The card's recorded regression test on main: its file must be in main's tree, then its command
 * runs (through `run`, sandboxed) in the card's worktree, which holds exactly main's tree
 * (`treeIsMain`), so it runs main's code. Never fails.
 */
export const checkBugTestOnMain = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly facts: AlreadyOnMainFacts;
  readonly proof: BugProof;
  readonly run: BugTestRunner;
  readonly timeoutMs?: number;
}): Effect.Effect<BugTestOnMain> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktreePath);
    const file = input.proof.testFile.replace(/^\.\//, "");
    if (file === "" || file.startsWith("/") || file.split("/").includes("..")) {
      return { kind: "unchecked", why: "the recorded test file is not a path inside the repository" } as const;
    }
    // `cat-file -e` exits 128 for a path the tree lacks: any non-zero exit is "not on main".
    const onMain = yield* git.exec(git.realRoot, ["cat-file", "-e", `${input.facts.mainSha}:${file}`]);
    if (onMain.code !== 0) return { kind: "missing" } as const;
    if (!input.facts.treeIsMain) {
      return { kind: "unchecked", why: `the card's worktree does not hold exactly ${input.facts.main}'s code` } as const;
    }
    const timeoutMs = input.timeoutMs ?? BUG_TEST_ON_MAIN_TIMEOUT_MS;
    return bugTestOfCheck(yield* input.run(dir, input.proof.command, timeoutMs), timeoutMs);
  }).pipe(Effect.catch(() => Effect.succeed({ kind: "unchecked", why: "git could not be read" } as const)));
