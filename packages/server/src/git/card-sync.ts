import { Effect } from "effect";
import { cardSyncReason, type GitRefMoveRow } from "../db/git-ref-moves.js";
import { isGeneratedPath } from "./generated-paths.js";
import { mergeTree } from "./merge.js";
import { moveRef, type RefMoveLog, readHeads, type UndoOutcome } from "./sync.js";
import { commitWorktreeChanges, HARNESS_COMMITTER, type HarnessGit, harnessGit } from "./worktree.js";

/*
 * 2026-12-07 (card "Pipeline: geri dönen kartın branch'i başlamadan önce main ile güncellensin"):
 * before a run of a card whose branch already exists (In progress, Review, Test), the branch takes
 * what landed on main since it was made, so a card coming back is never reviewed or tested on an
 * old main.
 *
 * - `updateCardFromMain`: main is the project checkout's branch the card was made from (its HEAD;
 *   the stale-base badge counts against the same commit). Nothing touches the card's tree until the
 *   merge is known to be clean: `merge-tree --write-tree` decides (a conflict moves nothing), then
 *   `commit-tree` makes "Merge <main> into <branch>" as Aftermath (never the owner's identity),
 *   then the card's branch moves onto it with `merge --ff-only` through the sync's own runner
 *   (`moveRef`: written to the ref-move log first as `card-sync:<cardId>`, so "Undo last sync"
 *   can take it back). Uncommitted changes (the harness's `.aftermath/` and generated e2e output
 *   aside: not product changes) are first saved as a commit of their own (2026-12-12,
 *   `SAVE_UNCOMMITTED_MESSAGE`); only when that commit cannot be made is the branch left alone.
 * - `cardSyncAction` (pure): what the run does with a conflict. An In progress turn gets it (its
 *   prompt starts with the note to merge main and resolve it); a Review or Test turn does not run:
 *   the card waits for its owner (`main-conflict`).
 * - `undoCardSync`: "Undo last sync" of a `card-sync` move: `git reset --keep` back in the card's
 *   worktree, only while its branch still points at the merge and nothing is changed.
 */

/** Which column's run the update is for (`setup` runs take none: they write no product code). */
export type CardSyncTurn = "work" | "review" | "test";

export const cardSyncTurnOf = (kind: string): CardSyncTurn | null =>
  kind === "review" ? "review" : kind === "test" ? "test" : kind === "setup" ? null : "work";

export type CardSyncResult =
  /** The branch already has main and its base is main's commit: nothing to do. */
  | { readonly kind: "up-to-date" }
  /** The branch already had main (the agent merged it): only the recorded base catches up. */
  | { readonly kind: "base-moved"; readonly baseSha: string }
  /** Main merged in: the branch moved `oldSha` → `newSha`; the card's base is now main's `baseSha`. */
  | { readonly kind: "merged"; readonly oldSha: string; readonly newSha: string; readonly baseSha: string; readonly main: string }
  /**
   * Merging main conflicts: the branch did not move. `started`: the harness began the merge in the
   * card's worktree (outside the sandbox: main's files the sandbox guards, `.github/workflows`
   * among them, are already written), leaving only the conflicts for the agent to resolve and commit.
   */
  | { readonly kind: "conflict"; readonly main: string; readonly mainSha: string; readonly started?: boolean }
  /** Not updated (the reason is for the log and the card's activity). */
  | { readonly kind: "skipped"; readonly reason: string };

export type CardSyncAction =
  | { readonly kind: "go" }
  /** The run starts with `note` before its prompt. */
  | { readonly kind: "note"; readonly note: string }
  /** The run does not start; the card waits for its owner with `message`. */
  | { readonly kind: "wait"; readonly message: string };

export const mergeMainMessage = (main: string, branch: string): string => `Merge ${main} into ${branch}`;

export const conflictNote = (main: string, mainSha: string): string =>
  `Before anything else: this card's branch is behind ${main}, and merging ${main} into it conflicts. ` +
  `Run \`git merge ${mainSha}\` (${main} as it is now), resolve the conflicts, commit the merge, then carry on with the task below.`;

/**
 * Harness 2026-12-15: the note when the harness already began the merge. A sandboxed `git merge`
 * cannot write main's guarded files (`.github/workflows`, top-level CLAUDE.md, ...): "fatal: cannot
 * create directory at '.github': Operation not permitted". So the harness merges outside the
 * sandbox and leaves the agent only the conflicts.
 */
export const startedConflictNote = (main: string, mainSha: string): string =>
  `Before anything else: this card's branch is behind ${main}, and merging ${main} into it conflicts. ` +
  `Aftermath has already started that merge in this worktree (\`git merge --no-commit ${mainSha}\`, ${main} as it is now, run outside the sandbox, ` +
  `so ${main}'s files the sandbox guards, such as .github/workflows, are already in place). ` +
  "Do not abort it or run `git merge` again: resolve the conflicted files `git status` lists, `git add` them, " +
  "commit with `git commit --no-edit`, then carry on with the task below.";

export const conflictWaitMessage =(main: string): string =>
  `Merging ${main} into this card's branch conflicts, so it was not run on an old ${main}. ` +
  `Move it to In progress: its agent merges ${main} and resolves the conflicts.`;

/** What the run does with the update's result. */
/** The card's activity line when its agent's leftovers were saved before the update (exact copy). */
export const savedUncommittedLine = (savedSha: string, files: number): string =>
  `Saved the worktree's uncommitted changes (${files} ${files === 1 ? "file" : "files"}) as commit ${savedSha.slice(0, 7)} before updating from main`;

export const cardSyncAction = (turn: CardSyncTurn, result: CardSyncResult): CardSyncAction => {
  if (result.kind !== "conflict") return { kind: "go" };
  return turn === "work"
    ? {
        kind: "note",
        note: result.started === true ? startedConflictNote(result.main, result.mainSha) : conflictNote(result.main, result.mainSha),
      }
    : { kind: "wait", message: conflictWaitMessage(result.main) };
};

/** Whether a run of `kind` takes main first: the setting on and a run kind that writes product code. */
export const cardSyncTurnFor = (enabled: boolean, kind: string): CardSyncTurn | null =>
  enabled ? cardSyncTurnOf(kind) : null;

/** A run's prompt with the conflict note (when there is one) in front. */
export const withMainNote = (text: string, note: string | undefined): string =>
  note === undefined ? text : `${note}\n\n${text}`;

/**
 * What the engine does with a result (pure): `base`, the card's base the run uses (null: as it
 * was); `recordBase`, whether the engine still writes it (a merge already wrote it in `onMoved`);
 * `note`, the conflict note for an In progress run; `wait`, the message a Review or Test run
 * stops with (the card waits with `main-conflict`); `activity`, the card's activity line.
 */
export interface CardSyncStep {
  readonly base: string | null;
  readonly recordBase: boolean;
  readonly note: string | null;
  readonly wait: string | null;
  /** 2026-12-11 (board steward): the conflict a Review or Test run stopped on (with `wait`), else null. */
  readonly conflict: { readonly main: string; readonly mainSha: string } | null;
  readonly activity: string | null;
}

export const cardSyncStep = (turn: CardSyncTurn, result: CardSyncResult): CardSyncStep => {
  const action = cardSyncAction(turn, result);
  return {
    base: result.kind === "merged" || result.kind === "base-moved" ? result.baseSha : null,
    recordBase: result.kind === "base-moved",
    note: action.kind === "note" ? action.note : null,
    wait: action.kind === "wait" ? action.message : null,
    conflict: action.kind === "wait" && result.kind === "conflict" ? { main: result.main, mainSha: result.mainSha } : null,
    activity: cardSyncActivity(result),
  };
};

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HARNESS_DIR = ".aftermath/";
const GIT_TIMEOUT_MS = 60_000;
/** Aftermath's own identity on the merge commit, whatever the owner's git config says. */
const AFTERMATH_IDENTITY = [
  "-c",
  `user.name=${HARNESS_COMMITTER.name}`,
  "-c",
  `user.email=${HARNESS_COMMITTER.email}`,
  "-c",
  "commit.gpgsign=false",
] as const;

const skipped = (reason: string): CardSyncResult => ({ kind: "skipped", reason });
const sha = (s: string): string | null => (FULL_SHA.test(s.trim()) ? s.trim() : null);

/** Why an update left the branch alone: uncommitted changes that could not be saved. */
export const UNCOMMITTED_REASON = "uncommitted changes in the card's worktree";

/** The message of the commit that saves an agent's leftovers before the update from main. */
export const SAVE_UNCOMMITTED_MESSAGE =
  "Aftermath: save uncommitted changes before updating from main\n\n" +
  "The card's worktree had changes its agent did not commit. They are kept here, as they were, so the\n" +
  "branch could take main. Take this commit back with `git reset --soft HEAD~1` to have them uncommitted again.\n";

/**
 * Commits the worktree's uncommitted changes on the card's branch (`commitWorktreeChanges`: the
 * same commit Done makes, generated output left out), under the caller's git lock, only while the
 * branch is still at `head`. The new head, or null when nothing was saved.
 */
const saveUncommitted = (path: string, dir: string, cardRef: string, head: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const now = yield* readHeads(dir);
    if (now.ref !== cardRef || now.head !== head) return null;
    const saved = sha(yield* commitWorktreeChanges(path, SAVE_UNCOMMITTED_MESSAGE));
    return saved === head ? null : saved;
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/** Uncommitted changes that count: the harness's `.aftermath/` and generated e2e output left out. */
export const countsAsDirty = (porcelainRecord: string): boolean => {
  if (porcelainRecord.length <= 3) return false;
  const path = porcelainRecord.slice(3);
  return !path.startsWith(HARNESS_DIR) && !isGeneratedPath(path);
};

export interface CardSyncInput {
  readonly projectId: string;
  readonly cardId: string;
  /** The project checkout. */
  readonly root: string;
  /** The card's worktree row: its path, branch, the branch it was made from and its base. */
  readonly worktree: {
    readonly path: string;
    readonly branch: string;
    readonly baseRef: string | null;
    readonly baseSha: string;
  };
  readonly moves: RefMoveLog;
  /** The engine's git lock (`withGit`): the branch moves under it, as the sync's fast-forward does. */
  readonly withGit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Runs right after the branch moved, in the same uninterruptible step as the move: the card's
   * new base (main's commit) is recorded even when the caller stopped waiting (its timeout), so a
   * branch that holds main never keeps a stale base.
   */
  readonly onMoved?: (baseSha: string) => Effect.Effect<void>;
  /** 2026-12-12: the agent's leftovers were saved as commit `sha` (`files` paths) before the update. */
  readonly onSaved?: (sha: string, files: number) => Effect.Effect<void>;
  /**
   * Harness 2026-12-15: on a conflict, begin the merge in the card's worktree (`git merge
   * --no-commit`, outside the sandbox) so the agent resolves only the conflicts. Only for a run whose
   * agent resolves them (In progress): a Review or Test run leaves the worktree alone.
   */
  readonly startConflictedMerge?: boolean;
}

/** The merge in progress in the card's worktree (its MERGE_HEAD), or null. */
const mergeHeadOf = (git: HarnessGit, dir: string): Effect.Effect<string | null> =>
  git.run(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { readOnly: true }).pipe(
    Effect.map(sha),
    Effect.catch(() => Effect.succeed(null)),
  );

/**
 * Begins merging `mainSha` into the card's worktree, under the caller's git lock, only while its
 * branch is still at `head`. True when a merge is left in progress (MERGE_HEAD is main's commit).
 * Uninterruptible, as the branch move is: the caller's timeout (which counts the wait for the git
 * lock) never kills git halfway through writing main's files, leaving a half-applied tree with no
 * MERGE_HEAD that a later update would save as the agent's own leftovers.
 */
const beginMerge = (git: HarnessGit, dir: string, cardRef: string, head: string, mainSha: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const now = yield* readHeads(dir);
    if (now.ref !== cardRef || now.head !== head) return false;
    // Exits 1 on the conflict it leaves: what counts is the merge left in progress.
    yield* git
      .test(dir, [...AFTERMATH_IDENTITY, "merge", "--no-ff", "--no-commit", "--no-autostash", "-q", mainSha], { timeoutMs: GIT_TIMEOUT_MS })
      .pipe(Effect.catch(() => Effect.void));
    return (yield* mergeHeadOf(git, dir)) === mainSha;
  }).pipe(
    Effect.catch(() => Effect.succeed(false)),
    Effect.uninterruptible,
  );

/** Updates the card's branch from main when it is behind (see the header). Never fails. */
export const updateCardFromMain = (input: CardSyncInput): Effect.Effect<CardSyncResult> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktree.path);
    const main = yield* readHeads(git.realRoot);
    const mainSha = sha(main.head);
    if (mainSha === null || !main.ref.startsWith("refs/heads/")) return skipped("the project checkout is not on a branch");
    const mainBranch = main.ref.slice("refs/heads/".length);
    // Only the branch the card was made from: a checkout switched to another branch is not main.
    if (input.worktree.baseRef !== null && input.worktree.baseRef !== mainBranch) {
      return skipped(`the project checkout is on ${mainBranch}, not ${input.worktree.baseRef}`);
    }
    const card = yield* readHeads(dir);
    const cardRef = `refs/heads/${input.worktree.branch}`;
    const head = sha(card.head);
    if (head === null || card.ref !== cardRef) return skipped("the card's worktree is not on its branch");
    const contains = yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", mainSha, head]);
    if (contains.ok) {
      if (input.worktree.baseSha === mainSha) return { kind: "up-to-date" } as const;
      const baseOnMain = FULL_SHA.test(input.worktree.baseSha)
        ? (yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", input.worktree.baseSha, mainSha])).ok
        : false;
      return baseOnMain ? ({ kind: "base-moved", baseSha: mainSha } as const) : ({ kind: "up-to-date" } as const);
    }
    // A merge of main already in progress (begun for an earlier run that did not finish it): the
    // agent goes on resolving it; nothing is saved or merged over it.
    const inProgress = yield* mergeHeadOf(git, dir);
    if (inProgress !== null && (yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", inProgress, mainSha])).ok) {
      return input.startConflictedMerge === true
        ? ({ kind: "conflict", main: mainBranch, mainSha: inProgress, started: true } as const)
        : ({ kind: "conflict", main: mainBranch, mainSha: inProgress } as const);
    }
    // The owner took the last update of this branch back: left alone until main moves on. The
    // newest move of THIS branch is read: another card's update or a sync of main never ends the hold.
    // The hold lasts only while main is still the commit that update merged in (the undone merge's
    // second parent): once main has moved on, the branch takes the new main.
    const last = yield* input.moves.lastOnRef(input.projectId, cardRef);
    if (last !== null && last.reason === "undo" && last.ref === cardRef && last.newSha === head && FULL_SHA.test(last.oldSha)) {
      const undoneMain = sha(
        yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${last.oldSha}^2`], { readOnly: true }).pipe(
          Effect.catch(() => Effect.succeed("")),
        ),
      );
      if (undoneMain === null || undoneMain === mainSha) return skipped("its last update from main was undone");
    }
    const status = yield* git.records(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    const dirty = status.filter(countsAsDirty).map((record) => record.slice(3));
    let base = head;
    if (dirty.length > 0) {
      // 2026-12-12: the agent's leftovers are saved as a commit of their own on the card's branch
      // (Aftermath's identity; recoverable: `git reset --soft HEAD~1` takes it back), then the
      // branch takes main. Only when that commit cannot be made does the run keep the old base.
      const saved = yield* input.withGit(saveUncommitted(input.worktree.path, dir, cardRef, head));
      if (saved === null) return skipped(UNCOMMITTED_REASON);
      base = saved;
      if (input.onSaved !== undefined) yield* input.onSaved(saved, dirty.length);
    }
    const tree = yield* mergeTree(git, base, mainSha);
    if (tree.kind === "conflict") {
      const started = input.startConflictedMerge === true && (yield* input.withGit(beginMerge(git, dir, cardRef, base, mainSha)));
      return started
        ? ({ kind: "conflict", main: mainBranch, mainSha, started: true } as const)
        : ({ kind: "conflict", main: mainBranch, mainSha } as const);
    }
    if (tree.kind === "error") return skipped(tree.message);
    const merged = sha(
      yield* git.run(
        git.realRoot,
        [...AFTERMATH_IDENTITY, "commit-tree", tree.tree, "-p", base, "-p", mainSha, "-F", "-"],
        { input: `${mergeMainMessage(mainBranch, input.worktree.branch)}\n`, timeoutMs: GIT_TIMEOUT_MS },
      ),
    );
    if (merged === null) return skipped("git made no merge commit");
    const moved = yield* input.withGit(
      Effect.gen(function* () {
        // Re-read under the lock: an agent's commit since the merge was made is never dropped.
        const now = yield* readHeads(dir);
        if (now.ref !== cardRef || now.head !== base) return "changed" as const;
        const onMoved = input.onMoved ?? (() => Effect.void);
        return yield* moveRef(dir, input.moves, {
          move: { projectId: input.projectId, ref: cardRef, oldSha: base, newSha: merged, reason: cardSyncReason(input.cardId) },
          args: ["merge", "--ff-only", "--no-autostash", "--no-edit", "-q", merged],
        }).pipe(
          Effect.tap((m) => (m === "moved" ? onMoved(mainSha) : Effect.void)),
          Effect.uninterruptible,
        );
      }),
    );
    if (moved === "changed") return skipped("the card's branch moved meanwhile");
    if (moved === "busy") return skipped("git is busy");
    if (moved === "failed") return skipped("git did not apply the merge");
    return { kind: "merged", oldSha: base, newSha: merged, baseSha: mainSha, main: mainBranch } as const;
  }).pipe(
    // A git failure (typed) leaves the branch as it is; the run goes on with its old base.
    Effect.catch(() => Effect.succeed(skipped("git failed"))),
  );

/**
 * 2026-12-12: main's commit the card's branch does not hold yet (main moved on since its last
 * update), or null: it holds main, or it cannot be told (another branch checked out, git failed).
 * Read only.
 */
export const mainAheadOf = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly baseRef: string | null;
}): Effect.Effect<{ readonly main: string; readonly mainSha: string } | null> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktreePath);
    const main = yield* readHeads(git.realRoot);
    const mainSha = sha(main.head);
    if (mainSha === null || !main.ref.startsWith("refs/heads/")) return null;
    const mainBranch = main.ref.slice("refs/heads/".length);
    if (input.baseRef !== null && input.baseRef !== mainBranch) return null;
    const head = sha((yield* readHeads(dir)).head);
    if (head === null) return null;
    const contains = yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", mainSha, head]);
    return contains.ok ? null : { main: mainBranch, mainSha };
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/**
 * Harness 2026-12-13 (main's baseline): against the card's branch and its merge base with main
 * (`refs/heads/<baseRef>`, else the main checkout's branch; never a detached or other HEAD), which
 * of `holds` the branch contains, and which of `afterBase` are the merge base or descend from it.
 * Read only; a git failure (or no main branch) answers none of either.
 */
export const branchVsMain = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly baseRef: string | null;
  readonly holds: ReadonlyArray<string>;
  readonly afterBase: ReadonlyArray<string>;
}): Effect.Effect<{ readonly holds: ReadonlySet<string>; readonly afterBase: ReadonlySet<string>; readonly mergeBase: string | null }> =>
  Effect.gen(function* () {
    const none = { holds: new Set<string>(), afterBase: new Set<string>(), mergeBase: null };
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktreePath);
    const head = sha((yield* readHeads(dir)).head);
    const checkout = yield* readHeads(git.realRoot);
    const branch =
      input.baseRef ?? (checkout.ref.startsWith("refs/heads/") ? checkout.ref.slice("refs/heads/".length) : null);
    if (head === null || branch === null) return none;
    const mainSha = sha(yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { readOnly: true }));
    if (mainSha === null) return none;
    const mergeBase = sha(yield* git.run(git.realRoot, ["merge-base", head, mainSha], { readOnly: true }));
    const holds = new Set<string>();
    for (const s of new Set(input.holds)) {
      if (sha(s) !== null && (yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", s, head])).ok) holds.add(s);
    }
    const afterBase = new Set<string>();
    if (mergeBase !== null) {
      for (const s of new Set(input.afterBase)) {
        if (sha(s) !== null && (yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", mergeBase, s])).ok) afterBase.add(s);
      }
    }
    return { holds, afterBase, mergeBase };
  }).pipe(Effect.catch(() => Effect.succeed({ holds: new Set<string>(), afterBase: new Set<string>(), mergeBase: null })));

/** The card's activity line for a result, or null when it says nothing new. */
export const cardSyncActivity = (result: CardSyncResult): string | null => {
  switch (result.kind) {
    case "merged":
      return `Merged ${result.main} into the card's branch before the run.`;
    case "conflict":
      return `Merging ${result.main} into the card's branch conflicts.`;
    case "skipped":
      return result.reason === UNCOMMITTED_REASON
        ? "Not updated from main: the worktree has uncommitted changes that could not be saved; the run uses the old base."
        : null;
    default:
      return null;
  }
};

/**
 * "Undo last sync" of a `card-sync` move. MUST run under the engine's `withGit(projectId)` lock.
 * Refused unless the card's worktree is still on that branch at the merge and nothing is changed
 * (the harness's own and generated output aside). Then `git reset --keep <oldSha>` in the
 * worktree, logged as an `undo` first. `base`: the card's base to restore, the merge base of the
 * branch's old head and the main commit merged in.
 */
export const undoCardSync = (
  projectId: string,
  root: string,
  last: GitRefMoveRow,
  worktreePath: string,
  moves: RefMoveLog,
): Effect.Effect<{ readonly outcome: UndoOutcome; readonly base: string | null }> =>
  Effect.gen(function* () {
    const refused = (reason: string) => ({ outcome: { kind: "refused", reason } as UndoOutcome, base: null });
    if (!FULL_SHA.test(last.oldSha) || !FULL_SHA.test(last.newSha)) return refused("nothing to undo");
    const git = yield* harnessGit(root);
    const dir = yield* git.cardDir(worktreePath);
    const heads = yield* readHeads(dir);
    const branch = last.ref.replace(/^refs\/heads\//, "");
    if (heads.ref !== last.ref) return refused(`the card's worktree is not on ${branch}`);
    if (heads.head !== last.newSha) return refused(`${branch} moved on since the update`);
    const status = yield* git.records(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    if (status.some(countsAsDirty)) return refused("the card's worktree has local changes");
    const mainParent = sha(yield* git.run(git.realRoot, ["rev-parse", "--verify", `${last.newSha}^2`], { readOnly: true }));
    const moved = yield* moveRef(dir, moves, {
      move: { projectId, ref: last.ref, oldSha: last.newSha, newSha: last.oldSha, reason: "undo" },
      args: ["reset", "--keep", "-q", last.oldSha],
    });
    if (moved === "busy") return refused("git is busy; try again");
    if (moved === "failed") return refused("git refused the undo");
    const base =
      mainParent === null ? null : sha(yield* git.run(git.realRoot, ["merge-base", last.oldSha, mainParent], { readOnly: true }));
    return { outcome: { kind: "undone", ref: last.ref, fromSha: last.newSha, toSha: last.oldSha } as UndoOutcome, base };
  }).pipe(
    Effect.catch(() => Effect.succeed({ outcome: { kind: "refused", reason: "git did not answer" } as UndoOutcome, base: null })),
  );
