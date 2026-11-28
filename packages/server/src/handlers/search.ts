import { SearchFailed, SearchRpcs } from "@aftermath/contracts";
import { Effect } from "effect";

/**
 * Phase 10 wave-A stub: every `Search` call fails with `SearchFailed{ reason: "db" }` (never a
 * silent empty success) until T1 replaces this file with the `SearchService` handlers.
 */
export const searchHandlersLayer = SearchRpcs.toLayer({
  Search: () => Effect.fail(new SearchFailed({ reason: "db" })),
});
