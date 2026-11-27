import { UsageRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { UsageService } from "../usage/usage-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

export const usageHandlersLayer = UsageRpcs.toLayer(
  Effect.gen(function* () {
    const usage = yield* UsageService;
    return {
      GetUsageSummary: ({ timeZone, endDay, range }) =>
        usage.summary(timeZone, endDay, range).pipe(dbBoundary("GetUsageSummary")),
      WatchUsage: ({ timeZone, endDay, range }) =>
        usage.watch(timeZone, endDay, range).pipe(dbBoundaryStream("WatchUsage")),
    };
  }),
);
