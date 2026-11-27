import { ReviewRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { workingTreeDiff } from "../git/diff.js";
import { diffBaseFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

export const reviewHandlersLayer = ReviewRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      GetDiffSummary: ({ threadId }: { threadId: string }) =>
        diffBaseFor(threadId).pipe(
          Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "summary")),
          withSql,
          dbBoundary("GetDiffSummary"),
        ),
      GetDiff: ({ threadId }: { threadId: string }) =>
        diffBaseFor(threadId).pipe(
          Effect.flatMap(({ workdir, base }) => workingTreeDiff(workdir, base, "full")),
          withSql,
          dbBoundary("GetDiff"),
        ),
    };
  }),
);
