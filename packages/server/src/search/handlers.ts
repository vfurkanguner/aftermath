import { SearchRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SearchService } from "./search-service.js";

/** The `Search` RPC over `SearchService` (composed in `http.ts`). */
export const searchHandlersLayer = SearchRpcs.toLayer(
  Effect.gen(function* () {
    const search = yield* SearchService;
    return {
      Search: (request) => search.search(request),
    };
  }),
);
