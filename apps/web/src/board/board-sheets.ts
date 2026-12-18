import { useSyncExternalStore } from "react";

/**
 * Which board sheet is open: New board (template pick), or Board setup for a project (detected
 * package manager, scripts, checks; `DetectBoardSetup` / `ApplyBoardSetup`). Opened from the
 * sidebar's board picker and from an empty board; mounted once by `BoardSheets`.
 */
export type BoardSheet =
  | { readonly kind: "new" }
  /** `template`: the workflow New board picked (a `BOARD_TEMPLATES` id); absent: the board's own. */
  | { readonly kind: "setup"; readonly projectId: string; readonly template?: string }
  | null;

let current: BoardSheet = null;
const listeners = new Set<() => void>();
const set = (next: BoardSheet): void => {
  current = next;
  for (const l of listeners) l();
};

export const openNewBoardSheet = (): void => set({ kind: "new" });
export const openBoardSetupSheet = (projectId: string, template?: string): void =>
  set(template === undefined ? { kind: "setup", projectId } : { kind: "setup", projectId, template });
export const closeBoardSheet = (): void => set(null);

export const useBoardSheet = (): BoardSheet =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
