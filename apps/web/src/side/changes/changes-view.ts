import { type DiffBase, type DiffBaseChoice, type DiffFile, parsePatch, type ScmEntry } from "@aftermath/contracts";

/*
 * The side panel's Changes tab (owner request 2026-12-10, "git diff on the right side, when
 * needed"): pure helpers, tested without a DOM.
 */

/** A file's status letter (M/A/D/R…) and the word a screen reader hears. */
export const STATUS_BADGE: Readonly<
  Record<DiffFile["status"], { readonly letter: string; readonly tone: "success" | "warning" | "danger" | "info"; readonly label: string }>
> = {
  added: { letter: "A", tone: "success", label: "Added" },
  modified: { letter: "M", tone: "warning", label: "Modified" },
  deleted: { letter: "D", tone: "danger", label: "Deleted" },
  renamed: { letter: "R", tone: "info", label: "Renamed" },
  "type-changed": { letter: "T", tone: "warning", label: "Type changed" },
  unmerged: { letter: "U", tone: "danger", label: "Unmerged (conflict)" },
};

const SHA_SHOWN = 7;

/** What the listing is compared with, in a few words. */
export const baseText = (base: DiffBase): string => {
  if (base.kind === "branch-point") {
    const sha = base.sha.slice(0, SHA_SHOWN);
    return base.baseRef === null ? `vs ${sha}` : `vs ${base.baseRef} @${sha}`;
  }
  return base.sha === null ? "no commits yet" : `vs HEAD @${base.sha.slice(0, SHA_SHOWN)}`;
};

/** The empty state's line for a base with nothing to list. */
export const emptyText = (choice: DiffBaseChoice, worktree: boolean): string =>
  choice === "head" || !worktree
    ? "Nothing uncommitted in this checkout."
    : "This branch has no changes since it was cut.";

/**
 * The line Open in Editor goes to: the first added line of the patch; a hunk that only removes
 * goes to the line after the last kept one (where the removed lines were). Null with no patch.
 */
export const firstChangedLine = (patch: string | null): number | null => {
  if (patch === null) return null;
  const parsed = parsePatch(patch);
  const hunk = parsed?.hunks[0];
  if (hunk === undefined) return null;
  let after = Math.max(1, hunk.newStart);
  for (const line of hunk.lines) {
    if (line.op === "+" && line.new !== null) return line.new;
    if (line.op === "-") return after;
    if (line.new !== null) after = line.new + 1;
  }
  return Math.max(1, hunk.newStart);
};

/** What stage and discard may do with a file, from the checkout's git status (SCM rules). */
export interface FileWrites {
  /** Has unstaged or untracked changes: Stage applies. */
  readonly stage: boolean;
  /** Has unstaged or untracked changes: Discard applies (an untracked file goes to the Trash). */
  readonly discard: boolean;
}

const NONE: FileWrites = { stage: false, discard: false };

/** A path's writes, from the checkout's status entries; none for a file with nothing uncommitted. */
export const writesOf = (entries: ReadonlyArray<ScmEntry>, path: string): FileWrites => {
  const e = entries.find((x) => x.path === path);
  if (e === undefined || e.kind === "unmerged" || e.submodule) return NONE;
  if (e.kind === "untracked") return { stage: true, discard: true };
  const dirty = e.y !== ".";
  return { stage: dirty, discard: dirty };
};

/** The tab's badge: the changed-file count, capped for the strip. */
export const badgeText = (files: number): string | null => (files <= 0 ? null : files > 99 ? "99+" : String(files));

/**
 * The badge's words: it counts the chat's own base (a worktree's branch point, else HEAD), not the
 * base the tab may be switched to, so it says which one.
 */
export const badgeLabel = (files: number, worktree: boolean, stale: boolean): string =>
  `${files} ${files === 1 ? "file" : "files"} ${worktree ? "changed on this branch" : "uncommitted"}${stale ? " (out of date)" : ""}`;

/** Whether Source Control lists the path (it shows uncommitted changes only; a branch-only file has no row). */
export const inStatus = (entries: ReadonlyArray<ScmEntry>, path: string): boolean => entries.some((e) => e.path === path);

/** The Discard confirm: its undo lives in the Source Control panel, not in this tab. */
export const DISCARD_CONFIRM_TEXT = "Discard the changes to this file? You can undo this from the Source Control panel's toolbar.";
