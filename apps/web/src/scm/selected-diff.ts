/** A row of the Source Control panel's lists: a file's Changes row or its Staged row. */
export type ScmSelected = { readonly path: string; readonly side: "staged" | "unstaged" };

/**
 * The diff to show and act on: the last one read, only when it was read for the selected row (its
 * path and side). Right after the owner selects another row (a file's Staged row after its Changes
 * row), the old diff is still loaded until the new one arrives, and its hunk buttons would carry
 * the new side with the old patch's hash and lines (the server refuses: "changed on disk"). Pure.
 */
export function diffOfSelected<T>(loaded: { readonly for: ScmSelected; readonly result: T } | null, selected: ScmSelected | null): T | null {
  if (loaded === null || selected === null) return null;
  return loaded.for.path === selected.path && loaded.for.side === selected.side ? loaded.result : null;
}
