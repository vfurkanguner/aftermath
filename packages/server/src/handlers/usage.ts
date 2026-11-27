import { UsageRpcs } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/** Shim: Task 2 replaces every handler. */
export const usageHandlersLayer = UsageRpcs.toLayer({
  GetUsageSummary: () => Effect.die("wired in Task 2"),
  WatchUsage: () => Stream.die("wired in Task 2"),
});
