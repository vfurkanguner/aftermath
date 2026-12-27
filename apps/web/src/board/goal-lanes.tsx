import { BOARD_COLUMN_LABELS, BOARD_COLUMNS, BOARD_DISPLAY_COLUMNS, type BoardColumn } from "@aftermath/contracts";
import { useDroppable } from "@dnd-kit/react";
import { Fragment, memo, useMemo } from "react";
import { HUE_TEXT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { StatusDot } from "@/components/ui/status";
import { isActiveGoal, useBoardCard, useBoardSelect, useColumnIds, useDropIndicator, useGoalIds } from "@/data/board";
import { cn } from "@/lib/utils";
import { BoardCard } from "./board-card";
import { useBoardActions } from "./board-context";
import { COLUMN_ICON } from "./card-drawer/drawer-header";
import { columnCountText, shownCount, toggleLane, useBoardFilter, useCardFacets, useCollapsedLanes, useGoalFilter } from "./board-ui-store";
import { NewCard } from "./new-card";
import {
  goalHue,
  goalNeedsYou,
  goalProgressOf,
  goalProgressText,
  goalProgressValueText,
  isDoneGoal,
  laneLists,
  shownLaneOf,
  NO_GOAL_LABEL,
  NO_GOAL_LANE,
} from "./goal-view";

/*
 * Goals 2 (2026-12-11): "Group by goal". The same columns, cut into horizontal swimlanes: one per
 * goal (active goals first, then done ones) and "No goal" last. A lane's header says its goal's
 * progress and opens the goal; a lane folds away. Cards are the board's own (drag, menu, drawer):
 * a drag changes a card's column, never its goal, so the drop line shows in the card's own lane.
 */

/** A lane cell's droppable id: its column and lane (`column@lane`; the "No goal" lane is empty). */
export const laneCellId = (column: BoardColumn, laneId: string): string => `${column}@${laneId}`;

/** The column of a lane cell's droppable id, or null for any other id. */
export const laneCellColumn = (id: string): BoardColumn | null => {
  const at = id.indexOf("@");
  if (at < 0) return null;
  const column = id.slice(0, at);
  return (BOARD_COLUMNS as readonly string[]).includes(column) ? (column as BoardColumn) : null;
};

/** The lane of a lane cell's droppable id, or null for any other id. */
export const laneCellLane = (id: string): string | null => (laneCellColumn(id) === null ? null : id.slice(id.indexOf("@") + 1));

/**
 * Goals 2 follow-up: whether a drag target belongs to another lane than the dragged card's. A drag
 * never changes a card's goal, so such a target is refused (the drop goes back to the card's own place): else the
 * card would land in that column of its own lane, away from the pointer, with nothing to say why.
 * `targetLane`: the target card's lane when the target is a card shown in the lanes.
 */
export const crossesLane = (targetId: string, draggedLane: string, targetLane: string | null): boolean => {
  const cellLane = laneCellLane(targetId);
  const lane = cellLane ?? targetLane;
  return lane !== null && lane !== draggedLane;
};

/** Below a card's own priority, as a column's, so a card under the pointer wins. */
const CELL_COLLISION_PRIORITY = 1;

/** Where a dragged card would land in this lane: before the first of its cards at or past the drop index. */
const LaneCell = memo(function LaneCell({
  projectId,
  laneId,
  column,
  ids,
  testIds,
}: {
  projectId: string;
  laneId: string;
  column: BoardColumn;
  ids: readonly string[];
  /** Unified Verify cell: cards whose underlying engine stage is `test` (shown after `review`). */
  testIds?: readonly string[];
}) {
  const { ref } = useDroppable({ id: laneCellId(column, laneId), type: "column", accept: "card", collisionPriority: CELL_COLLISION_PRIORITY });
  const stageIndicator = useDropIndicator(projectId, column);
  const testIndicator = useDropIndicator(projectId, "test");
  const unifiedVerify = column === "review" && testIds !== undefined;
  const indicator = stageIndicator ?? (unifiedVerify ? testIndicator : null);
  const dragged = useBoardCard(projectId, indicator?.cardId ?? "");
  // The dragged card's shown lane: its goal's while that goal is active, else "No goal" (as `laneLists`).
  const draggedGoal = useBoardCard(projectId, dragged?.parentId ?? "");
  const draggedLane = dragged === undefined ? null : shownLaneOf(dragged, () => draggedGoal !== undefined && isActiveGoal(draggedGoal));
  const columnIds = useColumnIds(projectId, column);
  const testColumnIds = useColumnIds(projectId, "test");
  const allIds = useMemo(() => (unifiedVerify && testIds.length > 0 ? [...ids, ...testIds] : ids), [unifiedVerify, ids, testIds]);
  const testIdSet = useMemo(() => (unifiedVerify && testIds.length > 0 ? new Set(testIds) : null), [unifiedVerify, testIds]);
  // The drop index counts the whole column with the dragged card left out; the line shows only in
  // the dragged card's own lane (a drag never changes a card's goal).
  const lineAt = useMemo(() => {
    if (indicator === null || draggedLane !== laneId) return null;
    if (unifiedVerify && indicator.column === "test") {
      const others = testColumnIds.filter((id) => id !== indicator.cardId);
      const before = testIds.find((id) => id !== indicator.cardId && others.indexOf(id) >= indicator.index);
      return before ?? "end";
    }
    const others = columnIds.filter((id) => id !== indicator.cardId);
    const before = ids.find((id) => id !== indicator.cardId && others.indexOf(id) >= indicator.index);
    return before ?? (unifiedVerify && testIds.length > 0 ? testIds[0]! : "end");
  }, [indicator, draggedLane, laneId, unifiedVerify, columnIds, testColumnIds, ids, testIds]);
  return (
    <div
      ref={ref}
      data-testid="lane-cell"
      data-column={column}
      data-drop-id={laneCellId(column, laneId)}
      data-drop-target={lineAt !== null ? "true" : undefined}
      className="board-lane-cell flex min-h-12 flex-1 basis-0 flex-col gap-3 rounded-card bg-s3-fill p-2"
    >
      {allIds.map((id) => (
        <Fragment key={id}>
          {lineAt === id ? <div data-testid="board-drop-indicator" aria-hidden="true" className="board-drop-indicator" /> : null}
          <BoardCard projectId={projectId} id={id} column={testIdSet?.has(id) ? "test" : column} inLane />
        </Fragment>
      ))}
      {lineAt === "end" ? <div data-testid="board-drop-indicator" aria-hidden="true" className="board-drop-indicator" /> : null}
    </div>
  );
});

/** A goal lane's header: fold, the goal (opens it), its progress and its needs-you dot. */
function GoalLaneTitle({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  const actions = useBoardActions();
  if (goal === undefined) return null;
  const progress = goalProgressOf(goal);
  const needsYou = goalNeedsYou(goal);
  return (
    <>
      <button
        type="button"
        data-testid="lane-open-goal"
        onClick={() => actions.openDrawer(goalId)}
        className="flex h-7 min-w-0 items-center gap-2 rounded-md px-1.5 text-ui-sm font-medium text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name="goal" size="sm" weight="fill" data-hue={goalHue(goalId)} className={cn("shrink-0", HUE_TEXT[goalHue(goalId)])} aria-hidden="true" />
        <span data-testid="lane-title" className="min-w-0 truncate">
          {goal.title}
        </span>
      </button>
      <Meter
        value={progress.done}
        max={Math.max(progress.total, 1)}
        tone={progress.total > 0 && progress.done === progress.total ? "success" : "info"}
        aria-label={`Progress of ${goal.title}`}
        valueText={goalProgressValueText(progress)}
        className="w-16 shrink-0"
      />
      <span data-testid="lane-progress" className="shrink-0 text-ui-xs text-text-muted tabular-nums">
        {goalProgressText(progress)}
      </span>
      {needsYou > 0 ? (
        <StatusDot data-testid="lane-needs-you" tone="warning" label={`${needsYou} need${needsYou === 1 ? "s" : ""} you`} />
      ) : null}
    </>
  );
}

const Lane = memo(function Lane({
  projectId,
  laneId,
  lists,
  collapsed,
}: {
  projectId: string;
  laneId: string;
  lists: Readonly<Record<BoardColumn, readonly string[]>>;
  collapsed: boolean;
}) {
  const count = BOARD_COLUMNS.reduce((n, c) => n + lists[c].length, 0);
  // As the columns count: `shown/total` while the toolbar's filter (or the goal filter, as a
  // column passes it) hides some of the lane's cards.
  const query = useBoardFilter(projectId);
  const goalFilter = useGoalFilter(projectId);
  const facets = useCardFacets(projectId);
  const shown = useBoardSelect(projectId, (_lists, card) =>
    BOARD_COLUMNS.reduce(
      (n, c) => n + shownCount(lists[c], (id) => card(id)?.title, query, goalFilter, (id) => card(id)?.parentId, facets, card),
      0,
    ),
  );
  const goal = useBoardCard(projectId, laneId);
  const name = laneId === NO_GOAL_LANE ? NO_GOAL_LABEL : (goal?.title ?? "");
  const bodyId = `lane-${projectId}-${laneId === NO_GOAL_LANE ? "none" : laneId}`;
  return (
    <section
      data-testid="board-lane"
      data-lane={laneId === NO_GOAL_LANE ? "none" : laneId}
      data-collapsed={collapsed ? "true" : undefined}
      aria-label={name}
      className="flex flex-col gap-1.5"
    >
      <header className="sticky left-0 flex h-8 w-fit max-w-full min-w-0 items-center gap-2">
        <button
          type="button"
          data-testid="lane-toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-label={`${collapsed ? "Show" : "Hide"} the cards of “${name}”`}
          onClick={() => toggleLane(projectId, laneId)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Icon name={collapsed ? "chevronRight" : "chevronDown"} size="sm" aria-hidden="true" />
        </button>
        {laneId === NO_GOAL_LANE ? (
          <span data-testid="lane-title" className="text-ui-sm font-medium text-text-muted">
            {NO_GOAL_LABEL}
          </span>
        ) : (
          <GoalLaneTitle projectId={projectId} goalId={laneId} />
        )}
        <span
          data-testid="lane-count"
          data-shown={shown === count ? undefined : shown}
          title={shown === count ? undefined : `${shown} of ${count} match the filter`}
          className="text-ui-sm font-medium text-s3-muted tabular-nums">
          {columnCountText(shown, count)}
        </span>
      </header>
      {collapsed ? null : (
        <div id={bodyId} className="flex items-stretch gap-3">
          {BOARD_DISPLAY_COLUMNS.map((column) => (
            <LaneCell
              key={column}
              projectId={projectId}
              laneId={laneId}
              column={column}
              ids={lists[column]}
              testIds={column === "review" ? lists.test : undefined}
            />
          ))}
        </div>
      )}
    </section>
  );
});

/**
 * The columns' names once, above the lanes, so each lane needs no header of its own. Backlog and
 * To do keep their `+` form here, so the toolbar's New card and the goal drawer's "Add card to this
 * goal" open it in this view too (the new card shows in its goal's lane).
 */
function LaneColumnHeads({ projectId }: { projectId: string }) {
  return (
    <div className="sticky top-0 z-10 flex gap-3 bg-bg pb-1">
      {BOARD_DISPLAY_COLUMNS.map((column) => (
        <div
          key={column}
          data-testid="lane-column-head"
          data-column={column}
          className="board-lane-cell flex min-h-8 flex-1 basis-0 flex-wrap items-center gap-x-2 px-3 text-ui-sm font-medium text-text"
        >
          <span className="flex h-8 min-w-0 items-center gap-2">
            <Icon name={COLUMN_ICON[column]} size="sm" className="text-text-muted" aria-hidden="true" />
            <span className="truncate">{BOARD_COLUMN_LABELS[column]}</span>
          </span>
          {column === "backlog" || column === "todo" ? (
            <NewCard projectId={projectId} column={column} label={BOARD_COLUMN_LABELS[column]} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Group by goal (`board-lanes`): the lanes in one scroll box, both ways. */
export function GoalLanes({ projectId }: { projectId: string }) {
  const goals = useGoalIds(projectId);
  const filter = useGoalFilter(projectId);
  const collapsed = useCollapsedLanes(projectId);
  // The goals in lane order (active, then done) and every card's lane, as one string: the lanes
  // re-render only when a card changes lane or column, or a goal turns done.
  const key = useBoardSelect(projectId, (shown, card) => {
    const active = goals.filter((id) => {
      const g = card(id);
      return g !== undefined && !isDoneGoal(g);
    });
    const done = goals.filter((id) => !active.includes(id));
    const order = [...active, ...done];
    const lanes = laneLists(order, shown, card);
    return JSON.stringify([...lanes.entries()]);
  });
  const lanes = useMemo(() => JSON.parse(key) as [string, Record<BoardColumn, string[]>][], [key]);
  // With the strip's goal filter on, only that goal's lane shows.
  const shownLanes = filter === null ? lanes : lanes.filter(([id]) => id === filter);
  return (
    <div
      data-testid="board-lanes"
      className="board-columns flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-4 pt-3.5 pb-4"
    >
      <LaneColumnHeads projectId={projectId} />
      {shownLanes.map(([laneId, lists]) => (
        <Lane key={laneId === NO_GOAL_LANE ? "none" : laneId} projectId={projectId} laneId={laneId} lists={lists} collapsed={collapsed.has(laneId)} />
      ))}
    </div>
  );
}
