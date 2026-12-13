import type { Thread } from "@aftermath/contracts";

/*
 * UI v2 sidebar panel, pure: what the Board button counts, which chats the Running list holds,
 * and how the 5-hour bar reads. No React, so each rule is tested on its own.
 */

/**
 * The project's cards in In progress, counted from its chats (each card's chat carries its card's
 * column), so the sidebar needs no live board subscription. A card with several chats (its run
 * and its review) counts once.
 */
export const inProgressCount = (threads: ReadonlyArray<Thread>): number => {
  const ids = new Set<string>();
  for (const t of threads) if (t.card?.column === "in_progress") ids.add(t.card.id);
  return ids.size;
};

/** "3 in progress"; empty when none, so the button shows only its name. */
export const inProgressText = (n: number): string => (n > 0 ? `${n} in progress` : "");

/**
 * The Running list: every shown chat that runs or waits for the owner, across projects. Those
 * that need the owner come first (they are the ones to act on), then the most recently updated.
 */
export const runningChats = (projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>): Thread[] =>
  projects
    .flatMap(({ threads }) => threads.filter((t) => !t.hidden && (t.status === "running" || t.status === "awaiting-approval")))
    .sort((a, b) => {
      const needs = Number(b.status === "awaiting-approval") - Number(a.status === "awaiting-approval");
      return needs !== 0 ? needs : b.updatedAt.localeCompare(a.updatedAt);
    });

/**
 * The project header's subline (Sidebar.dc.html: `main ↑2 · uncommitted`): the branch, ↑ahead and
 * ↓behind when non-zero, then `uncommitted` or `clean`. `null` outside a git checkout.
 */
export const headerGitText = (
  view: { readonly branch: string; readonly ahead: number; readonly behind: number; readonly dirty: number } | null,
): string | null => {
  if (view === null) return null;
  const head = [view.branch, view.ahead > 0 ? `↑${view.ahead}` : "", view.behind > 0 ? `↓${view.behind}` : ""].filter((s) => s !== "").join(" ");
  return `${head} · ${view.dirty > 0 ? "uncommitted" : "clean"}`;
};

/** The 5-hour bar's figure: `42% used`, or `—` before any reading. */
export const fiveHourText = (left: number | null): string => (left === null ? "—" : `${100 - left}% used`);
