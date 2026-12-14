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
 * What a running chat is doing, for its row's second line (Sidebar.dc.html: "Explore: lane drop
 * handler"): its newest running subagent's task, else that it waits for the owner, else "Working".
 */
export const chatActivity = (thread: Thread): string => {
  if (thread.status === "awaiting-approval") return "Waiting for you";
  const running = (thread.subagents ?? []).filter((s) => s.state === "running");
  const latest = running[running.length - 1];
  return latest === undefined || latest.description.trim() === "" ? "Working" : latest.description.trim();
};

/**
 * A Running row's second line: the chat's activity; in All projects its project before it
 * ("aftermath · Explore: lane drop handler"), as the rows there mix projects.
 */
export const runningSubline = (thread: Thread, projectName: string | null): string =>
  projectName === null || projectName === "" ? chatActivity(thread) : `${projectName} · ${chatActivity(thread)}`;

/** The All projects header's subline: "3 projects · 4 running" (the running part only when some run). */
export const allProjectsText = (projects: number, running: number): string =>
  [`${projects} ${projects === 1 ? "project" : "projects"}`, running > 0 ? `${running} running` : ""].filter((s) => s !== "").join(" · ");

/**
 * Recent, one flat list: the chats of every project shown, pinned first, then the most recently
 * updated. A single project keeps the workspace's own order (already pinned first).
 */
export const recentChats = (projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>): ReadonlyArray<Thread> => {
  if (projects.length === 1) return projects[0]!.threads;
  return projects
    .flatMap(({ threads }) => threads)
    .sort((a, b) => {
      const pinned = Number(b.pinnedAt !== undefined) - Number(a.pinnedAt !== undefined);
      return pinned !== 0 ? pinned : b.updatedAt.localeCompare(a.updatedAt);
    });
};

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
