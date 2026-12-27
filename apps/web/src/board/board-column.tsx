import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn as BoardColumnId,
  type BoardColumnDef,
  flakyBadgeCopy,
  flakyBadgeTitle,
  resolveCardColumn,
} from "@aftermath/contracts";
import { useDroppable } from "@dnd-kit/react";
import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import {
  useArchivedIds,
  useBoardFlakyTests,
  useBoardReady,
  useBoardSelect,
  useColumnIds,
  useDropIndicator,
  useFollowUpIds,
  useGoalIds,
} from "@/data/board";
import { type DoneEntry, doneColumnOrder, dropLineBefore, goalsInColumn, parentMatches, subtaskTitles } from "./goal-view";
import { ParentCard } from "./parent-card";
import { ArchivedGroup } from "./archived-group";
import { FollowUpsGroup } from "./follow-ups-group";
import { BoardCard } from "./board-card";
import { columnCountText, requestNewCard, shownCount, useBoardFilter, useCardFacets, useGoalFilter } from "./board-ui-store";
import { NewCard } from "./new-card";
import { openBoardSetupSheet } from "./board-sheets";
import { ColumnMachinePicker } from "./column-machine-picker";

/** P7b: a custom column's droppable id (a built-in column's is its stage, as before). */
export const LANE_DROP_PREFIX = "lane:";
export const laneDropId = (lane: BoardColumnDef): string => (lane.id === lane.countsAs ? lane.id : `${LANE_DROP_PREFIX}${lane.id}`);
const NO_IDS: readonly string[] = [];

/** UI 7: each column's icon in its header. */
const COLUMN_ICON: Readonly<Record<BoardColumnId, IconName>> = {
  backlog: "backlog",
  todo: "todo",
  in_progress: "inProgress",
  review: "review",
  test: "test",
  merge: "merge",
  done: "done",
};
/** An empty column says so quietly; In progress says how a card gets there. */
const EMPTY_TEXT = "No cards";
const EMPTY_FILTERED = "No matching cards";
export const BOARD_HINT = "Drag a card here to start an agent";
/** UI 9: the whole board is empty (Backlog says it, with the way to start). */
const BOARD_EMPTY_TITLE = "No cards yet";
const BOARD_EMPTY_ACTION = "New card";
const BOARD_SETUP_ACTION = "Set up board";

/** Below a card's own priority, so a card under the pointer wins over its column. */
const COLUMN_COLLISION_PRIORITY = 1;
const COLUMN_ACCEPT = "card";

/**
 * A column mounts its first cards with the board and the rest in steps, one task each (phase 13
 * perf): mounting a full board (1 000 cards) at once was one long task of 90-110 ms. The first
 * step covers a column's tallest view; a step is small enough to stay well under 50 ms with all
 * seven columns stepping together.
 */
const FIRST_MOUNT = 24;
/** The Done column's order key: each entry is this mark and its id. */
const GOAL_MARK = "g";
const CARD_MARK = "c";
const MOUNT_STEP = 32;

/** How many of a column's cards are mounted: all of them, for good, once the steps caught up. */
function useMountedCount(total: number): number {
  const [mounted, setMounted] = useState(FIRST_MOUNT);
  const complete = mounted === Number.POSITIVE_INFINITY;
  useEffect(() => {
    if (complete) return;
    // An empty column (before the board's first snapshot, too) has nothing to catch up with yet.
    if (total === 0) return;
    if (mounted >= total) {
      setMounted(Number.POSITIVE_INFINITY);
      return;
    }
    const timer = setTimeout(() => setMounted((n) => n + MOUNT_STEP), 0);
    return () => clearTimeout(timer);
  }, [complete, mounted, total]);
  return Math.min(mounted, total);
}

/**
 * P7b custom columns: the ids of `stageIds` that sit in `lane` (each card's `columnId` resolved
 * against the board's columns), as one string so the column re-renders only when they change.
 */
const laneKeyOf = (
  stageIds: readonly string[],
  lanes: readonly BoardColumnDef[],
  lane: BoardColumnDef,
  columnIdOf: (id: string) => string | undefined,
): string => stageIds.filter((id) => resolveCardColumn(lanes, lane.countsAs, columnIdOf(id))?.id === lane.id).join("\n");

/** Where a dragged card would land: a line that takes no space (its margins cancel the gap). */
function DropLine() {
  return <div data-testid="board-drop-indicator" aria-hidden="true" className="board-drop-indicator" />;
}

/**
 * Owner 2026-12-09: the Test column's count of tests that passed only on their retry in the last 7
 * days (the flaky ledger). Nothing when there are none.
 */
function FlakyBadge({ projectId }: { projectId: string }) {
  const count = useBoardFlakyTests(projectId);
  if (count === 0) return null;
  return (
    <Badge data-testid="board-column-flaky" variant="outline" title={flakyBadgeTitle(count)} className="h-5 text-ui-xs text-text-muted">
      {flakyBadgeCopy(count)}
    </Badge>
  );
}

/**
 * One column: its label and count, `+` in Backlog and To Do, and its cards (Backlog: its follow-up
 * and archived cards in their own closed groups at the bottom, left out of the count). It re-renders only
 * when its own id list changes, or when the drop indicator enters, moves in or leaves it; its
 * cards take ids only, so neither re-renders them.
 */
export const BoardColumn = memo(function BoardColumn({
  projectId,
  column,
  lane,
  lanes,
}: {
  projectId: string;
  /** The stage (the built-in column the engine sees). */
  column: BoardColumnId;
  /** P7b: the board column this is, when the board has its own columns (`lanes`); absent: the stage's. */
  lane?: BoardColumnDef;
  lanes?: readonly BoardColumnDef[];
}) {
  const stageIds = useColumnIds(projectId, column);
  const testStageIds = useColumnIds(projectId, "test");
  const stageIndicator = useDropIndicator(projectId, column);
  const testIndicator = useDropIndicator(projectId, "test");
  // P7b: a stage split into several columns shows each its own cards; the stage's first column
  // also takes the cards whose column is gone, its goals, its groups and its `+`.
  const custom = lane !== undefined && lanes !== undefined;
  const firstOfStage = !custom || lanes.find((c) => c.countsAs === column) === lane;
  // Unified Verify: when there is no separate `test` column, the first `review` column (`Verify`)
  // renders cards and goals from both `review` and `test` stages together.
  const unifiedVerify = column === "review" && firstOfStage && (!custom || !lanes.some((c) => c.countsAs === "test"));
  const laneKey = useBoardSelect(
    projectId,
    (lists, card) => (custom ? laneKeyOf(lists[column], lanes, lane, (id) => card(id)?.columnId) : ""),
    custom,
  );
  const reviewIds = useMemo(() => (!custom ? stageIds : laneKey === "" ? NO_IDS : laneKey.split("\n")), [custom, stageIds, laneKey]);
  const ids = useMemo(
    () => (unifiedVerify && testStageIds.length > 0 ? [...reviewIds, ...testStageIds] : reviewIds),
    [unifiedVerify, reviewIds, testStageIds],
  );
  const testIdSet = useMemo(() => (unifiedVerify && testStageIds.length > 0 ? new Set(testStageIds) : null), [unifiedVerify, testStageIds]);
  const ownIndicator =
    stageIndicator === null || !custom
      ? stageIndicator
      : (stageIndicator.columnId ?? resolveCardColumn(lanes, column, undefined)?.id) === lane.id
        ? stageIndicator
        : null;
  const indicator = ownIndicator ?? (unifiedVerify ? testIndicator : null);
  const { ref } = useDroppable({
    id: lane === undefined ? column : laneDropId(lane),
    type: "column",
    accept: COLUMN_ACCEPT,
    collisionPriority: COLUMN_COLLISION_PRIORITY,
  });
  const label = lane?.name ?? BOARD_COLUMN_LABELS[column];
  const headingId = `board-col-${projectId}-${lane?.id ?? column}`;
  // The filter hides cards (each card reads it itself); the column counts the ones that show, live:
  // a card renamed into or out of the filter counts at once.
  const query = useBoardFilter(projectId);
  const goal = useGoalFilter(projectId);
  const facets = useCardFacets(projectId);
  const filterActive = query.trim() !== "" || goal !== null || facets.whose !== "everyone";
  const shown = useBoardSelect(
    projectId,
    (lists, card) =>
      !filterActive
        ? ids.length
        : shownCount(
            [
              ...(custom ? lists[column].filter((id) => resolveCardColumn(lanes, column, card(id)?.columnId)?.id === lane.id) : lists[column]),
              ...(unifiedVerify ? lists.test : []),
            ],
            (id) => card(id)?.title,
            query,
            goal,
            (id) => card(id)?.parentId,
            facets,
            card,
          ),
    filterActive,
  );
  // UI 12: the goals whose derived column is this one, as parent cards above the column's cards
  // (in Done, between them by finish time: see below), left out of its count (a goal is no card of
  // its own column). One string, so the column re-renders only when that set changes.
  const goals = useGoalIds(projectId);
  const hasGoals = firstOfStage && goals.length > 0;
  const parentKey = useBoardSelect(
    projectId,
    (_lists, card) =>
      hasGoals
        ? (unifiedVerify ? [...goalsInColumn(goals, "review", card), ...goalsInColumn(goals, "test", card)] : goalsInColumn(goals, column, card)).join("\n")
        : "",
    hasGoals,
  );
  const parents = useMemo(() => (parentKey === "" ? [] : parentKey.split("\n")), [parentKey]);
  const hasParents = parents.length > 0;
  const parentShown = useBoardSelect(
    projectId,
    (lists, card) =>
      hasParents &&
      parents.some((id) => {
        const g = card(id);
        if (g === undefined) return false;
        // The subtasks' titles count only while a text filter is typed, and only the subtasks the
        // parent card lists (no archived card), so the column and the card agree.
        const childTitles = query.trim() === "" ? [] : subtaskTitles(id, lists, card);
        return parentMatches(id, g.title, childTitles, query, goal);
      }),
    hasParents,
  );
  const anyShown = shown > 0 || parentShown;
  // Owner 2026-12-14: Done is one list, newest finish first, goals between the cards; every other
  // column keeps its goals above its cards, in rank order (Board.dc.html). One string, as above.
  const isDone = column === "done";
  const doneKey = useBoardSelect(
    projectId,
    (lists, card) =>
      isDone
        ? doneColumnOrder(
            // A Done stage split into several columns: each shows only its own cards.
            custom ? lists.done.filter((id) => resolveCardColumn(lanes, "done", card(id)?.columnId)?.id === lane.id) : lists.done,
            parents,
            card,
          )
            .map((e) => `${e.goal ? GOAL_MARK : CARD_MARK}${e.id}`)
            .join("\n")
        : "",
    isDone,
  );
  const entries = useMemo<readonly DoneEntry[]>(
    () =>
      isDone
        ? doneKey === ""
          ? []
          : doneKey.split("\n").map((k) => ({ id: k.slice(1), goal: k.startsWith(GOAL_MARK) }))
        : [...parents.map((id) => ({ id, goal: true })), ...ids.map((id) => ({ id, goal: false }))],
    [isDone, doneKey, parents, ids],
  );
  // The indicator's index counts the stage's cards (the dragged one left out); a split stage's
  // column counts its own cards before that place. In unified Verify, a drop into the `test`
  // sub-stage offsets past the `review` cards shown above it.
  const laneIndex = useMemo(() => {
    if (indicator === null) return -1;
    if (unifiedVerify && indicator.column === "test") {
      return reviewIds.filter((id) => id !== indicator.cardId).length + indicator.index;
    }
    if (!custom) return indicator.index;
    return stageIds
      .filter((id) => id !== indicator.cardId)
      .slice(0, indicator.index)
      .filter((id) => reviewIds.includes(id)).length;
  }, [indicator, unifiedVerify, custom, stageIds, reviewIds]);
  const mounted = useMountedCount(entries.length);
  // UI 9: the whole board is empty (loaded, no card or goal anywhere): Backlog shows the empty board.
  const loaded = useBoardReady(projectId);
  const parked = useArchivedIds(projectId).length + useFollowUpIds(projectId).length;
  const checkEmpty = column === "backlog" && firstOfStage && loaded && parked === 0 && goals.length === 0;
  const noCards = useBoardSelect(projectId, (lists) => checkEmpty && BOARD_COLUMNS.every((c) => lists[c].length === 0), checkEmpty);
  const boardEmpty = checkEmpty && noCards;
  // The indicator's index counts the cards with the dragged one left out; in Done the line is at the top.
  const lineAt = indicator === null ? -1 : dropLineBefore(column, entries, indicator.cardId, laneIndex);
  const rendered = mounted < entries.length ? entries.slice(0, mounted) : entries;
  return (
    <section
      data-testid="board-column"
      data-column={column}
      data-column-id={lane?.id}
      data-drop-target={indicator !== null ? "true" : undefined}
      aria-labelledby={headingId}
      className="board-column group/col flex max-h-full min-h-0 flex-1 basis-0 flex-col gap-2"
    >
      {/* UI v3 (`.s3-colh`): the stage's icon, the name and count, `+` at the end. 30 px; an open
          new-card form wraps onto its own line below it, in flow, so it pushes the cards down
          instead of covering them (audit m09, axe target-size). */}
      <header data-testid="board-column-header" className="board-column-header relative z-10 flex shrink-0 flex-wrap items-center gap-x-1.5 bg-bg pr-1 pl-1.5">
        <span className="flex h-7.5 min-w-0 items-center gap-1.5">
          <Icon name={COLUMN_ICON[column]} size="sm" className="shrink-0 text-s3-muted" aria-hidden="true" />
          <h3 id={headingId} className="truncate text-ui-sm font-semibold text-text">
            {label}
          </h3>
          <span
            data-testid="board-column-count"
            data-shown={shown === ids.length ? undefined : shown}
            title={shown === ids.length ? undefined : `${shown} of ${ids.length} match the filter`}
            className="text-ui-sm font-medium text-s3-muted tabular-nums"
          >
            {columnCountText(shown, ids.length)}
          </span>
        </span>
        {(column === "test" || unifiedVerify) && firstOfStage ? <FlakyBadge projectId={projectId} /> : null}
        <ColumnMachinePicker projectId={projectId} stage={column} columnId={lane?.id ?? column} variant="header" />
        {(column === "backlog" || column === "todo") && firstOfStage ? (
          <NewCard projectId={projectId} column={column} label={label} />
        ) : null}
      </header>
      <div
        ref={ref}
        data-testid="board-column-body"
        className="flex min-h-16 flex-1 flex-col gap-3 overflow-y-auto px-0.5 pb-3"
      >
        {boardEmpty && indicator === null ? (
          // UI 9 / UI v3: a board with no card at all says so once, in its first column, with the way to start.
          <EmptyState
            data-testid="board-empty"
            icon="board"
            tile
            className="gap-3.5 px-2 py-8"
            title={BOARD_EMPTY_TITLE}
            action={
              <span className="flex flex-col items-center gap-1">
                <Button data-testid="board-empty-new-card" variant="primary" size="sm" onClick={() => requestNewCard(projectId, "backlog")}>
                  <Icon name="add" size="sm" />
                  {BOARD_EMPTY_ACTION}
                </Button>
                <Button data-testid="board-empty-setup" variant="quiet" size="row" onClick={() => openBoardSetupSheet(projectId)}>
                  {BOARD_SETUP_ACTION}
                </Button>
              </span>
            }
          />
        ) : !anyShown && indicator === null ? (
          <div
            data-testid="board-column-empty"
            className="flex min-h-16 items-center justify-center px-3 text-center text-ui-xs text-s3-muted"
          >
            {ids.length > 0 ? (
              EMPTY_FILTERED
            ) : column === "in_progress" && firstOfStage ? (
              <span data-testid="board-hint">{BOARD_HINT}</span>
            ) : (
              EMPTY_TEXT
            )}
          </div>
        ) : null}
        {rendered.map(({ id, goal: isGoal }, i) => (
          <Fragment key={id}>
            {i === lineAt ? <DropLine /> : null}
            {isGoal ? (
              <ParentCard projectId={projectId} goalId={id} />
            ) : (
              <BoardCard projectId={projectId} id={id} column={testIdSet?.has(id) ? "test" : column} />
            )}
          </Fragment>
        ))}
        {lineAt >= rendered.length ? <DropLine /> : null}
      </div>
      {column === "backlog" && firstOfStage ? <FollowUpsGroup projectId={projectId} /> : null}
      {column === "backlog" && firstOfStage ? <ArchivedGroup projectId={projectId} /> : null}
    </section>
  );
});
