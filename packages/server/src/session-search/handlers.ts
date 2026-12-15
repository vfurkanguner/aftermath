import { SessionSearchRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SessionSearchService } from "./service.js";

/** The session-search RPCs over `SessionSearchService` (composed in `http.ts`). */
export const sessionSearchHandlersLayer = SessionSearchRpcs.toLayer(
  Effect.gen(function* () {
    const service = yield* SessionSearchService;
    return {
      SearchSessions: (request) => service.search(request),
      RefreshSessionIndex: () => service.refresh(),
      GetSessionIndexStatus: () => service.status(),
      ClearSessionIndex: () => service.clear(),
    };
  }),
);
