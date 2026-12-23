import { mkdir, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { removeTreeEffect, removeTreeQuietly } from "../fs/remove-tree.js";
import type { HarnessGit } from "../git/worktree.js";
import type { FailureVerdict } from "./main-baseline.js";
import type { SuiteOutcome } from "./test-run.js";

/*
 * AFT-592 (ROV-2 stopped on 5 tests it did not break): main's baseline in every project.
 *
 * Main's per-test results came from Aftermath's own e2e adapter (its main check, `run.mainCheck`),
 * the nightly whole suite, or the merge check's affected e2e run. A project with its own e2e
 * command produces none of those unless a nightly runs, so every failure of its cards was
 * `unknown` and a test red on main stopped the card all the same.
 *
 * The board's own main check: when a card's suite failed, the adapter did no main check of its
 * own, and some failure has no result on main at the card's merge base or later, the board runs
 * the project's e2e command on main at that merge base (a fresh detached worktree, its
 * dependencies as a card worktree's), in the card's own test slot, after the card's suite. Its
 * per-test results become main's baseline (`main-check`, at the merge base), and the failures are
 * judged again: those red on main are listed, not counted; those that pass on main are the
 * card's own. Once per project and main commit (a second card on the same base reads the
 * results). A suite that runs sandboxed is never checked this way (no tree outside its worktree
 * is writable there): it stays as before.
 */

/** One test's result on main, as main's baseline records it. */
export interface MainRunResult {
  readonly name: string;
  readonly failed: boolean;
  /** Harness 2026-12-23: the failure's message, kept with main's result. */
  readonly message?: string;
}

/** The judged failures of a failed suite (the engine's `suiteBaseline`). */
export interface SuiteVerdicts {
  readonly verdicts: ReadonlyArray<FailureVerdict>;
  readonly mergeBase: string | null;
}

/**
 * Whether the board runs main's suite itself: some failure unknown against main's baseline, a
 * merge base to run it at, no main check by the adapter, and an unsandboxed suite.
 */
export const needsBoardMainCheck = (p: {
  readonly verdicts: ReadonlyArray<FailureVerdict>;
  readonly mergeBase: string | null;
  readonly adapterChecked: boolean;
  readonly unsandboxed: boolean;
}): boolean => p.mergeBase !== null && !p.adapterChecked && p.unsandboxed && p.verdicts.some((v) => v.kind === "unknown");

/**
 * Main's per-test results from its suite: every test it passed and every failure it named. An
 * incomplete or errored run, or one that names nothing, tells nothing (null). Review 2026-12-19:
 * nor does one that passed nothing and failed more than the card's own failed tests (`asked`): a
 * main tree whose setup broke fails everything, and recording that would excuse the card's real
 * failures as red on main. A run narrowed to `asked` that fails them all is main red, and counts.
 */
export const mainRunResults = (outcome: SuiteOutcome, asked: ReadonlyArray<string>): ReadonlyArray<MainRunResult> | null => {
  if (outcome.kind !== "passed" && outcome.kind !== "failed") return null;
  const messages = new Map(outcome.report.failures.map((f) => [f.name, f.message] as const));
  const failed = new Set(messages.keys());
  const passed = (outcome.passedAll ?? []).filter((name) => !failed.has(name));
  if (passed.length === 0) {
    const mine = new Set(asked);
    if ((outcome.report.failuresOmitted ?? 0) > 0 || [...failed].some((name) => !mine.has(name))) return null;
  }
  const rows: Array<MainRunResult> = [...failed].map((name) => ({ name, failed: true, message: messages.get(name) ?? "" }));
  for (const name of passed) rows.push({ name, failed: false });
  return rows.length === 0 ? null : rows;
};

const short = (sha: string) => sha.slice(0, 7);

/** Card activity of the board's main check (exact copy). */
export const boardMainCheckLine = (sha: string, results: ReadonlyArray<MainRunResult> | null, failures: number): string =>
  results === null
    ? `Main check at ${short(sha)}: main's suite gave no results → the ${failures === 1 ? "failure stands" : "failures stand"} as before`
    : `Main check at ${short(sha)}: ran the e2e command on main to see which ${failures === 1 ? "failure is" : "failures are"} new`;

export interface BoardMainCheckDeps {
  /** The failures against main's baseline as it stands (DB and git). */
  readonly judge: () => Effect.Effect<SuiteVerdicts>;
  /** The project's suite on main at `sha` (the failed tests named, for a command that can narrow). */
  readonly runOnMain: (sha: string, tests: ReadonlyArray<string>) => Effect.Effect<SuiteOutcome>;
  /** Main's results at `sha` into main's baseline (best effort). */
  readonly record: (sha: string, results: ReadonlyArray<MainRunResult>) => Effect.Effect<void>;
  /**
   * AFT-613: one main check of a commit at a time: a second card on the same merge base waits for
   * the first one's run (then reads its results) instead of judging before they are recorded.
   */
  readonly serialize: <A>(sha: string, effect: Effect.Effect<A>) => Effect.Effect<A>;
  /** AFT-613: the tests main's suite at `sha` was already asked about (and answered or could not tell). */
  readonly checked: (sha: string) => ReadonlySet<string>;
  /** AFT-613: marks those tests as asked about at `sha` (only once main's run finished). */
  readonly markChecked: (sha: string, tests: ReadonlyArray<string>) => void;
  /** A line on the card. */
  readonly note: (line: string) => Effect.Effect<void>;
}

/**
 * A failed suite's failures against main: main's baseline as it stands, else (`needsBoardMainCheck`)
 * after the board ran main's suite at the merge base and recorded its results. AFT-613: a commit's
 * check is per test (a narrowed run of one card's failures says nothing of another card's), a card
 * waits for a check of the same commit in flight, and a run that ended without finishing (an
 * error, a timeout, the host asleep, the card stopped) marks nothing, so the next card checks again.
 */
export const judgeAgainstMain = (
  deps: BoardMainCheckDeps,
  p: { readonly adapterChecked: boolean; readonly unsandboxed: boolean },
): Effect.Effect<SuiteVerdicts> =>
  Effect.gen(function* () {
    const first = yield* deps.judge();
    const sha = first.mergeBase;
    if (sha === null) return first;
    const asked = (v: SuiteVerdicts) => {
      const done = deps.checked(sha);
      return v.verdicts.filter((x) => x.kind === "unknown" && !done.has(x.name)).map((x) => x.name);
    };
    if (!needsBoardMainCheck({ ...first, ...p }) || asked(first).length === 0) return first;
    return yield* deps.serialize(
      sha,
      Effect.gen(function* () {
        // Another card's check of this commit may have finished while this one waited.
        const now = yield* deps.judge();
        if (now.mergeBase !== sha || !needsBoardMainCheck({ ...now, ...p })) return now;
        const unknown = asked(now);
        if (unknown.length === 0) return now;
        const outcome = yield* deps.runOnMain(sha, unknown);
        const results = mainRunResults(outcome, unknown);
        // A run that finished (passed or failed) answered what it could; one that did not, nothing.
        if (outcome.kind === "passed" || outcome.kind === "failed") deps.markChecked(sha, unknown);
        yield* deps.note(boardMainCheckLine(sha, results, unknown.length));
        if (results === null) return now;
        yield* deps.record(sha, results);
        return yield* deps.judge();
      }),
    );
  });

/** The board's main checks' own folder under the project's `.aftermath/` (never a card's). */
export const MAIN_CHECK_DIR = ".aftermath/main-check";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const GIT_TIMEOUT_MS = 120_000;

const message = (e: unknown): string =>
  typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string"
    ? (e as { message: string }).message
    : String(e);

/**
 * A fresh detached worktree of `sha` at `.aftermath/main-check/<id>` (whatever was there deleted
 * first). AFT-613: every other tree there whose id is not in `live` (one a crash or a forced quit
 * left behind, its node_modules and all) is deleted too, then git forgets them.
 */
export const prepareMainTree = (
  git: HarnessGit,
  id: string,
  sha: string,
  live: ReadonlySet<string> = new Set(),
): Effect.Effect<string, string> =>
  Effect.gen(function* () {
    if (!SAFE_ID.test(id)) return yield* Effect.fail("unsafe run id");
    const parent = join(git.realRoot, MAIN_CHECK_DIR);
    yield* Effect.promise(() => mkdir(parent, { recursive: true }));
    // No symlink on the way: the folder is exactly where it should be.
    const real = yield* Effect.promise(() => realpath(parent).catch(() => null));
    if (real !== parent) return yield* Effect.fail("the main check folder is not where it should be");
    const left = yield* Effect.promise(() => readdir(parent).catch(() => [] as string[]));
    for (const name of left) {
      if (name === id || live.has(name)) continue;
      yield* removeTreeQuietly(join(parent, name));
    }
    const path = join(parent, id);
    // Harness 2026-12-23: a tree that will not go is moved aside (`removeTree`), never a defect.
    yield* removeTreeEffect(path);
    yield* git.run(git.realRoot, ["worktree", "prune"]).pipe(Effect.mapError(message));
    yield* git
      .run(git.realRoot, ["worktree", "add", "--detach", "--force", "-q", path, sha], { timeoutMs: GIT_TIMEOUT_MS })
      .pipe(Effect.mapError(message));
    return path;
  });

/** The main check's worktree gone (best effort). */
export const removeMainTree = (git: HarnessGit, path: string): Effect.Effect<void> =>
  removeTreeQuietly(path).pipe(Effect.andThen(git.run(git.realRoot, ["worktree", "prune"])), Effect.ignore);
