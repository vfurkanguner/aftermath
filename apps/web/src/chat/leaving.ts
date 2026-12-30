import type { AttachmentKind, QueuedMessage } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";

/**
 * Messages on their way to the machine that has the thread: they take a moment to get there (longer
 * when it has to wake), and show here meanwhile. Per thread, in memory.
 */
export interface Leaving {
  readonly id: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly id: string; readonly kind: AttachmentKind | null; readonly name: string; readonly size: number }>;
  /** A turn ran as it was sent, or another was on its way: it goes behind that one, so it shows with the queue. */
  readonly queued: boolean;
  /** The thread's turns and queue as it was sent: what comes after them is news. */
  readonly turnsBefore: number;
  readonly queueBefore: ReadonlyArray<string>;
  /** Turns with these very words that come first: the same ones, queued before it. */
  readonly sameBefore: number;
  /** It did not get there, and why. `edit`: the thread's composer takes it back. */
  readonly failed?: { readonly reason: string; readonly edit?: true } | undefined;
}

/** Whether it shows with the queue: behind another, or for as long as the machine it goes to is `waking`. */
export const inQueue = (m: Leaving, waking: boolean): boolean => m.queued || (waking && m.failed === undefined);

/** What stands for a message now: a turn (its index) or a queued message. */
export interface Arrival {
  readonly id: string;
  readonly at: { readonly turn: number } | { readonly queued: string };
}

const NONE: ReadonlyArray<Leaving> = [];
const leaving = new Map<string, ReadonlyArray<Leaving>>();
const listeners = new Set<() => void>();

const put = (threadId: string, next: ReadonlyArray<Leaving>): void => {
  if (next.length === 0) leaving.delete(threadId);
  else leaving.set(threadId, next);
  for (const listener of listeners) listener();
};

export const leavingOf = (threadId: string): ReadonlyArray<Leaving> => leaving.get(threadId) ?? NONE;

export const addLeaving = (threadId: string, message: Omit<Leaving, "id">): string => {
  const id = crypto.randomUUID();
  const before = leavingOf(threadId);
  put(threadId, [...before, { ...message, queued: message.queued || before.some((m) => m.failed === undefined), id }]);
  return id;
};

/** Whether one of them was still there. */
export const removeLeaving = (threadId: string, ids: ReadonlyArray<string>): boolean => {
  const next = leavingOf(threadId).filter((m) => !ids.includes(m.id));
  if (next.length === leavingOf(threadId).length) return false;
  put(threadId, next);
  return true;
};

export const markLeaving = (threadId: string, id: string, failed: Leaving["failed"]): void =>
  put(threadId, leavingOf(threadId).map((m) => (m.id === id ? { ...m, failed } : m)));

/** The arrived ones go; what stands for one of them never stands for the same words sent after it. */
export const settleLeaving = (threadId: string, arrivals: ReadonlyArray<Arrival>): void => {
  let next = leavingOf(threadId);
  for (const { id, at } of arrivals) {
    const gone = next.find((m) => m.id === id);
    if (gone === undefined) continue;
    next = next
      .filter((m) => m !== gone)
      .map((m) => (m.text !== gone.text ? m : "turn" in at ? { ...m, turnsBefore: Math.max(m.turnsBefore, at.turn + 1), sameBefore: Math.max(0, m.sameBefore - gone.sameBefore) } : { ...m, queueBefore: [...m.queueBefore, at.queued], sameBefore: m.sameBefore + 1 }));
  }
  if (next !== leavingOf(threadId)) put(threadId, next);
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useLeaving = (threadId: string | null): ReadonlyArray<Leaving> =>
  useSyncExternalStore(subscribe, () => (threadId === null ? NONE : leavingOf(threadId)));

/**
 * The ones the thread shows by now, as a turn or in its queue. One turn or queued message stands for
 * one of them: the same words sent twice are two, and one that did not get there comes last. `turns`: every turn's words, oldest first.
 */
export const arrivedOf = (messages: ReadonlyArray<Leaving>, turns: ReadonlyArray<string>, queue: ReadonlyArray<Pick<QueuedMessage, "id" | "text">>): ReadonlyArray<Arrival> => {
  const taken = new Set<string | number>();
  const arrived: Arrival[] = [];
  for (const m of [...messages.filter((m) => m.failed === undefined), ...messages.filter((m) => m.failed !== undefined)]) {
    let before = m.sameBefore;
    const turn = turns.findIndex((text, i) => i >= m.turnsBefore && text === m.text && !taken.has(i) && before-- <= 0);
    if (turn >= 0) {
      taken.add(turn);
      arrived.push({ id: m.id, at: { turn } });
      continue;
    }
    const waits = queue.find((q) => q.text === m.text && !m.queueBefore.includes(q.id) && !taken.has(q.id));
    if (waits === undefined) continue;
    taken.add(waits.id);
    arrived.push({ id: m.id, at: { queued: waits.id } });
  }
  return arrived;
};
