import { useCallback, useSyncExternalStore } from "react";

/*
 * "Open this board dialog" requests (2026-12-15): the status bar's Resources › "Clean up
 * workspaces" opens a project's board and asks it for Board settings › Advanced › Worktrees (its
 * orphaned worktrees list). The board
 * loads lazily, so the request waits here until that project's toolbar mounts and takes it. The
 * `card-drawer-request.ts` pattern; imports nothing heavy.
 */

export type RequestedBoardDialog = "settings" | "orphans" | "runnerMachines";

export interface BoardDialogRequest {
  readonly dialog: RequestedBoardDialog;
  readonly nonce: number;
}

const requests = new Map<string, BoardDialogRequest>();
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

/** Asks `projectId`'s board to open `dialog`; replaces a pending request of that board. */
export const requestBoardDialog = (projectId: string, dialog: RequestedBoardDialog): void => {
  lastNonce += 1;
  requests.set(projectId, { dialog, nonce: lastNonce });
  notify();
};

/** The pending request of `projectId`'s board, or `null`. */
export const useBoardDialogRequest = (projectId: string): BoardDialogRequest | null => {
  const read = useCallback(() => requests.get(projectId) ?? null, [projectId]);
  return useSyncExternalStore(subscribe, read);
};

/** Clears `projectId`'s request if it is still the one with `nonce`. */
export const clearBoardDialogRequest = (projectId: string, nonce: number): void => {
  if (requests.get(projectId)?.nonce !== nonce) return;
  requests.delete(projectId);
  notify();
};
