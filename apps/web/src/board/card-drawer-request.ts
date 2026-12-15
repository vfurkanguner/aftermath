import { useCallback, useSyncExternalStore } from "react";

/*
 * "Open this card's drawer" requests (phase 10): the Spotlight opens a project's board and asks it
 * to show a card. The board panel loads lazily, so the request waits here until that project's
 * `BoardView` mounts (or is already mounted) and takes it. One module-level map of
 * `projectId → { cardId, nonce }`; no timers. Imports nothing heavy, so the always-loaded shell
 * can reach it without pulling the board chunk. The `reveal.ts` pattern.
 */

export interface CardDrawerRequest {
  /** The card's id; empty when the request names the card by its key. */
  readonly cardId: string;
  /** Card keys: the card's key as typed ("aft-12"); the board finds the card once it loads. */
  readonly cardKey?: string;
  readonly nonce: number;
}

const requests = new Map<string, CardDrawerRequest>();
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

/** Asks `projectId`'s board to open `cardId`'s drawer; replaces a pending request of that board. */
export const requestCardDrawer = (projectId: string, cardId: string): void => {
  lastNonce += 1;
  requests.set(projectId, { cardId, nonce: lastNonce });
  notify();
};

/** Card keys: asks `projectId`'s board to open the drawer of its card with `cardKey` ("AFT-12"). */
export const requestCardDrawerByKey = (projectId: string, cardKey: string): void => {
  lastNonce += 1;
  requests.set(projectId, { cardId: "", cardKey, nonce: lastNonce });
  notify();
};

/** The pending request of `projectId`'s board, or `null`. Stable until it changes. */
export const useCardDrawerRequest = (projectId: string): CardDrawerRequest | null => {
  const read = useCallback(() => requests.get(projectId) ?? null, [projectId]);
  return useSyncExternalStore(subscribe, read);
};

/** Clears `projectId`'s request if it is still the one with `nonce`; a newer request stays. */
export const clearCardDrawerRequest = (projectId: string, nonce: number): void => {
  if (requests.get(projectId)?.nonce !== nonce) return;
  requests.delete(projectId);
  notify();
};
