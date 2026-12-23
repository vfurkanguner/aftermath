import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { QuarantinedTest, TestFailure } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as Projects from "../db/projects.js";
import { harnessGit, type HarnessGit } from "../git/worktree.js";
import { removeTreeEffect, removeTreeQuietly } from "../fs/remove-tree.js";
import type { MainRedMerge } from "../kanban/main-red.js";
import type { SuiteOutcome } from "../kanban/test-run.js";

/*
 * The nightly (2026-12-10): the seams of a scheduled `main-e2e` run. Main's head and the merges
 * into it are read with the harness's git (hooks off); the suite runs in a clean detached worktree
 * of main's head (`.aftermath/nightly/<projectId>`, made fresh each run and removed after it) on
 * the board's slots (`KanbanEngine.runMainSuite`). The scheduler (`scheduler.ts`) decides what a
 * result means: the last green sha, the "main is red" card.
 */

/** What a nightly suite came to, as the scheduler sees it. */
/**
 * Automatic quarantine (owner 2026-12-13): the night's flaky tests (failed on main, passed when
 * re-run) and its quarantine list with how each did. Absent: neither.
 */
export interface MainQuarantineSignal {
  readonly flaky: ReadonlyArray<{ readonly name: string }>;
  readonly quarantine: ReadonlyArray<QuarantinedTest>;
}

export type MainSuiteResult =
  | { readonly kind: "passed"; readonly signal?: MainQuarantineSignal }
  | {
      readonly kind: "failed";
      readonly failures: ReadonlyArray<TestFailure>;
      readonly failuresOmitted: number;
      readonly reportPath: string | null;
      readonly signal?: MainQuarantineSignal;
    }
  /** The suite could not run, or stopped before its end (a harness failure, not main's). */
  | { readonly kind: "error"; readonly message: string };

export interface MainE2eDeps {
  /** Main's head (`main`, else `master`); fails with why it cannot be read. */
  readonly head: (projectId: string) => Effect.Effect<{ readonly sha: string; readonly branch: string }, string>;
  /**
   * The first-parent merges into main in `from..to`, newest first (empty when `from` is not under
   * `to`), at most `MERGES_MAX + 1`: a list longer than `MERGES_MAX` is cut (there are more).
   */
  readonly merges: (projectId: string, from: string, to: string) => Effect.Effect<ReadonlyArray<MainRedMerge>>;
  /** The whole suite at `sha`, in a fresh detached worktree, on the board's slots. */
  readonly runSuite: (p: {
    readonly projectId: string;
    readonly runId: string;
    readonly sha: string;
    readonly onWaiting: (waiting: boolean) => Effect.Effect<void>;
  }) => Effect.Effect<MainSuiteResult>;
  /**
   * 2026-12-13 (main batch bisection): at the merge commit `sha`, in a fresh detached worktree, the
   * merge's own affected tests (against its first parent) plus `specs`, on the board's slots.
   */
  readonly probe: (p: {
    readonly projectId: string;
    readonly runId: string;
    readonly sha: string;
    readonly specs: ReadonlyArray<string>;
  }) => Effect.Effect<MainSuiteResult>;
}

/** The nightly's own folder under the project's `.aftermath/` (never a card's). */
export const NIGHTLY_DIR = ".aftermath/nightly";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 120_000;
const MAIN_BRANCHES = ["main", "master"] as const;
/** The most merges `merges` lists; it asks git for one more, so a longer list says it was cut. */
export const MERGES_MAX = 200;

/** A suite's outcome as a nightly result: an incomplete run is the harness's, never main's. */
const signalOf = (outcome: Extract<SuiteOutcome, { readonly kind: "passed" | "failed" }>): { readonly signal?: MainQuarantineSignal } => {
  const flaky = outcome.flakyAll ?? outcome.report.flaky ?? [];
  const quarantine = outcome.report.quarantine ?? [];
  return flaky.length === 0 && quarantine.length === 0 ? {} : { signal: { flaky, quarantine } };
};

export const mainSuiteResultOf = (outcome: SuiteOutcome): MainSuiteResult => {
  switch (outcome.kind) {
    case "passed":
      return { kind: "passed", ...signalOf(outcome) };
    case "failed": {
      const r = outcome.report;
      // A failed run whose report lists nothing failed is still red (a lane error the report counted).
      return { kind: "failed", failures: r.failures, failuresOmitted: r.failuresOmitted ?? 0, reportPath: r.reportPath ?? null, ...signalOf(outcome) };
    }
    case "incomplete":
      return { kind: "error", message: outcome.message };
    case "error":
      return { kind: "error", message: outcome.message };
  }
};

const shaOf = (out: string): string | null => {
  const s = out.trim();
  return FULL_SHA.test(s) ? s : null;
};

const message = (e: unknown): string => {
  if (typeof e === "object" && e !== null) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === "string" && m !== "") return m;
    const tag = (e as { _tag?: unknown })._tag;
    if (typeof tag === "string") return tag;
  }
  return String(e);
};

/** The real seams: the project's repo, and the engine's slots and suite runner. */
export const makeMainE2e = (p: {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly runMainSuite: (q: {
    readonly projectId: string;
    readonly id: string;
    readonly dir: string;
    readonly onWaiting: (waiting: boolean) => Effect.Effect<void>;
    readonly probe?: { readonly base: string; readonly specs: ReadonlyArray<string> };
    /** Main's commit it runs at (its results become main's baseline). */
    readonly sha?: string;
  }) => Effect.Effect<SuiteOutcome>;
}): MainE2eDeps => {
  const gitOf = (projectId: string): Effect.Effect<HarnessGit, string> =>
    Projects.get(projectId).pipe(
      Effect.provideContext(p.db),
      Effect.flatMap((project) =>
        project._tag === "Some" ? harnessGit(project.value.path).pipe(Effect.mapError(message)) : Effect.fail("the project is gone"),
      ),
    );

  const head: MainE2eDeps["head"] = (projectId) =>
    Effect.gen(function* () {
      const git = yield* gitOf(projectId);
      for (const branch of MAIN_BRANCHES) {
        const out = yield* git
          .run(git.realRoot, ["rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`], { readOnly: true })
          .pipe(Effect.orElseSucceed(() => ""));
        const sha = shaOf(out);
        if (sha !== null) return { sha, branch };
      }
      return yield* Effect.fail("the repository has no main (or master) branch");
    });

  const merges: MainE2eDeps["merges"] = (projectId, from, to) =>
    Effect.gen(function* () {
      const git = yield* gitOf(projectId);
      const under = yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", from, to]);
      if (!under.ok) return [];
      const out = yield* git.run(
        git.realRoot,
        ["log", "--first-parent", "--merges", `--max-count=${MERGES_MAX + 1}`, "--format=%H%x09%P%x09%s", `${from}..${to}`],
        { readOnly: true },
      );
      return out
        .split("\n")
        .filter((l) => l !== "")
        .flatMap((l) => {
          // `<sha>\t<parents>\t<subject>`; review 2026-12-14: the first parent, for the bisection.
          const [first = "", parents = "", ...rest] = l.split("\t");
          const sha = shaOf(first);
          if (sha === null) return [];
          const parent = shaOf(parents.split(" ")[0] ?? "");
          return [{ sha, subject: rest.join("\t"), ...(parent === null ? {} : { parent }) }];
        });
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<MainRedMerge> => []));

  /** A fresh detached worktree of `sha` at `.aftermath/nightly/<projectId>` (whatever was there is deleted first). */
  const prepare = (git: HarnessGit, projectId: string, sha: string) =>
    Effect.gen(function* () {
      if (!SAFE_ID.test(projectId)) return yield* Effect.fail("unsafe project id");
      const parent = join(git.realRoot, NIGHTLY_DIR);
      yield* Effect.promise(() => mkdir(parent, { recursive: true }));
      // No symlink on the way: the folder is exactly where it should be.
      const real = yield* Effect.promise(() => realpath(parent).catch(() => null));
      if (real !== parent) return yield* Effect.fail("the nightly folder is not where it should be");
      const path = join(parent, projectId);
      // Harness 2026-12-23: a tree the last run left that will not go is moved aside, never a defect.
      yield* removeTreeEffect(path);
      yield* git.run(git.realRoot, ["worktree", "prune"]).pipe(Effect.mapError(message));
      yield* git
        .run(git.realRoot, ["worktree", "add", "--detach", "--force", "-q", path, sha], { timeoutMs: GIT_TIMEOUT_MS })
        .pipe(Effect.mapError(message));
      return path;
    });

  const remove = (git: HarnessGit, path: string) =>
    removeTreeQuietly(path).pipe(Effect.andThen(git.run(git.realRoot, ["worktree", "prune"])), Effect.ignore);

  const runSuite: MainE2eDeps["runSuite"] = (q) =>
    Effect.gen(function* () {
      const git = yield* gitOf(q.projectId);
      return yield* Effect.acquireUseRelease(
        prepare(git, q.projectId, q.sha),
        (dir) => p.runMainSuite({ projectId: q.projectId, id: q.runId, dir, onWaiting: q.onWaiting, sha: q.sha }).pipe(Effect.map(mainSuiteResultOf)),
        (dir) => remove(git, dir),
      );
    }).pipe(Effect.catch((e: string) => Effect.succeed<MainSuiteResult>({ kind: "error", message: `The worktree of main could not be made: ${e}` })));

  const probe: MainE2eDeps["probe"] = (q) =>
    Effect.gen(function* () {
      const git = yield* gitOf(q.projectId);
      const parent = shaOf(yield* git.run(git.realRoot, ["rev-parse", "-q", "--verify", `${q.sha}^1^{commit}`], { readOnly: true }).pipe(Effect.mapError(message)));
      if (parent === null) return yield* Effect.fail("the merge's first parent could not be read");
      return yield* Effect.acquireUseRelease(
        prepare(git, q.projectId, q.sha),
        (dir) =>
          p
            .runMainSuite({ projectId: q.projectId, id: q.runId, dir, onWaiting: () => Effect.void, probe: { base: parent, specs: q.specs } })
            .pipe(Effect.map(mainSuiteResultOf)),
        (dir) => remove(git, dir),
      );
    }).pipe(Effect.catch((e: string) => Effect.succeed<MainSuiteResult>({ kind: "error", message: `The worktree of the merge could not be made: ${e}` })));

  return { head, merges, runSuite, probe };
};
