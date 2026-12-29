import { DiffFailed, type DiffBaseChoice, type DiffSummary, ReviewRpcs } from "@aftermath/contracts";
import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as Worktrees from "../db/worktrees.js";
import { sweepStaleDiffTemps, workingTreeDiff } from "../git/diff.js";
import { workdirGitCheck } from "../git/project-git-dir.js";
import { diffBaseFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

/**
 * R9-8: the diff runs git in the thread's workdir; a workdir whose `.git` links are not in their
 * checked shape (a planted redirect) is refused before any git command.
 */
const checkedWorkdir = <A extends { readonly workdir: string }>(spec: A): Effect.Effect<A, DiffFailed> =>
  workdirGitCheck(spec.workdir).ok ? Effect.succeed(spec) : Effect.fail(new DiffFailed({ reason: "unsupported-repo" }));

/**
 * A workdir with no `.git` at all is not a planted redirect, it is no repository: it shows as
 * `no-git` (or `missing` when the folder itself is gone), as before R9-8, and no git command runs
 * there (git would otherwise search the folder's parents for a repository). Anything else goes
 * through the R9-8 check and the diff. `null` means "not decided here".
 */
const NO_ENTRY = "ENOENT";
const withoutRepo = (workdir: string): Effect.Effect<{ readonly state: "no-git" | "missing" } | null> =>
  Effect.promise(async () => {
    const isDir = await stat(workdir).then(
      (s) => s.isDirectory(),
      () => false,
    );
    if (!isDir) return { state: "missing" as const };
    const absent = await lstat(join(workdir, ".git")).then(
      () => false,
      (error: unknown) => (error as { code?: unknown } | null)?.code === NO_ENTRY,
    );
    return absent ? { state: "no-git" as const } : null;
  });

/**
 * The thread's workdir and base, with `head` asked (the side panel's Changes tab, "Uncommitted"):
 * HEAD of the same checkout, whatever the thread's own base is.
 */
export const baseOf = (threadId: string, choice: DiffBaseChoice | undefined, repo?: string) =>
  diffBaseFor(threadId, repo).pipe(
    Effect.map((spec) => (choice === "head" ? { workdir: spec.workdir, base: { kind: "head" as const } } : spec)),
  );

type DiffSpec = Effect.Success<ReturnType<typeof baseOf>>;
const summaryOf = (spec: DiffSpec) =>
  Effect.flatMap(withoutRepo(spec.workdir), (early): Effect.Effect<DiffSummary, DiffFailed> =>
    early !== null ? Effect.succeed(early) : checkedWorkdir(spec).pipe(Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "summary"))),
  );

export const reviewHandlersLayer = ReviewRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Boot: temp dirs of diff runs a crash or kill left behind. In the background; never fails.
    yield* Effect.forkDetach(sweepStaleDiffTemps);
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      GetDiffSummary: ({ threadId, base, repo }: { threadId: string; base?: DiffBaseChoice; repo?: string }) =>
        Effect.gen(function* () {
          const own = yield* summaryOf(yield* baseOf(threadId, base, repo));
          if (repo !== undefined) return own;
          // A thread that may change several repositories: all of them together.
          let all = own;
          for (const other of yield* Worktrees.reposOfThread(threadId)) {
            const s = yield* summaryOf(yield* baseOf(threadId, base, other.projectId)).pipe(Effect.orElseSucceed(() => null));
            if (s === null || s.state !== "ok") continue;
            all = all.state !== "ok" ? s : { ...all, totals: { files: all.totals.files + s.totals.files, additions: all.totals.additions + s.totals.additions, deletions: all.totals.deletions + s.totals.deletions, approximate: all.totals.approximate || s.totals.approximate } };
          }
          return all;
        }).pipe(withSql, dbBoundary("GetDiffSummary")),
      GetDiff: ({ threadId, base, repo, paths }: { threadId: string; base?: DiffBaseChoice; repo?: string; paths?: readonly string[] }) =>
        baseOf(threadId, base, repo).pipe(
          Effect.flatMap((spec) =>
            Effect.flatMap(withoutRepo(spec.workdir), (early) =>
              early !== null
                ? Effect.succeed(early)
                : checkedWorkdir(spec).pipe(Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "full", paths))),
            ),
          ),
          withSql,
          dbBoundary("GetDiff"),
        ),
    };
  }),
);
