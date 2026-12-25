import { BOARD_COLUMN_LABELS, type BoardCard, type Thread } from "@aftermath/contracts";
import {
  BADGE_LAMP,
  type Badge,
  badgeText,
  failedTone,
  RESUME,
  RUN_TESTS_AGAIN,
  resumable,
  toBadge,
} from "@/board/badge-view";
import type { RunLampState, StatusGlyphState } from "@/components/run-lamp";

/*
 * The sidebar's tree: a chat with the card sub-chats nested under it, the status of each child,
 * and the WAI-ARIA tree keyboard rules. Pure logic; `sidebar.tsx` renders it.
 */

/**
 * What a card chat's row shows: the board card's own badge, lamp and words (`badge-view.ts`), or
 * with no badge the card's column, quietly. Read from the board's state the server puts on
 * `Thread.card` (`badge`, `queuePosition`, `liveKind`); an older host without it falls back to
 * the thread's own status and the card's stored attention.
 */
export interface ChildState {
  /** `data-child-status`: the badge, else the column (`todo`, `done`…). */
  readonly key: string;
  readonly badge: Badge | null;
  /** `idle` draws no lamp (a quiet column), Done draws a check instead. */
  readonly lamp: RunLampState;
  readonly done: boolean;
  /** The short status word on the right of the row. */
  readonly text: string;
  /** Set in the danger tone, like the board's failed badges. */
  readonly failed: boolean;
  /** "Test (e2e) · Test error", with the board's action when it offers one. */
  readonly tooltip: string;
}

const columnLabel = (column: string): string =>
  (BOARD_COLUMN_LABELS as Readonly<Record<string, string>>)[column] ?? column;

/** The board's badge for a card chat (see `ChildState`). */
const badgeOfChild = (thread: Thread): Badge | null => {
  const card = thread.card;
  if (card?.badge !== undefined) return toBadge(card.badge);
  if (thread.status === "awaiting-approval") return "needs-approval";
  if (thread.status === "running") return "running";
  return toBadge(card?.attention);
};

export const childState = (thread: Thread): ChildState => {
  const column = thread.card?.column ?? "";
  const badge = badgeOfChild(thread);
  const label = columnLabel(column);
  const action = resumable(column, badge) ? `${column === "test" ? RUN_TESTS_AGAIN : RESUME} on the board` : null;
  const withAction = (status: string): string => (action === null ? status : `${status}. ${action}`);
  if (badge === null) {
    const done = column === "done";
    return {
      key: column === "" ? "idle" : column,
      badge,
      lamp: "idle",
      done,
      text: label,
      failed: false,
      tooltip: withAction(label),
    };
  }
  const text = badgeText({
    badge,
    queuePosition: thread.card?.queuePosition ?? null,
    liveKind: (thread.card?.liveKind ?? null) as BoardCard["liveKind"],
    testing: column === "test",
  });

  return {
    key: badge,
    badge,
    lamp: BADGE_LAMP[badge],
    done: false,
    text,
    failed: failedTone(badge),
    tooltip: withAction(column === "" ? text : `${label} · ${text}`),
  };
};

/**
 * A chat row's state, shown at its right end: running, needs-you while it waits for the owner,
 * failed when its card's run failed or its last turn ended on an error without a reply
 * (`lastTurnErrored`); `idle` shows the time instead.
 */
export const rowGlyph = (thread: Thread): StatusGlyphState =>
  thread.status === "running"
    ? "running"
    : thread.status === "awaiting-approval"
      ? "needs-you"
      : thread.lastTurnErrored === true || (thread.card !== undefined && childState(thread).failed)
        ? "failed"
        : "idle";

/** Where a row's state puts it in a list: failed and waiting first, then running, then the rest. */
export const rowRank = (state: StatusGlyphState): number => (state === "failed" || state === "needs-you" ? 0 : state === "running" ? 1 : 2);

/** The one mark a row with card chats shows: what waits for the owner, then a failure, then a run. */
const MARK_ORDER: ReadonlyArray<StatusGlyphState> = ["needs-you", "failed", "running"];

/**
 * A row's single mark, from its own state and its folded card chats' lamp: the more pressing of the
 * two, its own on a tie. `fromChild` tells which one it is.
 */
export const rowMark = (own: StatusGlyphState, child: RunLampState | null): { readonly state: StatusGlyphState; readonly fromChild: boolean } => {
  for (const state of MARK_ORDER) {
    if (own === state) return { state, fromChild: false };
    if (child === state) return { state, fromChild: true };
  }
  return { state: own, fromChild: false };
};

const ACTIVE_COLUMNS: ReadonlyArray<string> = ["in_progress", "review", "test"];

/** Deletable unless its card is in a column the board still runs (`ThreadOnActiveCard`). */
export const childDeletable = (thread: Thread): boolean =>
  thread.card === undefined || !ACTIVE_COLUMNS.includes(thread.card.column);

export interface SidebarNode {
  readonly thread: Thread;
  readonly children: ReadonlyArray<Thread>;
}

/**
 * Roots in input order (the workspace's: pinned first, then `updatedAt` descending), each with its
 * children by `createdAt` ascending. Hidden threads are dropped; a thread whose parent is not a
 * visible thread of the list is a root. A child's own pin is ignored. `archived` keeps archived ones.
 */
export const buildSidebarTree = (threads: ReadonlyArray<Thread>, archived = false): ReadonlyArray<SidebarNode> => {
  const visible = threads.filter((th) => !th.hidden || (archived && th.archivedAt !== undefined));
  const ids = new Set(visible.map((th) => th.id));
  const isChild = (th: Thread): boolean =>
    th.parentThreadId !== null && th.parentThreadId !== th.id && ids.has(th.parentThreadId);
  const byParent = new Map<string, Thread[]>();
  for (const th of visible) {
    if (!isChild(th)) continue;
    const parentId = th.parentThreadId as string;
    const list = byParent.get(parentId);
    if (list === undefined) byParent.set(parentId, [th]);
    else list.push(th);
  }
  return visible
    .filter((th) => !isChild(th))
    .map((thread) => ({
      thread,
      children: [...(byParent.get(thread.id) ?? [])].sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
      ),
    }));
};

/** Open by default while a child is running (a review, a test) or waits for approval. */
export const defaultExpanded = (children: ReadonlyArray<Thread>): boolean =>
  children.some((c) => {
    const { lamp, badge } = childState(c);
    return lamp === "running" || badge === "needs-approval";
  });

export interface VisibleItem {
  readonly id: string;
  readonly parentId: string | null;
  readonly expandable: boolean;
  readonly expanded: boolean;
}

export type TreeKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End";

export type TreeKeyAction =
  | { readonly focus: string }
  | { readonly toggle: string; readonly expanded: boolean }
  | null;

/** What a key does on the focused item of the visible tree (WAI-ARIA tree pattern). */
export const treeKeyAction = (
  items: ReadonlyArray<VisibleItem>,
  currentId: string,
  key: TreeKey,
): TreeKeyAction => {
  const index = items.findIndex((i) => i.id === currentId);
  const current = items[index];
  if (current === undefined) return null;
  const focusAt = (i: number): TreeKeyAction => {
    const target = items[i];
    return target === undefined ? null : { focus: target.id };
  };
  switch (key) {
    case "ArrowDown":
      return focusAt(index + 1);
    case "ArrowUp":
      return focusAt(index - 1);
    case "Home":
      return focusAt(0);
    case "End":
      return focusAt(items.length - 1);
    case "ArrowRight":
      if (!current.expandable) return null;
      if (!current.expanded) return { toggle: current.id, expanded: true };
      return focusAt(items.findIndex((i) => i.parentId === current.id));
    case "ArrowLeft":
      if (current.expandable && current.expanded) return { toggle: current.id, expanded: false };
      return current.parentId === null ? null : { focus: current.parentId };
    default:
      return null;
  }
};

/** The summary's word for a state: the row's words in lower case, without the "…" or the "#n". */
const summaryWord = (state: ChildState): string =>
  state.badge === "queued" ? "queued" : state.text.replace(/…$/, "").toLowerCase();

/** Failed first, then what needs the owner, then what runs, then what waits. */
const LAMP_ORDER: ReadonlyArray<RunLampState> = ["failed", "needs-you", "running", "queued"];

/**
 * "2 card chats · 1 reviewing · 1 test error": what a collapsed parent says (its `aria` text and
 * tooltip), in the rows' own words. Children with no badge only count.
 */
export function childSummary(states: ReadonlyArray<ChildState>): string {
  const counts = new Map<string, { n: number; rank: number }>();
  states.forEach((state, i) => {
    if (state.badge === null) return;
    const word = summaryWord(state);
    const seen = counts.get(word);
    if (seen !== undefined) seen.n += 1;
    else counts.set(word, { n: 1, rank: LAMP_ORDER.indexOf(state.lamp) * 1000 + i });
  });
  const parts = [`${states.length} card ${states.length === 1 ? "thread" : "threads"}`];
  for (const [word, { n }] of [...counts].sort((x, y) => x[1].rank - y[1].rank)) parts.push(`${n} ${word}`);
  return parts.join(" · ");
}

/** A collapsed parent's lamp: what needs the owner first, then a failure, then a run. */
export const collapsedLampOf = (states: ReadonlyArray<ChildState>): RunLampState | null =>
  states.some((s) => s.lamp === "needs-you")
    ? "needs-you"
    : states.some((s) => s.lamp === "failed")
      ? "failed"
      : states.some((s) => s.lamp === "running")
        ? "running"
        : null;
