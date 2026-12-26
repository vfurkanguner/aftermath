import type { ThreadSummary } from "@aftermath/contracts";
import { useCallback, useSyncExternalStore } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { call } from "./connection";

/*
 * "Summarize for me": a thread's summary in this window, and whether its offer was hidden. Each
 * belongs to the turn the thread ended with then: a newer turn makes it stale. Never stored.
 */

export type SummaryEntry = { readonly turnId: string } & (
  | { readonly state: "hidden" }
  | { readonly state: "loading" }
  | { readonly state: "done"; readonly summary: ThreadSummary }
);

const entries = new Map<string, SummaryEntry>();
const listeners = new Set<() => void>();

const write = (threadId: string, entry: SummaryEntry | undefined): void => {
  if (entry === undefined) entries.delete(threadId);
  else entries.set(threadId, entry);
  for (const listener of listeners) listener();
};

export const summaryNow = (threadId: string): SummaryEntry | undefined => entries.get(threadId);

export const hideSummaryOffer = (threadId: string, turnId: string): void => write(threadId, { turnId, state: "hidden" });

const failureOf = (error: unknown): string => {
  const e = error as { readonly _tag?: string; readonly message?: string };
  return e?._tag === "SummaryFailed" && e.message ? `Could not summarize the thread: ${e.message}` : "Could not summarize the thread";
};

/** Asks for the summary of the thread as it stands after `turnId`. A failure brings the offer back. */
export const summarizeThread = async (threadId: string, turnId: string): Promise<void> => {
  const asked: SummaryEntry = { turnId, state: "loading" };
  write(threadId, asked);
  const r = await call((c) => c.SummarizeThread({ threadId }));
  // Asked again or replaced meanwhile.
  if (entries.get(threadId) !== asked) return;
  if (r.ok) return write(threadId, { turnId, state: "done", summary: r.value });
  write(threadId, undefined);
  pushNoticeToast(failureOf(r.error));
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useSummaryEntry = (threadId: string): SummaryEntry | undefined => {
  const read = useCallback(() => entries.get(threadId), [threadId]);
  return useSyncExternalStore(subscribe, read, read);
};
