import { BOARD_COLUMNS, type BoardCard, type BoardColumn, type GoalProgress } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";
import type { ColumnLists } from "@/data/board";

/*
 * Goals 2 (2026-12-11): what the board's goal views say, as pure functions. A goal's column,
 * progress and child counts come derived from the server (`goalStatusOf`); these only word them.
 */

const NO_PROGRESS: GoalProgress = { done: 0, total: 0 };

/** A goal's progress: its resolved cards (Done, or archived) of all of them. */
export const goalProgressOf = (goal: BoardCard): GoalProgress => goal.progress ?? NO_PROGRESS;

/** "3/5". */
export const goalProgressText = (p: GoalProgress): string => `${p.done}/${p.total}`;

/** The meter's words for a screen reader: "3 of 5 cards done". */
export const goalProgressValueText = (p: GoalProgress): string =>
  `${p.done} of ${p.total} card${p.total === 1 ? "" : "s"} done`;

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
