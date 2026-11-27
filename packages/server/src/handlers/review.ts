import { ReviewRpcs } from "@aftermath/contracts";
import { Effect } from "effect";

const WIRED_LATER = "wired in Task 3";

/** Compile shim: Task 3 replaces every handler. */
export const reviewHandlersLayer = ReviewRpcs.toLayer({
  GetDiffSummary: () => Effect.die(WIRED_LATER),
  GetDiff: () => Effect.die(WIRED_LATER),
});
