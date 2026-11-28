import { DiffFailed, ReviewRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { sweepStaleDiffTemps, workingTreeDiff } from "../git/diff.js";
import { workdirGitCheck } from "../git/project-git-dir.js";
import { diffBaseFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

/**
 * R9-8: the diff runs git in the thread's workdir; a workdir whose `.git` links are not in their
 * checked shape (a planted redirect) is refused before any git command.
 */
const checkedWorkdir = <A extends { readonly workdir: string }>(spec: A) =>
  workdirGitCheck(spec.workdir).ok ? Effect.succeed(spec) : Effect.fail(new DiffFailed({ reason: "unsupported-repo" }));

export const reviewHandlersLayer = ReviewRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Boot: temp dirs of diff runs a crash or kill left behind. In the background; never fails.
    yield* Effect.forkDetach(sweepStaleDiffTemps);
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      GetDiffSummary: ({ threadId }: { threadId: string }) =>
        diffBaseFor(threadId).pipe(
          Effect.flatMap(checkedWorkdir),
          Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "summary")),
          withSql,
          dbBoundary("GetDiffSummary"),
        ),
      GetDiff: ({ threadId, paths }: { threadId: string; paths?: readonly string[] }) =>
        diffBaseFor(threadId).pipe(
          Effect.flatMap(checkedWorkdir),
          Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "full", paths)),
          withSql,
          dbBoundary("GetDiff"),
        ),
    };
  }),
);
