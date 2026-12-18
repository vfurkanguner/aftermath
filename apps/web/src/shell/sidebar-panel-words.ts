import type { Thread } from "@aftermath/contracts";

/*
 * UI v2 sidebar panel, pure: what the Board card and its Boards menu count, how Recent is ordered (running chats
 * on top), and how the 5-hour bar reads. No React, so each rule is tested on its own.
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

/*
 * The Board card and its Boards menu (Sidebar.dc.html, design sync 2026-12-14): one board per
 * project of the workspace; the card names the selected one and the menu ticks it.
 */

/** One row of the Boards menu: a project's board, ticked when it is the selected one. */
export interface BoardMenuRow {
  readonly projectId: string;
  readonly name: string;
  readonly checked: boolean;
}

/**
 * The selected board: the active dock panel's project when it is one of the workspace's (its chat,
 * terminal or board is in front), else the panel's own project (`fallbackId`), else the first.
 * A board just revealed from its dock tab (`revealedId`) comes before them all, so the card that
 * lights up names it even when another split is focused. `null` with no project.
 */
export const selectedBoardId = (
  projectIds: ReadonlyArray<string>,
  activeId: string | null | undefined,
  fallbackId: string | null | undefined,
  revealedId?: string | null,
): string | null => {
  if (revealedId != null && projectIds.includes(revealedId)) return revealedId;
  if (activeId != null && projectIds.includes(activeId)) return activeId;
  if (fallbackId != null && projectIds.includes(fallbackId)) return fallbackId;
  return projectIds[0] ?? null;
};

/** The Boards menu's rows: every project's board in the workspace's order, the selected one ticked. */
export const boardMenuRows = (
  projects: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  selectedId: string | null,
): BoardMenuRow[] => projects.map(({ id, name }) => ({ projectId: id, name, checked: id === selectedId }));

/** UI v3 P8a: the boards the lists show, and the archived ones (the boards menu's "Archived"), in order. */
export const splitArchivedBoards = <B extends { readonly project: { readonly archivedAt?: string | undefined } }>(
  boards: ReadonlyArray<B>,
): { readonly active: ReadonlyArray<B>; readonly archived: ReadonlyArray<B> } => ({
  active: boards.filter((b) => b.project.archivedAt === undefined),
  archived: boards.filter((b) => b.project.archivedAt !== undefined),
});

/**
 * A Boards menu row's counts: "15 cards · 3 in progress · 2 need you"; the in-progress and
 * needs-you parts only when non-zero. "No cards" on an empty board.
 */
export const boardCountsText = (counts: { readonly cards: number; readonly inProgress: number; readonly needsYou: number }): string => {
  if (counts.cards === 0) return "No cards";
  return [
    `${counts.cards} ${counts.cards === 1 ? "card" : "cards"}`,
    inProgressText(counts.inProgress),
    counts.needsYou > 0 ? `${counts.needsYou} need${counts.needsYou === 1 ? "s" : ""} you` : "",
  ]
    .filter((s) => s !== "")
    .join(" · ");
};

/**
 * The Board card's summary line (UI v3, SidebarSlack.dc.html): "12 open · 3 running · 2 need you".
 * Open is every card not in Done; running and need you show only when some do.
 */
export const boardSummaryText = (counts: { readonly open: number; readonly running: number; readonly needsYou: number }): string =>
  [`${counts.open} open`, counts.running > 0 ? `${counts.running} running` : "", counts.needsYou > 0 ? `${counts.needsYou} need you` : ""]
    .filter((s) => s !== "")
    .join(" · ");

/**
 * The Board card's counts before the board's first snapshot, from the project's chats: each card
 * chat carries its card's column (a card with several chats counts once).
 */
export const boardCountsFromThreads = (
  threads: ReadonlyArray<Thread>,
): { readonly open: number; readonly running: number; readonly needsYou: number } => {
  const open = new Set<string>();
  for (const t of threads) if (t.card !== undefined && t.card.column !== "done") open.add(t.card.id);
  return {
    open: open.size,
    running: inProgressCount(threads),
    needsYou: threads.filter((t) => !t.hidden && t.status === "awaiting-approval").length,
  };
};

/** The cards waiting in Review across the workspace (the footer's Git dot), counted once each. */
export const reviewsWaiting = (projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>): number => {
  const ids = new Set<string>();
  for (const { threads } of projects) for (const t of threads) if (t.card?.column === "review") ids.add(t.card.id);
  return ids.size;
};

/**
 * Every shown chat that runs or waits for the owner, across projects (the All projects header's
 * "N running"). Those that need the owner come first, then the most recently updated.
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
 * A running row's second line: the chat's activity; in All projects its project before it
 * ("aftermath · Explore: lane drop handler"), as the rows there mix projects.
 */
export const runningSubline = (thread: Thread, projectName: string | null): string =>
  projectName === null || projectName === "" ? chatActivity(thread) : `${projectName} · ${chatActivity(thread)}`;

/** The All projects header's subline: "3 projects · 4 running" (the running part only when some run). */
export const allProjectsText = (projects: number, running: number): string =>
  [`${projects} ${projects === 1 ? "project" : "projects"}`, running > 0 ? `${running} running` : ""].filter((s) => s !== "").join(" · ");

/**
 * Pinned's chats and the rest, for Recents: a pinned top-level chat goes to Pinned with its card
 * chats; a card chat's own pin is ignored (it stays under its parent), as in the tree. Order kept.
 */
export const splitPinned = (
  threads: ReadonlyArray<Thread>,
): { readonly pinned: ReadonlyArray<Thread>; readonly recent: ReadonlyArray<Thread> } => {
  const shown = new Set(threads.filter((t) => !t.hidden).map((t) => t.id));
  const parentOf = (t: Thread): string | null =>
    t.parentThreadId !== null && t.parentThreadId !== t.id && shown.has(t.parentThreadId) ? t.parentThreadId : null;
  const pinnedRoots = new Set(threads.filter((t) => parentOf(t) === null && t.pinnedAt !== undefined).map((t) => t.id));
  const inPinned = (t: Thread): boolean => pinnedRoots.has(parentOf(t) ?? t.id);
  return { pinned: threads.filter(inPinned), recent: threads.filter((t) => !inPinned(t)) };
};

/** Pinned's count: its top-level chats (card chats under them are not counted). */
export const pinnedCount = (pinned: ReadonlyArray<Thread>): number => {
  const ids = new Set(pinned.map((t) => t.id));
  return pinned.filter((t) => t.parentThreadId === null || t.parentThreadId === t.id || !ids.has(t.parentThreadId)).length;
};

/**
 * Recent's chats: every shown project's, in the workspace's order (the ties' order); `recentOrder`
 * sorts them. A single project's list is passed through as it is.
 */
export const recentChats = (projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>): ReadonlyArray<Thread> =>
  projects.length === 1 ? projects[0]!.threads : projects.flatMap(({ threads }) => threads);

/** One Recent row, as the sort sees it. */
export interface RecentItem {
  readonly id: string;
  /** Epoch ms of its latest activity. */
  readonly at: number;
}

const msOf = (iso: string): number => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
};

/**
 * A root chat and its card chats as one Recent row, at the newest activity among them: a card
 * chat that just ran brings the chat that made it up with it.
 */
export const chatRecentItem = (root: Thread, children: ReadonlyArray<Thread>): RecentItem => ({
  id: root.id,
  at: Math.max(...[root, ...children].map((t) => msOf(t.updatedAt))),
});

/** A scheduled task's Recent id, apart from every chat's. */
export const scheduledRecentId = (taskId: string): string => `scheduled:${taskId}`;

/**
 * A scheduled task with a next run, as a Recent row (Sidebar.dc.html shows them there, "in 8h"):
 * placed by its last run (else its last change).
 */
export const scheduledRecentItem = (task: {
  readonly id: string;
  readonly lastRunAt: number | null;
  readonly updatedAt: number;
}): RecentItem => ({ id: scheduledRecentId(task.id), at: task.lastRunAt ?? task.updatedAt });

/**
 * Recents' order (owner 2026-12-15, the two-tab sidebar): every project's chats mixed, newest
 * activity first. Pinned chats have their own list above (`splitPinned`), in the same order.
 * Equal times keep the input's order.
 */
export const recentOrder = (items: ReadonlyArray<RecentItem>): string[] =>
  items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => b.item.at - a.item.at || a.index - b.index)
    .map(({ item }) => item.id);

/**
 * The order shown while the list is held (the pointer on it, a row's menu, rename or delete open):
 * the rows already shown keep their places, gone ones leave, and a new one goes in at its place in
 * `next`. So no row moves under the pointer; the sort catches up once the hold ends.
 */
export const holdOrder = (shown: ReadonlyArray<string>, next: ReadonlyArray<string>): string[] => {
  const present = new Set(next);
  const out = shown.filter((id) => present.has(id));
  const known = new Set(out);
  next.forEach((id, i) => {
    if (!known.has(id)) out.splice(Math.min(i, out.length), 0, id);
  });
  return out;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A scheduled row's time: its next run, "in 8h" ("in 5m", "in 2d"); "now" when it is due. */
export const shortUntil = (at: number, now: number): string => {
  const ms = at - now;
  if (ms < MINUTE_MS) return "now";
  if (ms < HOUR_MS) return `in ${Math.floor(ms / MINUTE_MS)}m`;
  if (ms < DAY_MS) return `in ${Math.floor(ms / HOUR_MS)}h`;
  return `in ${Math.floor(ms / DAY_MS)}d`;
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
