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

/** How far back the card's and the base's first-parent lines are read (`ownCommits`). */
const CARD_LINE_MAX = 2000;
const BASE_LINE_MAX = 50_000;

const revList = (git: HarnessGit, args: ReadonlyArray<string>) =>
  git.run(git.realRoot, ["rev-list", ...args], { readOnly: true }).pipe(
    Effect.map((s) => s.split("\n").map(sha).filter((x): x is string => x !== null)),
  );

/** A branch reflog entry that is a commit the branch made itself (not a merge, not a fast-forward). */
const MADE_ON_BRANCH = /^(?:(?:commit(?! \(merge\))|cherry-pick|revert)\b|rebase \(finish\):)/;

/**
 * AFT-581 (review): the card's own commits, newest first: the non-merge commits on the branch's
 * first-parent line (the card's side of every update from main, and of any merge an agent made)
 * before that line meets the base's first-parent line. Nothing recorded by the board is used: an
 * update from main moves `worktrees.base_sha` to main's tip, which (once the branch was merged by
 * hand) already holds the card's commits. When the lines do not meet within the bounds read, the
 * commits beyond the base.
 *
 * Review round 3: when the branch's head is already on the base's first-parent line, the topology
 * cannot tell the base fast-forwarded onto the card's commits (`git merge <card branch>` on main,
 * git's default) from the card fast-forwarded onto the base (`git merge main` on a branch with
 * nothing of its own). The branch's reflog (`branch`, its short name) can: the commits the branch
 * made itself (`commit:`, `cherry-pick:`, `revert:` entries, never `merge …: Fast-forward`) that are
 * still on its first-parent line are its own. No branch or no reflog: none.
 */
/** Fast first probe of main's first-parent line before falling back to `BASE_LINE_MAX` (50,000). */
const BASE_LINE_FAST = 500;

export const ownCommits = (git: HarnessGit, head: string, base: string, branch?: string): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(head) || !FULL_SHA.test(base)) return [];
    const [fastBase, cardLine] = yield* Effect.all(
      [
        revList(git, ["--first-parent", `--max-count=${BASE_LINE_FAST}`, base]),
        revList(git, ["--first-parent", `--max-count=${CARD_LINE_MAX}`, head]),
      ],
      { concurrency: 2 },
    );
    let baseLine = new Set(fastBase);
    let meet = cardLine.findIndex((c) => baseLine.has(c));
    if (meet === -1 && fastBase.length >= BASE_LINE_FAST) {
      baseLine = new Set(yield* revList(git, ["--first-parent", `--max-count=${BASE_LINE_MAX}`, base]));
      meet = cardLine.findIndex((c) => baseLine.has(c));
    }
    if (meet === -1) return yield* revList(git, ["--no-merges", head, `^${base}`]);
    if (meet === 0) return branch === undefined ? [] : yield* madeOnBranch(git, branch, cardLine);
    const mine = new Set(cardLine.slice(0, meet));
    const nonMerges = yield* revList(git, ["--first-parent", "--no-merges", `--max-count=${meet}`, head]);
    return nonMerges.filter((c) => mine.has(c));
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

/** The non-merge commits of `cardLine` (newest first) the branch's reflog says it made itself. */
const madeOnBranch = (git: HarnessGit, branch: string, cardLine: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const name = branch.replace(/^refs\/heads\//, "");
    if (name === "" || name.startsWith("-")) return [];
    const log = yield* git.run(git.realRoot, ["reflog", "show", `--max-count=${CARD_LINE_MAX}`, "--format=%H%x09%gs", `refs/heads/${name}`], {
      readOnly: true,
    });
    const made = new Set<string>();
    for (const line of log.split("\n")) {
      const tab = line.indexOf("\t");
      const commit = sha(line.slice(0, tab));
      if (tab > 0 && commit !== null && MADE_ON_BRANCH.test(line.slice(tab + 1))) made.add(commit);
    }
    if (made.size === 0) return [];
    const nonMerges = new Set(yield* revList(git, ["--first-parent", "--no-merges", `--max-count=${CARD_LINE_MAX}`, cardLine[0] ?? ""]));
    return cardLine.filter((c) => made.has(c) && nonMerges.has(c));
  });

/**
 * AFT-581: how the base already holds the card's work (its own commits, `ownCommits`). `ancestor`:
 * its newest own commit is an ancestor of the base (the branch was merged by hand, or through
 * another card, maybe after updates from main); `holder` is the base commit that brought it in (the
 * merge commit, or that commit itself when the base moved onto it). `patch`: every own commit has a
 * patch-identical commit on the base (`git cherry` lists only `-`: cherry-picked or rebased);
 * `holder` is the base's commit. Either way merging the head into the base must change nothing (a
 * merge on the branch may carry a change of its own). A branch with no own commits: null.
 */
export type BaseHolds = { readonly kind: "ancestor" | "patch"; readonly holder: string };

/** Whether `base` already holds `head` (`BaseHolds`), or null. Read only; git failures answer null. */
export const baseHolds = (
  git: HarnessGit,
  head: string,
  base: string,
  branch?: string,
  precomputed?: {
    readonly own?: ReadonlyArray<string>;
    readonly mergedTree?: string | null;
    readonly baseTree?: string | null;
  },
): Effect.Effect<BaseHolds | null> =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(head) || !FULL_SHA.test(base)) return null;
    const ro = { readOnly: true } as const;
    const own = precomputed?.own !== undefined ? precomputed.own : yield* ownCommits(git, head, base, branch);
    const newest = own[0];
    if (newest === undefined) return null;
    const mergesToNothing = Effect.gen(function* () {
      if ((yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", head, base])).ok) return true;
      const mergedTree =
        precomputed?.mergedTree !== undefined
          ? precomputed.mergedTree
          : yield* git
              .exec(git.realRoot, ["merge-tree", "--write-tree", base, head])
              .pipe(Effect.map((m) => (m.code === 0 ? sha(m.stdout.split("\n")[0] ?? "") : null)));
      const baseTree =
        precomputed?.baseTree !== undefined
          ? precomputed.baseTree
          : sha(yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${base}^{tree}`], ro));
      return mergedTree !== null && baseTree !== null && mergedTree === baseTree;
    });
    if ((yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", newest, base])).ok) {
      if (!(yield* mergesToNothing)) return null;
      // The base's first-parent line, kept to the commits that descend from that commit: the
      // oldest of them has it as its first parent (the base moved onto it) or is the merge that
      // brought it in.
      const [descList, firstLine] = yield* Effect.all(
        [revList(git, ["--ancestry-path", `${newest}..${base}`]), revList(git, ["--first-parent", base, `^${newest}`])],
        { concurrency: 2 },
      );
      const descendants = new Set(descList);
      const line = firstLine.filter((s) => descendants.has(s));
      const last = line.at(-1);
      if (last === undefined) return { kind: "ancestor", holder: newest } as const;
      const parent = sha(yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${last}^1`], ro).pipe(Effect.orElseSucceed(() => "")));
      return { kind: "ancestor", holder: parent === newest ? newest : last } as const;
    }
    const cherry = (yield* git.run(git.realRoot, ["cherry", base, newest], ro)).split("\n").map((l) => l.trim()).filter((l) => l !== "");
    if (cherry.length === 0 || !cherry.every((l) => l.startsWith("-"))) return null;
    return (yield* mergesToNothing) ? ({ kind: "patch", holder: base } as const) : null;
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/** How many commits of the branch's first-parent line `forkPoint` looks at. */
const FORK_LINE_MAX = 200;

/**
 * AFT-614: the commit the branch was cut from: the newest commit on its first-parent line that main
 * holds (the updates from main are merge commits on that line, their main side a second parent).
 * Its head when main already holds the head; null when none is found within `FORK_LINE_MAX`.
 */
const forkPoint = (git: HarnessGit, head: string, mainSha: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    // One `rev-list` gives the first-parent line and one gives commits not yet in `mainSha`,
    // avoiding up to 200 sequential `merge-base --is-ancestor` spawns.
    const [line, unmerged] = yield* Effect.all(
      [
        revList(git, ["--first-parent", `--max-count=${FORK_LINE_MAX}`, head]),
        revList(git, ["--first-parent", `--max-count=${FORK_LINE_MAX}`, head, `^${mainSha}`]),
      ],
      { concurrency: 2 },
    );
    const unmergedSet = new Set(unmerged);
    for (const commit of line) {
      if (!unmergedSet.has(commit)) return commit;
    }
    return null;
  }).pipe(Effect.orElseSucceed(() => null));

/** Main's commit and tree, then the branch's net change against it. `named`: shas to look up on main. */
export const readAlreadyOnMain = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly baseRef: string | null;
  readonly named: ReadonlyArray<string>;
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
    const card = yield* readHeads(dir);
    const head = sha(card.head);
    if (mainSha === null || head === null) return null;
    const branch = card.ref.startsWith("refs/heads/") ? card.ref.slice("refs/heads/".length) : undefined;
    const ro = { readOnly: true } as const;
    const [treesRaw, status, merged, own] = yield* Effect.all(
      [
        git.run(git.realRoot, ["rev-parse", `${mainSha}^{tree}`, `${head}^{tree}`], ro),
        git.records(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]),
        git.exec(git.realRoot, ["merge-tree", "--write-tree", mainSha, head]),
        ownCommits(git, head, mainSha, branch),
      ],
      { concurrency: 4 },
    );
    const [mainTreeRaw = "", headTreeRaw = ""] = treesRaw.trim().split("\n");
    const mainTree = sha(mainTreeRaw);
    const headTree = sha(headTreeRaw);
    if (mainTree === null || headTree === null) return null;
    // Uncommitted work (the harness's own files aside) is work main does not hold.
    const dirty = status.some(countsAsDirty);
    // What a merge of the branch into main would write: main's own tree means nothing to add.
    const mergedTree = merged.code === 0 ? sha(merged.stdout.split("\n")[0] ?? "") : null;
    // AFT-581 (review): pass precomputed `own`, `mergedTree`, and `mainTree` to avoid re-running them.
    const held = dirty ? null : yield* baseHolds(git, head, mainSha, branch, { own, mergedTree, baseTree: mainTree });
    const netEmpty = !dirty && ((mergedTree !== null && mergedTree === mainTree) || held !== null);
    const commits: string[] = held === null || !netEmpty ? [] : [shortSha(held.holder)];
    // AFT-614: a branch with no commits of its own: the commit it was cut from (`forkPoint`).
    const fork = own.length === 0 ? yield* forkPoint(git, head, mainSha) : null;
    for (const word of input.named) {
      const full = yield* git
        .run(git.realRoot, ["rev-parse", "--verify", "-q", `${word}^{commit}`], ro)
        .pipe(Effect.map(sha), Effect.catch(() => Effect.succeed(null)));
      if (full === null || commits.includes(shortSha(full))) continue;
      if (!(yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", full, mainSha])).ok) continue;
      // AFT-614: a branch with no commits of its own was cut from `fork`: naming it, or a commit
      // before it, proves no work landed on main. A main commit an update from main merged in
      // later (a second parent) still counts: that is where another card's work arrives.
      if (fork !== null && (yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", full, fork])).ok) continue;
      commits.push(shortSha(full));
    }
    return {
      main,
      mainSha,
      netEmpty,
      ownCommits: own.length,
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
