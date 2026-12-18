import { type BoardColumnDef, type BoardColumns, defaultBoardColumns } from "@aftermath/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { actionErrorCopy } from "./board";
import { call } from "./connection";

/**
 * P7b: a board's columns (`GetBoardColumns` / `SetBoardColumns`), cached per project so the board
 * and the settings sheet read one copy. The server sends no change event: a save here updates the
 * cache, and each mount of `useBoardColumns` reads the server once.
 */
const cache = new Map<string, BoardColumns>();
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The fixed columns, before the server answers (or when it cannot). */
export const fixedBoardColumns = (projectId: string): BoardColumns => ({ projectId, columns: defaultBoardColumns(), custom: false });

export const getBoardColumns = async (projectId: string): Promise<BoardColumns | null> => {
  const r = await call((c) => c.GetBoardColumns({ projectId }));
  if (!r.ok) return null;
  cache.set(projectId, r.value);
  emit();
  return r.value;
};

/** `SetBoardColumns`: the stored columns, or the error copy. An empty list resets to the fixed set. */
export const setBoardColumns = async (
  projectId: string,
  columns: ReadonlyArray<BoardColumnDef>,
): Promise<{ readonly ok: true; readonly columns: BoardColumns } | { readonly ok: false; readonly error: string }> => {
  const r = await call((c) => c.SetBoardColumns({ projectId, columns: [...columns] }));
  if (!r.ok) return { ok: false, error: actionErrorCopy(r.error) };
  cache.set(projectId, r.value);
  emit();
  return { ok: true, columns: r.value };
};

/** The board's columns: the cached copy (the fixed set until the first read), refreshed on mount. */
export const useBoardColumns = (projectId: string): BoardColumns => {
  useEffect(() => {
    void getBoardColumns(projectId);
  }, [projectId]);
  return useSyncExternalStore(subscribe, () => cache.get(projectId) ?? fixedFor(projectId));
};

/** Whether this project's columns came from the server (not the fixed-set placeholder). */
export const useBoardColumnsLoaded = (projectId: string): boolean => useSyncExternalStore(subscribe, () => cache.has(projectId));

// One stable fallback object per project (useSyncExternalStore needs a stable snapshot).
const fixed = new Map<string, BoardColumns>();
const fixedFor = (projectId: string): BoardColumns => {
  let f = fixed.get(projectId);
  if (f === undefined) {
    f = fixedBoardColumns(projectId);
    fixed.set(projectId, f);
  }
  return f;
};
