import { BOARD_COLUMN_LABELS, type BoardCard, isArchived, needsYouOf } from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
import { RunLamp } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { StatusBadge } from "@/components/ui/status";
import { archiveGoal, useBoardAutoRounds, useBoardCard, useGoalChildIds } from "@/data/board";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { BADGE_LAMP, badgeText } from "./badge-view";
import { requestNewCard, unfilterFor } from "./board-ui-store";
import { DescriptionSection } from "./card-drawer/description-section";
import { COLUMN_ICON, DrawerHeader } from "./card-drawer/drawer-header";
import { DrawerSection } from "./card-drawer/drawer-section";
import { DRAWER_COPY, type useCardDrawer } from "./card-drawer/use-card-drawer";
import { ConfirmDialog } from "./confirm-dialog";
import { GoalPlanSection } from "./goal-plan-section";
import { goalProgressOf, goalProgressText, goalProgressValueText, goalStatusView } from "./goal-view";

/*
 * Goals 2 (2026-12-11): the card drawer of a goal (`kind: "goal"`). A goal holds no code, so it
 * has no runs, review or tests: its title, its brief (the description), its progress and derived
 * status, its cards (each with its column and state; the ones that need the owner stand out; a
 * click opens the card), "Add card to this goal", and the plan (Goals 3: `GoalPlanSection`).
 */

const COPY = {
  label: "Goal details",
  progress: "Progress",
  cards: "Cards",
  noCards: "No cards yet",
  noCardsHint: "Add the cards that make this goal: each runs on its own, in its column.",
  addCard: "Add card to this goal",
  archive: "Archive goal",
  delete: "Delete goal",
  more: "More actions",
  archiveTitle: "Archive the goal's open cards too?",
  archiveText: (n: number) =>
    `The goal still has ${n} open card${n === 1 ? "" : "s"}. Archiving the goal archives ${n === 1 ? "it" : "them"} too; they can be restored from Backlog.`,
  archiveConfirm: "Archive goal and cards",
  deleteText: "The goal is removed for good. Its cards stay on the board, with no goal.",
  /** Goals 4: the goal's follow-up child (it runs last, once the other cards are done). */
  findings: (n: number) => `Follow-ups · ${n} finding${n === 1 ? "" : "s"} · runs last`,
} as const;

const ChildRow = memo(function ChildRow({
  projectId,
  cardId,
  onOpen,
}: {
  projectId: string;
  cardId: string;
  onOpen: (cardId: string) => void;
}) {
  const card = useBoardCard(projectId, cardId);
  const autoRounds = useBoardAutoRounds(projectId);
  if (card === undefined) return null;
  const needs = needsYouOf(card, autoRounds);
  const archived = isArchived(card);
  const lamp = card.badge !== null ? BADGE_LAMP[card.badge] : "idle";
  const state =
    needs !== null ? needs.reason : card.badge !== null ? badgeText({ badge: card.badge, queuePosition: card.queuePosition, liveKind: card.liveKind, testing: card.column === "test" }) : null;
  return (
    <li>
      <button
        type="button"
        data-testid="goal-child"
        data-card-id={cardId}
        data-column={card.column}
        data-needs-you={needs !== null ? "true" : undefined}
        onClick={() => onOpen(cardId)}
        className={cn(
          "flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-left text-ui-sm outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50",
          needs !== null && "border-status-warning-border bg-status-warning-bg",
        )}
      >
        <span className="flex h-5 shrink-0 items-center">
          <RunLamp state={needs !== null ? "needs-you" : lamp} aria-hidden="true" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span data-testid="goal-child-title" className="min-w-0 truncate text-text">
            {card.title}
          </span>
          {card.kind === "follow-up" ? (
            <span data-testid="goal-child-findings" className="flex min-w-0 items-center gap-1 truncate text-ui-xs text-text-muted">
              <Icon name="review" size="sm" aria-hidden="true" />
              {COPY.findings(card.findingCount ?? 0)}
            </span>
          ) : null}
          {state !== null ? (
            <span data-testid="goal-child-state" className={cn("min-w-0 truncate text-ui-xs", needs !== null ? "text-status-warning" : "text-text-muted")}>
              {state}
            </span>
          ) : null}
        </span>
        <span data-testid="goal-child-column" className="flex shrink-0 items-center gap-1 text-ui-xs text-text-muted">
          <Icon name={archived ? "archive" : COLUMN_ICON[card.column]} size="sm" aria-hidden="true" />
          {archived ? "Archived" : BOARD_COLUMN_LABELS[card.column]}
        </span>
      </button>
    </li>
  );
});

/** The goal's drawer body; `d` is the card drawer's own state (title, brief, delete). */
export function GoalDrawer({
  projectId,
  goal,
  d,
}: {
  projectId: string;
  goal: BoardCard;
  d: ReturnType<typeof useCardDrawer>;
}) {
  const actions = useBoardActions();
  const onOpenCard = useCallback(
    (cardId: string) => {
      d.flush();
      actions.openDrawer(cardId);
    },
    [d, actions],
  );
  const children = useGoalChildIds(projectId, goal.id);
  const progress = goalProgressOf(goal);
  const status = goalStatusView(goal);
  const [askArchive, setAskArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const openCount = progress.total - progress.done;

  const addCard = useCallback(() => {
    // The new card shows in Backlog: a filter that would hide it goes.
    unfilterFor(projectId, "", goal.id);
    requestNewCard(projectId, "backlog", goal.id);
    d.close();
  }, [projectId, goal.id, d]);

  const archive = useCallback(
    async (withChildren: boolean) => {
      setArchiving(true);
      const r = await archiveGoal(goal.id, withChildren);
      setArchiving(false);
      if (r === "open-children") setAskArchive(true);
      else if (r === "ok") {
        setAskArchive(false);
        d.close();
      }
    },
    [goal.id, d],
  );

  return (
    <div
      ref={d.refs.rootRef}
      data-testid="card-drawer"
      data-card-id={goal.id}
      data-kind="goal"
      role="dialog"
      aria-modal="false"
      aria-label={COPY.label}
      onKeyDown={d.onKeyDown}
      className="absolute inset-y-0 right-0 z-20 flex w-120 max-w-full flex-col border-l border-border bg-surface shadow-lg"
    >
      <DrawerHeader
        title={d.title}
        titleRef={d.refs.titleRef}
        onTitleChange={d.editTitle}
        onTitleBlur={d.flush}
        onClose={d.close}
        // Goals 3: the goal's own chat (its planning run), once it was planned.
        onOpenThread={goal.threadId !== null ? d.actions.openThread : null}
        menu={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="icon-sm" variant="ghost" data-testid="drawer-more" aria-label={COPY.more} title={COPY.more}>
                <Icon name="more" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" data-testid="drawer-more-menu" className="min-w-48">
              {/* An archived goal is restored from the Backlog's Archived group. */}
              {isArchived(goal) ? null : (
                <DropdownMenuItem data-testid="goal-archive" disabled={archiving} onSelect={() => void archive(false)} className="text-ui-base">
                  <Icon name="archive" size="sm" aria-hidden="true" />
                  {COPY.archive}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                data-testid="drawer-delete"
                variant="destructive"
                disabled={d.busy}
                onSelect={() => d.setDeleting(true)}
                className="text-ui-base"
              >
                <Icon name="delete" size="sm" aria-hidden="true" />
                {COPY.delete}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
        column={null}
        status={null}
        primary={null}
      >
        <div data-testid="goal-status" data-tone={status.tone} className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1.5">
          <StatusBadge dot tone={status.tone} data-testid="goal-status-badge" className="h-6 px-2.5 text-ui-sm">
            {status.label}
          </StatusBadge>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <Meter
              value={progress.done}
              max={Math.max(progress.total, 1)}
              tone={progress.total > 0 && progress.done === progress.total ? "success" : "info"}
              aria-label={COPY.progress}
              valueText={goalProgressValueText(progress)}
              className="max-w-40 flex-1"
            />
            <span data-testid="goal-progress" className="shrink-0 text-ui-sm text-text-muted tabular-nums">
              {goalProgressText(progress)}
            </span>
          </span>
        </div>
        {d.actionError !== null ? (
          <p role="alert" className="text-ui-sm text-status-danger">
            {d.actionError}
          </p>
        ) : null}
      </DrawerHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-4">
        <DescriptionSection
          cardId={goal.id}
          description={d.description}
          mode={d.descriptionMode}
          onModeChange={d.setDescriptionMode}
          onChange={d.editDescription}
          onBlur={d.flush}
          textareaRef={d.refs.descriptionRef}
          fieldError={d.fieldError}
          editedNote={null}
        />

        <DrawerSection
          icon="tasks"
          title={COPY.cards}
          hint={children.length > 0 ? `${children.length}` : undefined}
          data-testid="goal-children"
          action={
            <Button type="button" variant="secondary" size="xs" data-testid="goal-add-card" onClick={addCard}>
              <Icon name="add" aria-hidden="true" />
              {COPY.addCard}
            </Button>
          }
        >
          {children.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {children.map((id) => (
                <ChildRow key={id} projectId={projectId} cardId={id} onOpen={onOpenCard} />
              ))}
            </ul>
          ) : (
            <EmptyState icon="tasks" title={COPY.noCards} description={COPY.noCardsHint} data-testid="goal-children-empty" />
          )}
        </DrawerSection>

        <GoalPlanSection projectId={projectId} goal={goal} />
      </div>

      <ConfirmDialog
        open={askArchive}
        title={COPY.archiveTitle}
        description={COPY.archiveText(openCount)}
        confirmLabel={COPY.archiveConfirm}
        busy={archiving}
        testId="goal-archive-dialog"
        onConfirm={() => void archive(true)}
        onCancel={() => setAskArchive(false)}
      />
      <ConfirmDialog
        open={d.deleting}
        title={DRAWER_COPY.deleteTitle}
        description={COPY.deleteText}
        confirmLabel={COPY.delete}
        danger
        busy={d.busy}
        testId="drawer-delete-dialog"
        onConfirm={() => void d.deleteCard()}
        onCancel={() => d.setDeleting(false)}
      />
    </div>
  );
}
