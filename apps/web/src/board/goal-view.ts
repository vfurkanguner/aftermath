import { BOARD_COLUMNS, type BoardCard, type BoardColumn, type GoalPlan, type GoalProgress, isArchived } from "@aftermath/contracts";
import { type Hue, hueOf } from "@/components/ui/hue";
import type { StatusTone } from "@/components/ui/status";
import type { ColumnLists } from "@/data/board";
import { BADGE_LAMP, badgeText } from "./badge-view";
import { matchesFilter } from "./board-ui-store";
import { LAMP_TONE } from "./card-drawer/drawer-status";

/*
 * Goals 2 (2026-12-11): what the board's goal views say, as pure functions. A goal's column,
 * progress and child counts come derived from the server (`goalStatusOf`); these only word them.
 */

const NO_PROGRESS: GoalProgress = { done: 0, total: 0 };

/** A goal's progress: its resolved cards (Done, or archived) of all of them. */
export const goalProgressOf = (goal: BoardCard): GoalProgress => goal.progress ?? NO_PROGRESS;

/**
 * AFT-564: more of the goal's cards have their code merged than are closed (cards merged but
 * still in Merge): its progress says both, so "0/3" never hides three merged cards.
 */
export const mergedAhead = (p: GoalProgress): boolean => p.merged !== undefined && p.merged > p.done;

/** "3/5"; with merged cards not yet closed, "3/3 merged, 0/3 closed". */
export const goalProgressText = (p: GoalProgress): string =>
  mergedAhead(p) ? `${p.merged}/${p.total} merged, ${p.done}/${p.total} closed` : `${p.done}/${p.total}`;

/** The meter's words for a screen reader: "3 of 5 cards done" (with merged cards not closed, both counts). */
export const goalProgressValueText = (p: GoalProgress): string =>
  mergedAhead(p)
    ? `${p.merged} of ${p.total} card${p.total === 1 ? "" : "s"} merged, ${p.done} closed`
    : `${p.done} of ${p.total} card${p.total === 1 ? "" : "s"} done`;

/** How many of a goal's cards need the owner. */
export const goalNeedsYou = (goal: BoardCard): number => goal.childCounts?.needsYou ?? 0;

/** A goal is done when its derived column is Done (every card resolved, one at least Done). */
export const isDoneGoal = (goal: BoardCard): boolean => goal.column === "done";

/** The goal's derived status, as its badge says it. */
export interface GoalStatusView {
  readonly label: string;
  readonly tone: StatusTone;
}

export const GOAL_NO_CARDS = "No cards yet";

export const goalStatusView = (goal: BoardCard): GoalStatusView => {
  if (goalNeedsYou(goal) > 0) return { label: "Needs you", tone: "warning" };
  if (goalProgressOf(goal).total === 0) return { label: GOAL_NO_CARDS, tone: "neutral" };
  switch (goal.column) {
    case "done":
      return { label: "Done", tone: "success" };
    case "backlog":
      return { label: "Not started", tone: "neutral" };
    default:
      return { label: "In progress", tone: "running" };
  }
};

/** The strip's two groups: active goals as chips, done ones behind "Done goals (N)". */
export const splitGoals = (
  ids: readonly string[],
  card: (id: string) => BoardCard | undefined,
): { readonly active: string[]; readonly done: string[] } => {
  const active: string[] = [];
  const done: string[] = [];
  for (const id of ids) {
    const goal = card(id);
    if (goal === undefined) continue;
    (isDoneGoal(goal) ? done : active).push(id);
  }
  return { active, done };
};

export const doneGoalsText = (n: number): string => `Done goals (${n})`;

/** The swimlane of the cards that belong to no goal. */
export const NO_GOAL_LANE = "";
export const NO_GOAL_LABEL = "No goal";

/** A card's lane: its goal's id, or `NO_GOAL_LANE`. */
export const laneOf = (card: Pick<BoardCard, "parentId">): string => card.parentId ?? NO_GOAL_LANE;

/**
 * The lane a card is shown in: its goal's lane while that goal has one (`isLane`: an active goal
 * of the board), else "No goal" (its goal archived, or not in the snapshot yet), as `laneLists` places it.
 */
export const shownLaneOf = (card: Pick<BoardCard, "parentId">, isLane: (goalId: string) => boolean): string => {
  const lane = laneOf(card);
  return lane !== NO_GOAL_LANE && isLane(lane) ? lane : NO_GOAL_LANE;
};

/**
 * The swimlanes' lists: for each lane, its cards per column, in the columns' shown order. The
 * lanes are the goals given (in that order) and then "No goal". A card of a goal not given (an
 * archived goal, a goal not yet in the snapshot) goes to "No goal", so no card is ever lost.
 */
export const laneLists = (
  goals: readonly string[],
  shown: ColumnLists,
  card: (id: string) => BoardCard | undefined,
): ReadonlyMap<string, Readonly<Record<BoardColumn, string[]>>> => {
  const lanes = new Map<string, Record<BoardColumn, string[]>>();
  const empty = (): Record<BoardColumn, string[]> =>
    Object.fromEntries(BOARD_COLUMNS.map((c) => [c, [] as string[]])) as Record<BoardColumn, string[]>;
  for (const id of goals) lanes.set(id, empty());
  lanes.set(NO_GOAL_LANE, empty());
  for (const column of BOARD_COLUMNS) {
    for (const id of shown[column]) {
      const c = card(id);
      if (c === undefined) continue;
      const lane = lanes.get(shownLaneOf(c, (g) => lanes.has(g)));
      lane?.[column].push(id);
    }
  }
  return lanes;
};

/** The needs-you row's "Goal: Ship onboarding" (nothing for a card of no goal). */
export const goalOfText = (title: string): string => `Goal: ${title}`;

/*
 * UI 12 (2026-12-12): parent cards on the board. A goal shows as a card at the top of its derived
 * column (in Done, where its last card finished: `doneColumnOrder`), in its own hue, with its
 * subtasks listed under it; its child cards carry the same hue.
 */

/** A goal's colour: fixed by its id (`hueOf`), so a rename keeps it, and its children reuse it. */
export const goalHue = (goalId: string): Hue => hueOf(goalId);

/** Each column's hue on a subtask's state icon (red is left for failures and needs-you). */
export const COLUMN_HUE: Readonly<Record<BoardColumn, Hue>> = {
  backlog: "orange",
  todo: "blue",
  in_progress: "violet",
  review: "amber",
  test: "teal",
  merge: "pink",
  done: "green",
};

/** How many subtasks a parent card lists before "+N more". */
export const SUBTASKS_SHOWN = 4;

/** The subtasks a parent card lists: its cards that are not archived, in board order. */
export const subtaskIds = (ids: readonly string[], card: (id: string) => BoardCard | undefined): string[] =>
  ids.filter((id) => {
    const c = card(id);
    return c !== undefined && !isArchived(c);
  });

/**
 * The titles of a goal's subtasks, read from the board's column lists (the column's "is a parent
 * card shown" check): the same cards `subtaskIds` lists, so an archived card's title never keeps
 * a parent card the card itself hides (UI 12 follow-up).
 */
export const subtaskTitles = (
  goalId: string,
  lists: ColumnLists,
  card: (id: string) => BoardCard | undefined,
): string[] =>
  subtaskIds(
    BOARD_COLUMNS.flatMap((c) => lists[c].filter((id) => card(id)?.parentId === goalId)),
    card,
  ).map((id) => card(id)?.title ?? "");

/**
 * UI v2: the progress is one segment per card up to this many; a bigger goal gets one bar (a
 * segment would be too thin to read).
 */
export const MAX_PROGRESS_SEGMENTS = 12;

/** The progress segments, each done or not (none past `MAX_PROGRESS_SEGMENTS`: draw one bar). */
export const progressSegments = (p: GoalProgress): readonly boolean[] | null =>
  p.total === 0 || p.total > MAX_PROGRESS_SEGMENTS ? null : Array.from({ length: p.total }, (_, i) => i < p.done);

/** "Open goal" in a parent card's footer. */
export const OPEN_GOAL = "Open goal";

/** What the list shows: the first `SUBTASKS_SHOWN` (all once expanded) and how many are folded. */
export const visibleSubtasks = (
  ids: readonly string[],
  expanded: boolean,
): { readonly shown: readonly string[]; readonly more: number } =>
  expanded || ids.length <= SUBTASKS_SHOWN
    ? { shown: ids, more: 0 }
    : { shown: ids.slice(0, SUBTASKS_SHOWN), more: ids.length - SUBTASKS_SHOWN };

export const moreSubtasksText = (n: number): string => `+${n} more`;
export const FEWER_SUBTASKS = "Show fewer";

/** The ids of the goals whose derived column is `column` (the parent cards of that column). */
export const goalsInColumn = (
  goals: readonly string[],
  column: BoardColumn,
  card: (id: string) => BoardCard | undefined,
): string[] => goals.filter((id) => card(id)?.column === column);

/** One entry of the Done column's merged list: a goal (its parent card) or an ordinary card. */
export interface DoneEntry {
  readonly id: string;
  readonly goal: boolean;
}

/**
 * When a Done card finished (epoch ms). A card with no time yet (it has just been moved there and
 * the server has not said) counts as finishing now, so it lands at the top without a jump.
 */
const finishedMs = (card: BoardCard | undefined): number => {
  const ms = card?.finishedAt === undefined ? Number.NaN : Date.parse(card.finishedAt);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
};

/**
 * Owner 2026-12-14: the Done column is one list, newest finish first, whatever the kind. A card
 * finished when it last moved into Done; a goal when its last card did (the newest finish among its
 * cards in Done; archived cards are not in the column's list, so they never count). At the same
 * time a goal comes first (just above its last card), then ties break by id, so the order is stable.
 */
export const doneColumnOrder = (
  cardIds: readonly string[],
  goalIds: readonly string[],
  card: (id: string) => BoardCard | undefined,
): DoneEntry[] => {
  const goalFinish = new Map<string, number>();
  const entries: { readonly id: string; readonly goal: boolean; readonly at: number }[] = [];
  for (const id of cardIds) {
    const c = card(id);
    const at = finishedMs(c);
    entries.push({ id, goal: false, at });
    const parent = c?.parentId;
    if (parent !== undefined && !(c !== undefined && isArchived(c))) {
      goalFinish.set(parent, Math.max(goalFinish.get(parent) ?? Number.NEGATIVE_INFINITY, at));
    }
  }
  for (const id of goalIds) entries.push({ id, goal: true, at: goalFinish.get(id) ?? Number.NEGATIVE_INFINITY });
  entries.sort((a, b) => {
    if (a.at !== b.at) return b.at - a.at;
    // A goal ties with its own last card: it sits right above it.
    if (a.goal !== b.goal) return a.goal ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return entries.map(({ id, goal }) => ({ id, goal }));
};

/**
 * Where a column draws its drop line while a card is dragged over it: before `entries[i]` (the
 * returned i; `entries.length` is after the last). `index` is the drop slot among the column's
 * cards with the dragged one (`sourceId`) left out; goals take no slot. In Done the line is always
 * at the top: Done orders by finish time, not by drops, and a card moved there has just finished.
 */
export const dropLineBefore = (
  column: BoardColumn,
  entries: readonly DoneEntry[],
  sourceId: string,
  index: number,
): number => {
  if (column === "done") return 0;
  let others = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.goal || e.id === sourceId) continue;
    if (others === index) return i;
    others += 1;
  }
  return entries.length;
};

/**
 * Whether a parent card passes the board's filters: the goal filter keeps only its own goal; the
 * text filter keeps it when its title or one of its subtasks' titles holds the text.
 */
export const parentMatches = (
  goalId: string,
  goalTitle: string,
  childTitles: readonly string[],
  query: string,
  goalFilter: string | null,
): boolean => {
  if (goalFilter !== null && goalFilter !== goalId) return false;
  return matchesFilter(goalTitle, query) || childTitles.some((t) => matchesFilter(t, query));
};

/*
 * UI v2 goal drawer: the header's badge, each card's
 * state at its row's end, and the plan's steps.
 */

/** "1 card needs you", "2 cards need you". */
export const goalNeedsYouText = (n: number): string => `${n} card${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you`;

/** The header's badge: how many cards need the owner when any do, else the goal's derived status. */
export const goalHeaderBadge = (goal: BoardCard): GoalStatusView => {
  const n = goalNeedsYou(goal);
  return n > 0 ? { label: goalNeedsYouText(n), tone: "warning" } : goalStatusView(goal);
};

/** A goal card's state at its row's end: its words and their tone (nothing at rest). */
export interface GoalChildState {
  readonly text: string;
  readonly tone: StatusTone;
}

export const goalChildState = (
  card: Pick<BoardCard, "badge" | "queuePosition" | "liveKind" | "column" | "merge">,
  needsReason: string | null,
): GoalChildState | null => {
  if (needsReason !== null) return { text: needsReason, tone: "warning" };
  if (card.badge !== null) {
    const text = badgeText({ badge: card.badge, queuePosition: card.queuePosition, liveKind: card.liveKind, testing: card.column === "test" });
    return { text, tone: LAMP_TONE[BADGE_LAMP[card.badge]] };
  }
  if (card.merge?.state === "merged") return { text: "Merged", tone: "success" };
  return null;
};

/**
 * Which steps of an applied plan are done: a step is its card (`cardId` on a re-plan, else the
 * applied card at its place when the plan made one card per step) and is done once that card is.
 */
export const planStepsDone = (
  plan: Pick<GoalPlan, "cards" | "appliedCardIds" | "state">,
  card: (id: string) => Pick<BoardCard, "column"> | undefined,
): readonly boolean[] => {
  const aligned = plan.appliedCardIds.length === plan.cards.length;
  return plan.cards.map((step, i) => {
    if (plan.state !== "applied") return false;
    const id = step.cardId ?? (aligned ? plan.appliedCardIds[i] : undefined);
    return id !== undefined && card(id)?.column === "done";
  });
};
