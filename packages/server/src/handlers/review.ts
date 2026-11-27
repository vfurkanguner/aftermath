import { ReviewRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { sweepStaleDiffTemps, workingTreeDiff } from "../git/diff.js";
import { diffBaseFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

export const reviewHandlersLayer = ReviewRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Boot: temp dirs of diff runs a crash or kill left behind. In the background; never fails.
    yield* Effect.forkDetach(sweepStaleDiffTemps);
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      GetDiffSummary: ({ threadId }: { threadId: string }) =>
        diffBaseFor(threadId).pipe(
          Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "summary")),
          withSql,
          dbBoundary("GetDiffSummary"),
        ),
      GetDiff: ({ threadId, paths }: { threadId: string; paths?: readonly string[] }) =>
        diffBaseFor(threadId).pipe(
          Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "full", paths)),
          withSql,
          dbBoundary("GetDiff"),
        ),
    };
  }),
);
