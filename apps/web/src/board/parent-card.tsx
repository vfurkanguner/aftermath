import { BOARD_COLUMN_LABELS, needsYouOf, priorityOf } from "@aftermath/contracts";
import { memo, useId, useMemo, useState } from "react";
import { HUE_TEXT, HUE_TINT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { StatusDot } from "@/components/ui/status";
import { useBoardAutoRounds, useBoardCard, useBoardSelect, useGoalChildIds } from "@/data/board";
import { cn } from "@/lib/utils";
import { badgeText } from "./badge-view";
import { useBoardActions } from "./board-context";
import { useBoardFilter, useGoalFilter } from "./board-ui-store";
import { COLUMN_ICON } from "./card-drawer/drawer-header";
import { PRIORITY_ICON, priorityTitle, showsPriority, TYPE_ICON, typeTitle } from "./card-drawer/fields-view";
import {
  COLUMN_HUE,
  FEWER_SUBTASKS,
  goalHue,
  goalNeedsYou,
  goalProgressOf,
  goalProgressText,
  goalProgressValueText,
  moreSubtasksText,
  parentMatches,
  subtaskIds,
  visibleSubtasks,
} from "./goal-view";

/*
 * UI 12 (owner 2026-12-12): a goal on the board as a parent card, at the top of its derived
 * column. Its header is tinted in the goal's own hue (`goalHue`, which its child cards reuse on
 * their goal chip) with the goal icon, its title and progress; under it, its subtasks: each with
 * its column's icon in that column's hue, its title, its priority and type marks. Long lists fold
 * to the first few behind "+N more". The header opens the goal, a subtask opens that card.
 *
 * A goal's column follows its cards, so a parent card is not draggable and takes no drop: it sits
 * above the column's sortable cards and is left out of the column's count.
 */

const COPY = {
  open: (title: string) => `Open goal: ${title}`,
  subtasks: (title: string) => `Cards of “${title}”`,
  needsYou: (n: number) => `${n} card${n === 1 ? "" : "s"} of this goal need${n === 1 ? "s" : ""} you`,
  noCards: "No cards yet",
} as const;

const ROW_CLASS =
  "flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-ui-xs outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50";

const SubtaskRow = memo(function SubtaskRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const autoRounds = useBoardAutoRounds(projectId);
  const actions = useBoardActions();
  if (card === undefined) return null;
  const needs = needsYouOf(card, autoRounds);
  const priority = priorityOf(card);
  const column = BOARD_COLUMN_LABELS[card.column];
  const state =
    needs !== null
      ? needs.reason
      : card.badge !== null
        ? badgeText({ badge: card.badge, queuePosition: card.queuePosition, liveKind: card.liveKind, testing: card.column === "test" })
        : null;
  return (
    <li>
      <button
        type="button"
        data-testid="parent-subtask"
        data-card-id={cardId}
        data-column={card.column}
        data-needs-you={needs !== null ? "true" : undefined}
        title={[card.title, column, state].filter((x) => x !== null).join(" · ")}
        onClick={() => actions.openDrawer(cardId)}
        className={ROW_CLASS}
      >
        {needs !== null ? (
          <Icon name="error" size="sm" data-testid="parent-subtask-state" className="shrink-0 text-status-warning" aria-hidden="true" />
        ) : (
          <Icon
            name={COLUMN_ICON[card.column]}
            size="sm"
            data-testid="parent-subtask-state"
            data-hue={COLUMN_HUE[card.column]}
            className={cn("shrink-0", HUE_TEXT[COLUMN_HUE[card.column]])}
            aria-hidden="true"
          />
        )}
        <span className="sr-only">{`${column}${state !== null ? `, ${state}` : ""}: `}</span>
        <span
          data-testid="parent-subtask-title"
          className={cn("min-w-0 flex-1 truncate", card.column === "done" ? "text-text-muted line-through" : "text-text")}
        >
          {card.title}
        </span>
        {showsPriority(priority, card.agedPriority) ? (
          <span
            data-testid="parent-subtask-priority"
            data-priority={priority}
            role="img"
            aria-label={priorityTitle(priority, card.agedPriority)}
            className={cn("inline-flex shrink-0 text-text-muted", priority === "urgent" && "text-status-danger", priority === "high" && "text-text")}
          >
            <Icon name={PRIORITY_ICON[card.agedPriority ?? priority]} size="auto" className="size-3.5" aria-hidden="true" />
          </span>
        ) : null}
        {card.type !== undefined ? (
          <span
            data-testid="parent-subtask-type"
            data-type={card.type}
            role="img"
            aria-label={typeTitle(card.type)}
            className={cn("inline-flex shrink-0 text-text-muted", card.type === "bug" && "text-status-danger")}
          >
            <Icon name={TYPE_ICON[card.type]} size="auto" className="size-3.5" aria-hidden="true" />
          </span>
        ) : null}
      </button>
    </li>
  );
});

/**
 * A child card's link to its goal (the card drawer's status line, `drawer-goal-link`): the goal's
 * icon and title in its hue; a click opens the goal.
 */
export function GoalLink({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  const actions = useBoardActions();
  if (goal === undefined) return null;
  const hue = goalHue(goalId);
  return (
    <button
      type="button"
      data-testid="drawer-goal-link"
      data-goal-id={goalId}
      data-hue={hue}
      title={COPY.open(goal.title)}
      onClick={() => actions.openDrawer(goalId)}
      className={cn(
        "inline-flex h-6 max-w-56 min-w-0 items-center gap-1.5 rounded-full px-2.5 text-ui-sm font-medium outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50",
        HUE_TINT[hue],
        HUE_TEXT[hue],
      )}
    >
      <Icon name="goal" size="sm" weight="fill" className="shrink-0" aria-hidden="true" />
      <span className="sr-only">Goal: </span>
      <span className="min-w-0 truncate">{goal.title}</span>
    </button>
  );
}

/** One goal's parent card (`board-parent-card`); hidden while the board's filters leave it out. */
export const ParentCard = memo(function ParentCard({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  const actions = useBoardActions();
  const childIds = useGoalChildIds(projectId, goalId);
  const query = useBoardFilter(projectId);
  const goalFilter = useGoalFilter(projectId);
  // The listed subtasks (not archived) as one string, so the card re-renders only when they change.
  const listKey = useBoardSelect(projectId, (_shown, card) => subtaskIds(childIds, card).join("\n"));
  const subtasks = useMemo(() => (listKey === "" ? [] : listKey.split("\n")), [listKey]);
  const matches = useBoardSelect(projectId, (_shown, card) =>
    parentMatches(
      goalId,
      card(goalId)?.title ?? "",
      subtasks.map((id) => card(id)?.title ?? ""),
      query,
      goalFilter,
    ),
  );
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (goal === undefined) return null;
  const hue = goalHue(goalId);
  const progress = goalProgressOf(goal);
  const needsYou = goalNeedsYou(goal);
  const { shown, more } = visibleSubtasks(subtasks, expanded);
  return (
    <article
      data-testid="board-parent-card"
      data-goal-id={goalId}
      data-hue={hue}
      data-column={goal.column}
      data-filtered-out={matches ? undefined : "true"}
      aria-label={goal.title}
      hidden={!matches}
      className="board-parent-card overflow-hidden rounded-lg border border-border bg-surface"
    >
      {/* The tinted head: the goal's button (icon and title), then its progress outside the button
          (a meter inside a button is a nested target, as the goal lanes keep theirs apart). */}
      <div data-testid="parent-card-head" className={cn("flex min-w-0 flex-col gap-1 px-1.5 pt-1.5 pb-2", HUE_TINT[hue])}>
        <button
          type="button"
          data-testid="parent-card-open"
          title={COPY.open(goal.title)}
          onClick={() => actions.openDrawer(goalId)}
          className="group/head flex min-h-8 w-full min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Icon name="goal" size="sm" weight="fill" data-testid="parent-card-icon" className={cn("mt-0.5 shrink-0", HUE_TEXT[hue])} aria-hidden="true" />
          <span className="sr-only">Goal: </span>
          <span data-testid="parent-card-title" className="board-card-title min-w-0 flex-1 text-ui-base font-medium text-text underline-offset-2 group-hover/head:underline">
            {goal.title}
          </span>
        </button>
        <div className="flex w-full min-w-0 items-center gap-2 px-1.5">
          <Meter
            value={progress.done}
            max={Math.max(progress.total, 1)}
            tone={progress.total > 0 && progress.done === progress.total ? "success" : "info"}
            aria-label={`Progress of ${goal.title}`}
            valueText={goalProgressValueText(progress)}
            className="min-w-0 flex-1"
          />
          <span data-testid="parent-card-progress" className="shrink-0 text-ui-xs text-text-muted tabular-nums">
            {goalProgressText(progress)}
          </span>
          {needsYou > 0 ? (
            <StatusDot data-testid="parent-card-needs-you" data-count={needsYou} tone="warning" label={COPY.needsYou(needsYou)} />
          ) : null}
        </div>
      </div>
      {subtasks.length === 0 ? (
        <div data-testid="parent-subtasks-empty" className="px-3 py-2 text-ui-xs text-text-muted">
          {COPY.noCards}
        </div>
      ) : (
        <div className="px-1.5 py-1.5">
          <ul id={listId} data-testid="parent-subtasks" data-count={subtasks.length} aria-label={COPY.subtasks(goal.title)} className="flex flex-col">
            {shown.map((id) => (
              <SubtaskRow key={id} projectId={projectId} cardId={id} />
            ))}
          </ul>
          {more > 0 || expanded ? (
            <button
              type="button"
              data-testid="parent-subtasks-more"
              data-more={more}
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => setExpanded((x) => !x)}
              className={cn(ROW_CLASS, "text-text-muted hover:text-text")}
            >
              <Icon name={expanded ? "chevronUp" : "chevronDown"} size="sm" className="shrink-0" aria-hidden="true" />
              {expanded ? FEWER_SUBTASKS : moreSubtasksText(more)}
            </button>
          ) : null}
        </div>
      )}
    </article>
  );
});
