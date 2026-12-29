import { type Arrival, ARRIVALS_EMPTY, type ArrivalsState, type EventKind, type StartedBy } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useSyncExternalStore } from "react";
import type { IconName } from "@/components/ui/icon";
import { call, onConnected } from "@/data/connection";

/* What came in from Slack, GitHub and webhooks: what waits for the owner, and what started a thread. */

let state: ArrivalsState = ARRIVALS_EMPTY;
let started: ReadonlyMap<string, StartedBy> = new Map();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const watchArrivals = (): (() => void) =>
  onConnected((client) =>
    Stream.runForEach(client.WatchArrivals({}), (next) =>
      Effect.sync(() => {
        state = next;
        started = new Map(next.started.map((s) => [s.threadId, s]));
        for (const l of listeners) l();
      }),
    ).pipe(Effect.ignore),
  );

export const useWaitingArrivals = (): ReadonlyArray<Arrival> => useSyncExternalStore(subscribe, () => state.waiting);
/** What started a thread; undefined: the owner did. */
export const useStartedBy = (threadId: string): StartedBy | undefined => useSyncExternalStore(subscribe, () => started.get(threadId));

export const answerArrivals = (ids: ReadonlyArray<string>, start: boolean): void => void call((c) => c.AnswerArrivals({ ids, start }));

export const EVENT_ICON: Readonly<Record<EventKind, IconName>> = { slack: "slack", issue: "issue", "pull-request": "pullRequest", webhook: "webhook" };

/** "Mert wants to start a thread", then what it is about. */
export const arrivalWords = (a: Arrival): { readonly title: string; readonly text: string } => {
  const title =
    a.kind === "slack" ? `${a.who} wants to start a thread` : a.kind === "issue" ? `${a.who} opened an issue` : a.kind === "pull-request" ? `Pull request from ${a.who}` : "A webhook was called";
  return { title, text: [`“${a.title}”`, a.place].filter((s) => s !== "").join(", ") };
};

const KIND_WORDS: Readonly<Record<EventKind, readonly [string, string]>> = {
  slack: ["from Slack", "from Slack"],
  issue: ["new issue", "new issues"],
  "pull-request": ["pull request", "pull requests"],
  webhook: ["webhook call", "webhook calls"],
};
/** "2 from Slack, 1 new issue". */
export const countWords = (arrivals: ReadonlyArray<Arrival>): string =>
  (Object.keys(KIND_WORDS) as EventKind[])
    .map((kind) => [arrivals.filter((a) => a.kind === kind).length, KIND_WORDS[kind]] as const)
    .filter(([n]) => n > 0)
    .map(([n, words]) => `${n} ${words[n === 1 ? 0 : 1]}`)
    .join(", ");
