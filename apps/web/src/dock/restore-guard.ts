/*
 * Removals that are no close of the owner's: a restore's prune (`closeSilently`) and a layout that
 * half-loads and is discarded (`asRestore`). "Reopen closed tab" (`tab-actions`) skips them.
 */

/** Panels closed by `closeSilently` during this task (its listener runs after ours). */
const prunedNow = new Set<string>();
/** Depth of `asRestore`: while above 0, every removal is the restore's own. */
let restoring = 0;

/** Marks `panelId` as pruned until the end of this task. */
export const markPruned = (panelId: string): void => {
  prunedNow.add(panelId);
  queueMicrotask(() => prunedNow.delete(panelId));
};

export const wasClosedSilently = (panelId: string): boolean => restoring > 0 || prunedNow.has(panelId);

/**
 * Runs `fn` as part of a layout restore: a layout that half-loads and is discarded (`fromJSON`
 * throws, dockview reverts, then `clear`) removes panels the owner never closed, so none of them
 * goes on the "Reopen closed tab" stack.
 */
export const asRestore = <T>(fn: () => T): T => {
  restoring += 1;
  try {
    return fn();
  } finally {
    restoring -= 1;
  }
};
