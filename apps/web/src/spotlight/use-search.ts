import { SEARCH_QUERY_MAX_CHARS, type SearchKind, type SearchResult } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { search } from "@/data/search";
import { SPOTLIGHT_DEBOUNCE_MS } from "./constants";
import { countSubscription } from "./diagnostics";

/*
 * The Spotlight's server search, single-flight: a request leaves `SPOTLIGHT_DEBOUNCE_MS` after the
 * last change; a change (or unmount) clears the pending timer and interrupts the request in
 * flight; a reply whose sequence number is not the latest is dropped, so a slow old reply never
 * replaces a newer list. An empty query sends nothing. The last list stays shown while the next
 * one loads.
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
): SearchState => {
  const [state, setState] = useState<SearchState>(IDLE);
  const seq = useRef(0);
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
      void search({ query: text, kinds: requested, projectId }, controller.signal).then((outcome) => {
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
  }, [query, kindsKey, projectId]);

  return state;
};
