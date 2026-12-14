import { BOARD_COLUMN_LABELS, needsYouOf } from "@aftermath/contracts";
import { memo, useId, useMemo, useState } from "react";
import { HUE_SOLID, HUE_TEXT, HUE_TINT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { StatusBadge } from "@/components/ui/status";
import { useBoardAutoRounds, useBoardCard, useBoardSelect, useGoalChildIds } from "@/data/board";
import { cn } from "@/lib/utils";
import { BrandLogo } from "@/components/brand-logo";
import { agentLogoId } from "@/components/agent-logo";
import { badgeText } from "./badge-view";
import { useBoardActions } from "./board-context";
import { useBoardFilter, useGoalFilter } from "./board-ui-store";
import { agentLabel } from "./card-badges";
import { COLUMN_ICON } from "./card-drawer/drawer-header";
import {
  COLUMN_HUE,
  FEWER_SUBTASKS,
  goalHue,
  goalNeedsYou,
  goalProgressOf,
  goalProgressText,
  goalProgressValueText,
  moreSubtasksText,
  OPEN_GOAL,
  parentMatches,
  progressSegments,
  subtaskIds,
  visibleSubtasks,
} from "./goal-view";

/*
 * UI 12 (owner 2026-12-12), redrawn for UI v2 (`docs/design/ui-v2/ParentCard.dc.html`): a goal on
 * the board as a parent card, at the top of its derived column, drawn as a stack of cards (two
 * layers peek out under it). Its head is tinted in the goal's own hue (`goalHue`, which its child
 * cards reuse on their goal chip): a filled goal icon on the hue, "Goal" and its title, how many
 * of its cards need the owner, and its progress in one segment per card. Under it, its subtasks:
 * each with its column's icon in that column's hue, its title (struck through once done) and the
 * agent that works it. Long lists fold to the first few behind "+N more"; "Open goal" and the head
 * open the goal, a subtask opens that card.
 *
 * A goal's column follows its cards, so a parent card is not draggable and takes no drop: it sits
 * above the column's sortable cards and is left out of the column's count.
 */

const COPY = {
  open: (title: string) => `Open goal: ${title}`,
  goal: "Goal",
  subtasks: (title: string) => `Cards of “${title}”`,
  needsYou: (n: number) => `${n} card${n === 1 ? "" : "s"} of this goal need${n === 1 ? "s" : ""} you`,
  agent: (name: string) => `Worked by ${name}`,
  noCards: "No cards yet",
} as const;

const ROW_CLASS =
  "flex h-7.5 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-ui-xs outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50";
const FOOT_BUTTON =
  "inline-flex h-6 min-w-0 items-center gap-1 rounded-md px-1.5 text-ui-xs outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

const SubtaskRow = memo(function SubtaskRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const autoRounds = useBoardAutoRounds(projectId);
  const actions = useBoardActions();
  if (card === undefined) return null;
  const needs = needsYouOf(card, autoRounds);
  const column = BOARD_COLUMN_LABELS[card.column];
  const done = card.column === "done";
  const agent = agentLabel(card.agent);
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
          <Icon name="warning" size="sm" weight="fill" data-testid="parent-subtask-state" className="shrink-0 text-status-warning" aria-hidden="true" />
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
          className={cn("min-w-0 flex-1 truncate", done ? "text-text-muted line-through" : "text-text")}
        >
          {card.title}
        </span>
        {/* Its owner: the agent that works it, as a small avatar. */}
        <span
          data-testid="parent-subtask-owner"
          data-agent={card.agent}
          role="img"
          aria-label={COPY.agent(agent)}
          title={COPY.agent(agent)}
          className={cn(
            "inline-flex size-4 shrink-0 items-center justify-center rounded-full",
            card.agent === "claude" ? "bg-brand-claude-bg" : "bg-surface-2 text-text",
          )}
        >
          <BrandLogo id={agentLogoId(card.agent)} size="auto" className="size-2.5" />
        </span>
      </button>
    </li>
  );
});

/**
 * The goal's progress: one segment per card, the done ones filled in the goal's hue (a goal with
 * many cards, or none, gets one bar). A meter, outside the head's button (no nested target).
 */
export function GoalProgressBar({
  title,
  done,
  total,
  segmentClassName = "h-1",
}: {
  title: string;
  done: number;
  total: number;
  /** The segments' height (the goal drawer's are a little taller). */
  segmentClassName?: string;
}) {
  const segments = progressSegments({ done, total });
  const valueText = goalProgressValueText({ done, total });
  if (segments === null) {
    return (
      <Meter
        value={done}
        max={Math.max(total, 1)}
        tone={total > 0 && done === total ? "success" : "info"}
        aria-label={`Progress of ${title}`}
        valueText={valueText}
        className="min-w-0 flex-1"
      />
    );
  }
  return (
    <div
      role="meter"
      data-testid="parent-card-segments"
      aria-label={`Progress of ${title}`}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      aria-valuetext={valueText}
      className="flex min-w-0 flex-1 gap-0.75"
    >
      {segments.map((isDone, i) => (
        // Segments never reorder: the index is their identity.
        <span key={i} data-done={isDone ? "true" : undefined} className={cn("board-parent-seg min-w-0 flex-1 rounded-full", segmentClassName)} />
      ))}
    </div>
  );
}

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
      className="board-parent-card shrink-0"
    >
      <div data-testid="parent-card-face" className="board-parent-face relative z-2 overflow-hidden rounded-card bg-surface">
        {/* The tinted head: the goal's button (icon, "Goal", title and needs-you), then its progress
            outside the button (a meter inside a button is a nested target, as the goal lanes keep
            theirs apart). */}
        <div data-testid="parent-card-head" className="board-parent-head flex min-w-0 flex-col gap-2.5 px-1.5 pt-2 pb-2.5">
          <button
            type="button"
            data-testid="parent-card-open"
            title={COPY.open(goal.title)}
            onClick={() => actions.openDrawer(goalId)}
            className="group/head flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <span
              data-testid="parent-card-icon"
              className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-md text-surface", HUE_SOLID[hue])}
            >
              <Icon name="goal" size="sm" weight="fill" aria-hidden="true" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span data-testid="parent-card-kind" className={cn("text-ui-xs font-medium", HUE_TEXT[hue])}>
                {COPY.goal}
                <span className="sr-only">: </span>
              </span>
              <span
                data-testid="parent-card-title"
                className="min-w-0 truncate text-ui-md font-semibold text-text underline-offset-2 group-hover/head:underline"
              >
                {goal.title}
              </span>
            </span>
            {needsYou > 0 ? (
              <StatusBadge
                data-testid="parent-card-needs-you"
                data-count={needsYou}
                tone="warning"
                title={COPY.needsYou(needsYou)}
                className="tabular-nums"
              >
                <Icon name="warning" size="auto" weight="fill" aria-hidden="true" />
                {needsYou}
                <span className="sr-only">{`, ${COPY.needsYou(needsYou)}`}</span>
              </StatusBadge>
            ) : null}
          </button>
          <div className="flex w-full min-w-0 items-center gap-2 px-1.5">
            <GoalProgressBar title={goal.title} done={progress.done} total={progress.total} />
            <span data-testid="parent-card-progress" className="shrink-0 font-mono text-ui-xs text-text-muted tabular-nums">
              {goalProgressText(progress)}
            </span>
          </div>
        </div>
        {subtasks.length === 0 ? (
          <div data-testid="parent-subtasks-empty" className="px-3 pt-2 text-ui-xs text-text-muted">
            {COPY.noCards}
          </div>
        ) : (
          <ul
            id={listId}
            data-testid="parent-subtasks"
            data-count={subtasks.length}
            aria-label={COPY.subtasks(goal.title)}
            className="flex flex-col gap-px px-1.5 pt-1.5"
          >
            {shown.map((id) => (
              <SubtaskRow key={id} projectId={projectId} cardId={id} />
            ))}
          </ul>
        )}
        <div data-testid="parent-card-foot" className="flex min-w-0 items-center gap-2 px-1.5 pt-1 pb-2.5">
          {more > 0 || expanded ? (
            <button
              type="button"
              data-testid="parent-subtasks-more"
              data-more={more}
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => setExpanded((x) => !x)}
              className={cn(FOOT_BUTTON, "text-text-muted hover:bg-surface-2 hover:text-text")}
            >
              {expanded ? FEWER_SUBTASKS : moreSubtasksText(more)}
            </button>
          ) : null}
          <span className="flex-1" />
          <button
            type="button"
            data-testid="parent-card-open-goal"
            title={COPY.open(goal.title)}
            onClick={() => actions.openDrawer(goalId)}
            className={cn(FOOT_BUTTON, "font-medium hover:underline", HUE_TEXT[hue])}
          >
            {OPEN_GOAL}
            <span className="sr-only">{`: ${goal.title}`}</span>
            <Icon name="chevronRight" size="auto" className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>
      {/* Two cards' edges under it: a goal reads as a stack of cards. */}
      <div aria-hidden="true" data-testid="parent-card-layer" className="board-parent-layer board-parent-layer-1" />
      <div aria-hidden="true" data-testid="parent-card-layer" className="board-parent-layer board-parent-layer-2" />
    </article>
  );
});
