import { SEARCH_QUERY_MAX_CHARS, type SearchKind, type SearchResult } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { search } from "@/data/search";
import { SPOTLIGHT_DEBOUNCE_MS, SPOTLIGHT_INDEXING_REFRESH_MS } from "./constants";
import { countSubscription } from "./diagnostics";

/*
 * The Spotlight's server search, single-flight: a request leaves `SPOTLIGHT_DEBOUNCE_MS` after the
 * last change; a change (or unmount) clears the pending timer and interrupts the request in
 * flight; a reply whose sequence number is not the latest is dropped, so a slow old reply never
 * replaces a newer list. An empty query sends nothing. The last list stays shown while the next
 * one loads. While a reply reports `indexPending > 0`, the same query is sent again after
 * `SPOTLIGHT_INDEXING_REFRESH_MS`, so the indexing count falls to 0 and the hits fill in.
 */

export interface SearchState {
  readonly result: SearchResult | null;
  readonly loading: boolean;
  /** The last request failed (`SearchFailed` or no connection); `result` is then `null`. */
  readonly failed: boolean;
}

const IDLE: SearchState = { result: null, loading: false, failed: false };
const KINDS_SEPARATOR = ",";

export const useSearch = (
  query: string,
  kinds: ReadonlyArray<SearchKind>,
  projectId: string | null,
  /** The focused worktree thread, whose own worktree gives the file hits (review P10-M7). */
  worktreeThreadId: string | null = null,
): SearchState => {
  const [state, setState] = useState<SearchState>(IDLE);
  const seq = useRef(0);
  const [refresh, setRefresh] = useState(0);
  // A primitive key, so a fresh array with the same kinds starts no request.
  const kindsKey = kinds.join(KINDS_SEPARATOR);

  useEffect(() => {
    countSubscription(1);
    return () => countSubscription(-1);
  }, []);

  useEffect(() => {
    seq.current += 1;
    const mine = seq.current;
    const text = query.trim().slice(0, SEARCH_QUERY_MAX_CHARS);
    if (text === "" || kindsKey === "") {
      setState(IDLE);
      return;
    }
    const requested = kindsKey.split(KINDS_SEPARATOR) as SearchKind[];
    setState((s) => (s.loading ? s : { ...s, loading: true }));
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void search({ query: text, kinds: requested, projectId, worktreeThreadId }, controller.signal).then((outcome) => {
        if (mine !== seq.current || outcome.status === "aborted") return;
        setState(
          outcome.status === "ok"
            ? { result: outcome.result, loading: false, failed: false }
            : { result: null, loading: false, failed: true },
        );
      });
    }, SPOTLIGHT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, kindsKey, projectId, worktreeThreadId, refresh]);

  const indexPending = state.result?.indexPending ?? 0;
  useEffect(() => {
    if (indexPending === 0) return;
    const timer = setTimeout(() => setRefresh((n) => n + 1), SPOTLIGHT_INDEXING_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [state.result, indexPending]);

  return state;
};
