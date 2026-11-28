import { useCallback, useSyncExternalStore } from "react";

/*
 * "Reveal this turn" requests (phase 10): Spotlight (or the turn rail) asks a thread's turn list
 * to load and scroll to a turn. One module-level map of `threadId → { turnId, nonce }` and one
 * listener set; no timers. A new request for the same thread replaces the old one; the turn
 * list clears a request by its nonce once it has acted on it, so a newer request is never lost.
 */

export interface RevealRequest {
  readonly turnId: string;
  readonly nonce: number;
}

const requests = new Map<string, RevealRequest>();
const listeners = new Set<() => void>();
let lastNonce = 0;

const notify = (): void => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Asks `threadId`'s turn list to reveal `turnId`; replaces any pending request for that thread. */
export const requestReveal = (threadId: string, turnId: string): void => {
  lastNonce += 1;
  requests.set(threadId, { turnId, nonce: lastNonce });
  notify();
};

/** The pending reveal request of `threadId`, or `null`. The object is stable until it changes. */
export const useRevealRequest = (threadId: string): RevealRequest | null => {
  const read = useCallback(() => requests.get(threadId) ?? null, [threadId]);
  return useSyncExternalStore(subscribe, read);
};

/** Clears `threadId`'s request if it is still the one with `nonce`; a newer request stays. */
export const clearReveal = (threadId: string, nonce: number): void => {
  if (requests.get(threadId)?.nonce !== nonce) return;
  requests.delete(threadId);
  notify();
};
