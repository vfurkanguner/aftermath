import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn as BoardColumnId,
  flakyBadgeCopy,
  flakyBadgeTitle,
} from "@aftermath/contracts";
import { useDroppable } from "@dnd-kit/react";
import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import {
  useArchivedIds,
  useBoard,
  useBoardFlakyTests,
  useBoardSelect,
  useColumnIds,
  useDropIndicator,
  useFollowUpIds,
  useGoalIds,
} from "@/data/board";
import { type DoneEntry, doneColumnOrder, goalsInColumn, parentMatches, subtaskTitles } from "./goal-view";
import { ParentCard } from "./parent-card";
import { ArchivedGroup } from "./archived-group";
import { FollowUpsGroup } from "./follow-ups-group";
import { BoardCard } from "./board-card";
import { columnCountText, requestNewCard, shownCount, useBoardFilter, useCardFacets, useGoalFilter } from "./board-ui-store";
import { NewCard } from "./new-card";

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
const BOARD_EMPTY_LINE = "Add a card for the first task.";
const BOARD_EMPTY_ACTION = "New card";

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
}: {
  projectId: string;
  column: BoardColumnId;
}) {
  const ids = useColumnIds(projectId, column);
  const indicator = useDropIndicator(projectId, column);
  const { ref } = useDroppable({
    id: column,
    type: "column",
    accept: COLUMN_ACCEPT,
    collisionPriority: COLUMN_COLLISION_PRIORITY,
  });
  const label = BOARD_COLUMN_LABELS[column];
  const headingId = `board-col-${projectId}-${column}`;
  // The filter hides cards (each card reads it itself); the column counts the ones that show, live:
  // a card renamed into or out of the filter counts at once.
  const query = useBoardFilter(projectId);
  const goal = useGoalFilter(projectId);
  const facets = useCardFacets(projectId);
  const shown = useBoardSelect(projectId, (lists, card) =>
    shownCount(lists[column], (id) => card(id)?.title, query, goal, (id) => card(id)?.parentId, facets, card),
  );
  // UI 12: the goals whose derived column is this one, as parent cards above the column's cards
  // (in Done, between them by finish time: see below), left out of its count (a goal is no card of
  // its own column). One string, so the column re-renders only when that set changes.
  const goals = useGoalIds(projectId);
  const parentKey = useBoardSelect(projectId, (_lists, card) => goalsInColumn(goals, column, card).join("\n"));
  const parents = useMemo(() => (parentKey === "" ? [] : parentKey.split("\n")), [parentKey]);
  const parentShown = useBoardSelect(projectId, (lists, card) =>
    parents.some((id) => {
      const g = card(id);
      if (g === undefined) return false;
      // The subtasks' titles count only while a text filter is typed, and only the subtasks the
      // parent card lists (no archived card), so the column and the card agree.
      const childTitles = query.trim() === "" ? [] : subtaskTitles(id, lists, card);
      return parentMatches(id, g.title, childTitles, query, goal);
    }),
  );
  const anyShown = shown > 0 || parentShown;
  // Owner 2026-12-14: Done is one list, newest finish first, goals between the cards; every other
  // column keeps its goals above its cards, in rank order (Board.dc.html). One string, as above.
  const doneKey = useBoardSelect(projectId, (lists, card) =>
    column === "done"
      ? doneColumnOrder(lists.done, parents, card)
          .map((e) => `${e.goal ? GOAL_MARK : CARD_MARK}${e.id}`)
          .join("\n")
      : "",
  );
  const entries = useMemo<readonly DoneEntry[]>(
    () =>
      column === "done"
        ? doneKey === ""
          ? []
          : doneKey.split("\n").map((k) => ({ id: k.slice(1), goal: k.startsWith(GOAL_MARK) }))
        : [...parents.map((id) => ({ id, goal: true })), ...ids.map((id) => ({ id, goal: false }))],
    [column, doneKey, parents, ids],
  );
  const mounted = useMountedCount(entries.length);
  // UI 9: the whole board is empty (loaded, no card or goal anywhere): Backlog shows the empty board.
  const loaded = useBoard(projectId, false).state === "ready";
  const noCards = useBoardSelect(projectId, (lists) => BOARD_COLUMNS.every((c) => lists[c].length === 0));
  const parked = useArchivedIds(projectId).length + useFollowUpIds(projectId).length;
  const boardEmpty = column === "backlog" && loaded && noCards && parked === 0 && goals.length === 0;
  // The indicator's index counts the cards with the dragged one left out.
  let others = 0;
  let lineShown = false;
  return (
    <section
      data-testid="board-column"
      data-column={column}
      data-drop-target={indicator !== null ? "true" : undefined}
      aria-labelledby={headingId}
      className="board-column flex max-h-full min-h-0 flex-1 basis-0 flex-col rounded-xl bg-sidebar"
    >
      {/* The label row is 40 px; an open new-card form wraps onto its own line below it, in flow, so
          it pushes the cards down instead of covering them (audit m09, axe target-size). */}
      <header data-testid="board-column-header" className="board-column-header relative z-10 flex shrink-0 flex-wrap items-center gap-x-2 px-3">
        <span className="flex h-10 min-w-0 items-center gap-2">
          <Icon name={COLUMN_ICON[column]} size="sm" className="text-text-muted" aria-hidden="true" />
          <h3 id={headingId} className="truncate text-ui-sm font-medium text-text">
            {label}
          </h3>
          <span
            data-testid="board-column-count"
            data-shown={shown === ids.length ? undefined : shown}
            title={shown === ids.length ? undefined : `${shown} of ${ids.length} match the filter`}
            className="min-w-5 rounded-full bg-surface-2 px-1.5 text-center text-ui-xs text-text-muted tabular-nums"
          >
            {columnCountText(shown, ids.length)}
          </span>
        </span>
        {column === "test" ? <FlakyBadge projectId={projectId} /> : null}
        {column === "backlog" || column === "todo" ? (
          <NewCard projectId={projectId} column={column} label={label} />
        ) : null}
      </header>
      <div
        ref={ref}
        data-testid="board-column-body"
        className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2"
      >
        {boardEmpty && indicator === null ? (
          // UI 9: a board with no card at all says so once, in its first column, with the way to start.
          <EmptyState
            data-testid="board-empty"
            illustration="emptyBoard"
            illustrationSize="sm"
            className="px-2 py-6"
            title={BOARD_EMPTY_TITLE}
            description={BOARD_EMPTY_LINE}
            action={
              <Button data-testid="board-empty-new-card" variant="secondary" size="sm" onClick={() => requestNewCard(projectId, "backlog")}>
                <Icon name="add" size="sm" />
                {BOARD_EMPTY_ACTION}
              </Button>
            }
          />
        ) : !anyShown && indicator === null ? (
          <div
            data-testid="board-column-empty"
            className="flex min-h-16 items-center justify-center rounded-lg px-3 text-center text-ui-xs text-text-muted"
          >
            {ids.length > 0 ? (
              EMPTY_FILTERED
            ) : column === "in_progress" ? (
              <span data-testid="board-hint">{BOARD_HINT}</span>
            ) : (
              EMPTY_TEXT
            )}
          </div>
        ) : null}
        {(mounted < entries.length ? entries.slice(0, mounted) : entries).map(({ id, goal: isGoal }) => {
          if (isGoal) return <ParentCard key={id} projectId={projectId} goalId={id} />;
          const isSource = indicator !== null && id === indicator.cardId;
          const line = indicator !== null && !lineShown && !isSource && others === indicator.index;
          if (line) lineShown = true;
          if (!isSource) others += 1;
          return (
            <Fragment key={id}>
              {line ? <DropLine /> : null}
              <BoardCard projectId={projectId} id={id} column={column} />
            </Fragment>
          );
        })}
        {indicator !== null && !lineShown ? <DropLine /> : null}
      </div>
      {column === "backlog" ? <FollowUpsGroup projectId={projectId} /> : null}
      {column === "backlog" ? <ArchivedGroup projectId={projectId} /> : null}
    </section>
  );
});
