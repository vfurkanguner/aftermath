import type { SearchKind, SearchResult } from "@aftermath/contracts";
import { Effect } from "effect";
import { countInflight } from "@/spotlight/diagnostics";
import { call } from "./connection";

/*
 * The Spotlight's transport (phase 10): one `Search` call that an `AbortSignal` interrupts. The
 * abort races the call, so an aborted request's fiber is interrupted (the RPC client tells the
 * server) instead of being left to finish in the background. Text comes back as `SnippetSegment`
 * data only; nothing here builds HTML.
 */

export interface SearchInput {
  readonly query: string;
  readonly kinds: ReadonlyArray<SearchKind>;
  readonly projectId: string | null;
  /** Review P10-M7: file hits from this worktree thread's own worktree. */
  readonly worktreeThreadId?: string | null;
}

export type SearchOutcome =
  | { readonly status: "ok"; readonly result: SearchResult }
  /** The server refused (`SearchFailed`), or the socket is gone. */
  | { readonly status: "failed" }
  /** The signal fired first: the reply, if any, is not wanted. */
  | { readonly status: "aborted" };

const ABORTED: SearchOutcome = { status: "aborted" };
const FAILED: SearchOutcome = { status: "failed" };

/** Settles with `null` once `signal` aborts; removes its listener when the race is over. */
const abortOf = (signal: AbortSignal): Effect.Effect<null> =>
  Effect.callback<null>((resume) => {
    const onAbort = (): void => resume(Effect.succeed(null));
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/** One `Search` request, interrupted when `signal` aborts. Counted in `spotlight.inflight`. */
export const search = async (input: SearchInput, signal: AbortSignal): Promise<SearchOutcome> => {
  if (signal.aborted) return ABORTED;
  countInflight(1);
  try {
    const reply = await call((client) =>
      Effect.raceFirst(
        client.Search({
          query: input.query,
          kinds: [...input.kinds],
          projectId: input.projectId,
          ...(input.worktreeThreadId === undefined || input.worktreeThreadId === null
            ? {}
            : { worktreeThreadId: input.worktreeThreadId }),
        }),
        abortOf(signal),
      ),
    );
    if (signal.aborted) return ABORTED;
    if (!reply.ok) return FAILED;
    return reply.value === null ? ABORTED : { status: "ok", result: reply.value };
  } finally {
    countInflight(-1);
  }
};
