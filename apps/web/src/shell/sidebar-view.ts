import { type AgentId, isGeneralProject, type Project, type ThreadTriage, triageOf } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import type { StatusGlyphState } from "@/components/run-lamp";
import { chatRecentItem, recentOrder } from "./sidebar-panel-words";
import { childState, collapsedLampOf, rowGlyph, rowMark, type SidebarNode } from "./sidebar-tree";

/*
 * How the sidebar shows its one list of threads: grouped (or not), sorted and filtered. The choice
 * is kept in `localStorage`, so it survives a relaunch. The rules are pure and tested on their own;
 * `sidebar-threads.tsx` renders them.
 */

export const GROUPS = ["none", "project", "status", "date"] as const;
export type GroupBy = (typeof GROUPS)[number];
export const GROUP_LABEL: Readonly<Record<GroupBy, string>> = { none: "None", project: "Project", status: "Status", date: "Date" };

export const SORTS = ["activity", "created", "name", "manual"] as const;
export type SortBy = (typeof SORTS)[number];
export const SORT_LABEL: Readonly<Record<SortBy, string>> = { activity: "Last activity", created: "Date created", name: "Name", manual: "Manual" };

export const STATUSES = ["running", "needs-you", "failed", "idle"] as const;
export type StatusFilter = (typeof STATUSES)[number];
export const STATUS_LABEL: Readonly<Record<StatusFilter, string>> = {
  running: "Running",
  "needs-you": "Needs you",
  failed: "Failed",
  idle: "Idle",
};

export interface ThreadsView {
  readonly groupBy: GroupBy;
  readonly sortBy: SortBy;
  /** Empty: no filter. */
  readonly statuses: ReadonlyArray<StatusFilter>;
  readonly projectIds: ReadonlyArray<string>;
  readonly agents: ReadonlyArray<AgentId>;
  readonly archived: boolean;
}

export const DEFAULT_VIEW: ThreadsView = { groupBy: "none", sortBy: "activity", statuses: [], projectIds: [], agents: [], archived: false };

export const KEY_THREADS_VIEW = "aftermath.sidebar.view";
/** The two-tab sidebar's choice (before the one list): its Projects tab is now "group by project". */
export const KEY_OLD_TAB = "aftermath.sidebar.tab";

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** A stored view; anything unreadable in it falls back to its default. */
export const parseThreadsView = (raw: string | null, oldTab: string | null = null): ThreadsView => {
  const fallback: ThreadsView = oldTab === "projects" ? { ...DEFAULT_VIEW, groupBy: "project" } : DEFAULT_VIEW;
  if (raw === null) return fallback;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return fallback;
    const o = v as Record<string, unknown>;
    return {
      groupBy: GROUPS.find((g) => g === o["groupBy"]) ?? "none",
      sortBy: SORTS.find((s) => s === o["sortBy"]) ?? "activity",
      statuses: STATUSES.filter((s) => strings(o["statuses"]).includes(s)),
      projectIds: strings(o["projectIds"]),
      agents: strings(o["agents"]) as ReadonlyArray<AgentId>,
      archived: o["archived"] === true,
    };
  } catch {
    return fallback;
  }
};

const read = (): ThreadsView => {
  try {
    return parseThreadsView(window.localStorage.getItem(KEY_THREADS_VIEW), window.localStorage.getItem(KEY_OLD_TAB));
  } catch {
    return DEFAULT_VIEW;
  }
};

let view: ThreadsView = read();
const listeners = new Set<() => void>();
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const getThreadsView = (): ThreadsView => view;
export const useThreadsView = (): ThreadsView => useSyncExternalStore(subscribe, getThreadsView, getThreadsView);

export const setThreadsView = (change: Partial<ThreadsView>): void => {
  view = { ...view, ...change };
  try {
    window.localStorage.setItem(KEY_THREADS_VIEW, JSON.stringify(view));
  } catch {
    // A blocked or full store: the choice holds for this session.
  }
  for (const l of listeners) l();
};

/** The folder button: by project, and back to one plain list. */
export const toggleGroupByProject = (): void => setThreadsView({ groupBy: view.groupBy === "project" ? "none" : "project" });

export const clearFilters = (): void => setThreadsView({ statuses: [], projectIds: [], agents: [] });

/** The filters that hold here: a project of another workspace (or a deleted one) filters nothing. */
export const effectiveView = (v: ThreadsView, projectIds: ReadonlySet<string>): ThreadsView => {
  const kept = v.projectIds.filter((id) => projectIds.has(id));
  return kept.length === v.projectIds.length ? v : { ...v, projectIds: kept };
};

export const isFiltered = (v: ThreadsView): boolean =>
  v.statuses.length > 0 || v.projectIds.length > 0 || v.agents.length > 0;

/** A filter's value in the menu: "All", its one choice, or how many. */
export const filterText = (names: ReadonlyArray<string>): string =>
  names.length === 0 ? "All" : names.length === 1 ? names[0]! : `${names.length} selected`;

/** `list` with `value` in or out. */
export const toggled = <T,>(list: ReadonlyArray<T>, value: T): ReadonlyArray<T> =>
  list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

/** What a thread's row is about: its own state, or a more pressing one of the threads under it. */
export const nodeState = (node: SidebarNode): StatusGlyphState =>
  rowMark(rowGlyph(node.thread), collapsedLampOf(node.children.map(childState))).state;

const matches = (node: SidebarNode, v: ThreadsView): boolean => {
  if (v.projectIds.length > 0 && !v.projectIds.includes(node.thread.projectId)) return false;
  if (v.agents.length > 0 && ![node.thread, ...node.children].some((t) => v.agents.includes(t.agent))) return false;
  if (v.statuses.length === 0) return true;
  const state = nodeState(node);
  return v.statuses.some((s) => s === state || (s === "idle" && state === "scheduled"));
};

export const filterNodes = (nodes: ReadonlyArray<SidebarNode>, v: ThreadsView): ReadonlyArray<SidebarNode> =>
  isFiltered(v) ? nodes.filter((n) => matches(n, v)) : nodes;

/**
 * The threads' ids in the chosen order. By activity, what needs the owner and what runs come first
 * (`recentOrder`). `manual` is the owner's own order (`Thread.position`), which Pinned keeps by
 * activity too; threads not placed yet come first, by activity.
 */
export const orderNodes = (nodes: ReadonlyArray<SidebarNode>, sortBy: SortBy): string[] => {
  if (sortBy === "activity" || sortBy === "manual") {
    const recent = recentOrder(nodes.map((n) => chatRecentItem(n.thread, n.children)));
    if (sortBy === "activity" && !nodes.every((n) => n.thread.pinnedAt !== undefined)) return recent;
    const place = new Map(nodes.map((n) => [n.thread.id, n.thread.position ?? 0]));
    return recent.sort((a, b) => place.get(a)! - place.get(b)!);
  }
  const sorted = [...nodes].sort((a, b) =>
    sortBy === "name"
      ? a.thread.title.localeCompare(b.thread.title, undefined, { numeric: true })
      : b.thread.createdAt.localeCompare(a.thread.createdAt),
  );
  return sorted.map((n) => n.thread.id);
};

const DAY_MS = 86_400_000;
/** A thread nobody marked leaves "To read" on its own after this long without activity. */
export const TO_READ_DAYS = 7;

export type StatusGroup = "needs-you" | "working" | "to-read" | "later" | "done";

/** Where a thread stands in the Status groups. What waits or runs shows there whatever its mark says. */
export const statusGroupOf = (node: SidebarNode, now: number): StatusGroup => {
  const state = nodeState(node);
  if (state === "needs-you" || state === "failed") return "needs-you";
  if (state === "running") return "working";
  if (node.thread.archivedAt !== undefined) return "done";
  const mark = triageOf(node.thread, now);
  if (mark !== null) return mark.state;
  return now - Date.parse(node.thread.updatedAt) > TO_READ_DAYS * DAY_MS ? "done" : "to-read";
};

export interface ThreadGroup {
  readonly key: string;
  readonly label: string;
  readonly nodes: ReadonlyArray<SidebarNode>;
}

const STATUS_GROUPS: ReadonlyArray<readonly [StatusGroup, string]> = [
  ["needs-you", "Needs you"],
  ["working", "Working"],
  ["to-read", "To read"],
  ["later", "Later"],
  ["done", "Done"],
];

const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

const DATE_GROUPS = ["Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older"] as const;

/** Which date group an activity falls in, by the local calendar's days. */
export const dateGroupOf = (iso: string, now: number): (typeof DATE_GROUPS)[number] => {
  const days = Math.round((startOfDay(now) - startOfDay(Date.parse(iso))) / DAY_MS);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days <= 7 ? "Previous 7 days" : days <= 30 ? "Previous 30 days" : "Older";
};

const collect = (nodes: ReadonlyArray<SidebarNode>, keyOf: (n: SidebarNode) => string): Map<string, SidebarNode[]> => {
  const out = new Map<string, SidebarNode[]>();
  for (const n of nodes) {
    const key = keyOf(n);
    const list = out.get(key);
    if (list === undefined) out.set(key, [n]);
    else list.push(n);
  }
  return out;
};

/** Empty groups are left out: a heading with nothing under it says nothing. */
export const statusGroups = (nodes: ReadonlyArray<SidebarNode>, now: number): ReadonlyArray<ThreadGroup & { readonly key: StatusGroup }> => {
  const by = collect(nodes, (n) => statusGroupOf(n, now));
  return STATUS_GROUPS.flatMap(([key, label]) => (by.has(key) ? [{ key, label, nodes: by.get(key)! }] : []));
};

/** By latest activity among the thread and the ones under it, as the list is sorted. */
export const dateGroups = (nodes: ReadonlyArray<SidebarNode>, now: number): ReadonlyArray<ThreadGroup> => {
  const by = collect(nodes, (n) => dateGroupOf([n.thread, ...n.children].map((t) => t.updatedAt).reduce((a, b) => (a > b ? a : b)), now));
  return DATE_GROUPS.flatMap((label) => (by.has(label) ? [{ key: label, label, nodes: by.get(label)! }] : []));
};

export const DAILY_THREADS = "Daily threads";

export interface ProjectGroup extends ThreadGroup {
  readonly project: Project;
  /** The project-free daily threads: no checkout, no board, no menu. */
  readonly general: boolean;
}

/**
 * One group per project in the workspace's order, the daily threads last. A project with no threads
 * keeps its heading (it is the way to its menu), unless a filter emptied it.
 */
export const projectGroups = (
  nodes: ReadonlyArray<SidebarNode>,
  projects: ReadonlyArray<Project>,
  filtered: boolean,
): ReadonlyArray<ProjectGroup> => {
  const by = collect(nodes, (n) => n.thread.projectId);
  return [...projects]
    .sort((a, b) => Number(isGeneralProject(a)) - Number(isGeneralProject(b)))
    .map((project) => {
      const general = isGeneralProject(project);
      return { key: project.id, label: general ? DAILY_THREADS : project.name, nodes: by.get(project.id) ?? [], project, general };
    })
    .filter((g) => g.nodes.length > 0 || (!filtered && !g.general));
};

/** One of the Later menu's times. */
export interface LaterChoice {
  readonly id: string;
  readonly label: string;
  readonly at: Date;
}

const EVENING_HOUR = 18;
const MORNING_HOUR = 9;
const MONDAY = 1;

/** The Later menu's times from `now`: no evening once it is near, no Monday when tomorrow is Monday. */
export const laterChoices = (now: Date): ReadonlyArray<LaterChoice> => {
  const day = (add: number, hour: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() + add, hour);
  const hour = new Date(now.getTime() + 3_600_000);
  const evening = day(0, EVENING_HOUR);
  const toMonday = (MONDAY - now.getDay() + 7) % 7 || 7;
  return [
    { id: "hour", label: "In an hour", at: hour },
    ...(evening > hour ? [{ id: "evening", label: "This evening", at: evening }] : []),
    { id: "tomorrow", label: "Tomorrow", at: day(1, MORNING_HOUR) },
    ...(toMonday === 1 ? [] : [{ id: "monday", label: "Monday", at: day(toMonday, MORNING_HOUR) }]),
  ];
};

export const clockText = (at: Date): string => at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** When a Later thread comes back, short: "15:20" today, else the weekday; "On change" with no time. */
export const laterText = (mark: ThreadTriage, now: number): string => {
  if (mark.until === undefined) return "On change";
  const at = new Date(mark.until);
  return startOfDay(at.getTime()) === startOfDay(now) ? clockText(at) : at.toLocaleDateString(undefined, { weekday: "short" });
};
