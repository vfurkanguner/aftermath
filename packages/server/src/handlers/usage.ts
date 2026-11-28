import { UsageRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { UsageService } from "../usage/usage-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

export const usageHandlersLayer = UsageRpcs.toLayer(
  Effect.gen(function* () {
    const usage = yield* UsageService;
    return {
      GetUsageSummary: ({ timeZone, endDay, range, accountId }) =>
        usage.summary(timeZone, endDay, range, accountId).pipe(dbBoundary("GetUsageSummary")),
      WatchUsage: ({ timeZone, endDay, range, accountId }) =>
        usage.watch(timeZone, endDay, range, accountId).pipe(dbBoundaryStream("WatchUsage")),
    };
  }),
);
