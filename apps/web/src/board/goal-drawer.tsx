import { accountLabel, BOARD_COLUMN_LABELS, type BoardCard, isArchived, needsYouOf } from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
import { AccountAvatar, AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { HUE_SOLID, HUE_TEXT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { useAccounts } from "@/data/accounts";
import { archiveGoal, useBoardAutoRounds, useBoardCard, useGoalChildIds } from "@/data/board";
import { useProject } from "@/data/store";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { requestNewCard, unfilterFor } from "./board-ui-store";
import { DescriptionSection } from "./card-drawer/description-section";
import { COLUMN_ICON, DrawerHeader } from "./card-drawer/drawer-header";
import { DrawerSection } from "./card-drawer/drawer-section";
import { DRAWER_COPY, type useCardDrawer } from "./card-drawer/use-card-drawer";
import { ConfirmDialog } from "./confirm-dialog";
import { GoalAutoApproveRow, GoalPlanSection } from "./goal-plan-section";
import { COLUMN_HUE, goalChildState, goalHeaderBadge, goalHue, goalProgressOf, goalProgressText } from "./goal-view";
import { GoalProgressBar } from "./parent-card";

/*
 * Goals 2 (2026-12-11): the card drawer of a goal (`kind: "goal"`). A goal holds no code, so it
 * has no runs, review or tests: its title, its brief (the description), its progress and derived
 * status, its cards (each with its column and state; the ones that need the owner stand out; a
 * click opens the card), "Add card to this goal", and the plan (Goals 3: `GoalPlanSection`).
 *
 * UI v2 (`docs/design/ui-v2/GoalDrawer.dc.html`): 620 px like the card drawer; the header is tinted
 * in the goal's hue (`goalHue`, as its parent card and its cards' chips) with the goal's icon and
 * "Goal", the project and board, the title, then how many cards need the owner (else the goal's
 * status), its progress in one segment per card and "2/6 done". The cards are one list, each row
 * with its column's icon in that column's hue, its title over its column, its state at the end in
 * the state's tone and its owner's avatar. "Approve goal plans automatically" closes the drawer.
 */

const COPY = {
  label: "Goal details",
  goal: "Goal",
  /** After the progress's "2/6". */
  done: "done",
  /** The board's kind after the project's name; boards are local until sharing lands (Goal 5). */
  board: "Local board",
  owner: (agent: string, owner: string | null) => (owner !== null ? `${agent} for ${owner}` : agent),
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

/** A state's words in its tone, at a card row's end (quiet when the tone says nothing). */
const STATE_TEXT: Readonly<Record<StatusTone, string>> = {
  warning: "text-status-warning",
  danger: "text-status-danger",
  running: "text-status-running",
  success: "text-status-success",
  info: "text-status-info",
  waiting: "text-text-muted",
  neutral: "text-text-muted",
};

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
  const accounts = useAccounts();
  if (card === undefined) return null;
  const needs = needsYouOf(card, autoRounds);
  const archived = isArchived(card);
  const state = goalChildState(card, needs?.reason ?? null);
  const columnLabel = archived ? "Archived" : BOARD_COLUMN_LABELS[card.column];
  const account = (accounts ?? []).find((a) => a.id === card.accountId);
  const owner = account !== undefined ? accountLabel(account) : null;
  const agentName = card.agent === "claude" ? "Claude" : card.agent;
  const ownerText = COPY.owner(agentName, owner);
  return (
    <li className="border-t border-border first:border-t-0">
      <button
        type="button"
        data-testid="goal-child"
        data-card-id={cardId}
        data-column={card.column}
        data-needs-you={needs !== null ? "true" : undefined}
        onClick={() => onOpen(cardId)}
        className="flex min-h-12 w-full min-w-0 items-center gap-2.5 px-3.5 py-1.5 text-left outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        {needs !== null ? (
          <Icon name="warning" size="sm" weight="fill" data-testid="goal-child-icon" className="shrink-0 text-status-warning" aria-hidden="true" />
        ) : (
          <Icon
            name={archived ? "archive" : COLUMN_ICON[card.column]}
            size="sm"
            data-testid="goal-child-icon"
            data-hue={COLUMN_HUE[card.column]}
            className={cn("shrink-0", archived ? "text-text-muted" : HUE_TEXT[COLUMN_HUE[card.column]])}
            aria-hidden="true"
          />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span data-testid="goal-child-title" className={cn("min-w-0 truncate text-ui-base", card.column === "done" ? "text-text-muted" : "text-text")}>
            {card.title}
          </span>
          <span className="flex min-w-0 items-center gap-1 text-ui-sm text-text-muted">
            <span data-testid="goal-child-column" className="shrink-0">
              {columnLabel}
            </span>
            {card.kind === "follow-up" ? (
              <>
                <span aria-hidden="true">·</span>
                <span data-testid="goal-child-findings" className="min-w-0 truncate">
                  {COPY.findings(card.findingCount ?? 0)}
                </span>
              </>
            ) : null}
          </span>
        </span>
        {state !== null ? (
          <span data-testid="goal-child-state" data-tone={state.tone} className={cn("max-w-48 shrink-0 truncate text-ui-sm", STATE_TEXT[state.tone])}>
            {state.text}
          </span>
        ) : null}
        {/* Its owner: the person the agent works for (their avatar), else the agent's own mark. */}
        <span data-testid="goal-child-owner" role="img" aria-label={ownerText} title={ownerText} className="flex shrink-0 items-center">
          {owner !== null ? (
            <AccountAvatar name={owner} seed={card.accountId} className="size-5 text-[9px]" />
          ) : (
            <AgentMark kind={card.agent === "claude" ? "claude" : "codex"} className="size-5 [&_svg]:size-3" />
          )}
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
  const project = useProject(projectId);
  const progress = goalProgressOf(goal);
  const badge = goalHeaderBadge(goal);
  const hue = goalHue(goal.id);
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
      data-hue={hue}
      role="dialog"
      aria-modal="false"
      aria-label={COPY.label}
      onKeyDown={d.onKeyDown}
      className="goal-drawer absolute inset-y-0 right-0 z-20 flex w-155 max-w-full flex-col border-l border-border bg-surface shadow-lg"
    >
      <DrawerHeader
        className="goal-drawer-head gap-3.5 pb-5"
        goal={
          <span data-testid="goal-drawer-kind" className="flex shrink-0 items-center gap-2">
            <span className={cn("inline-flex size-8 items-center justify-center rounded-[9px] text-surface", HUE_SOLID[hue])}>
              <Icon name="goal" weight="fill" aria-hidden="true" />
            </span>
            <span className={cn("text-ui-sm font-medium", HUE_TEXT[hue])}>{COPY.goal}</span>
          </span>
        }
        place={project !== undefined ? `${project.name} · ${COPY.board}` : null}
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
        <div data-testid="goal-status" data-tone={badge.tone} className="flex min-h-6 items-center gap-3">
          <StatusBadge tone={badge.tone} data-testid="goal-status-badge" className="h-6 shrink-0 px-2 text-ui-sm">
            {badge.tone === "warning" ? <Icon name="warning" size="auto" weight="fill" className="size-3" aria-hidden="true" /> : null}
            {badge.label}
          </StatusBadge>
          <GoalProgressBar title={goal.title} done={progress.done} total={progress.total} segmentClassName="h-1.25" />
          <span className="shrink-0 font-mono text-ui-sm text-text-muted tabular-nums">
            <span data-testid="goal-progress">{goalProgressText(progress)}</span>
            {` ${COPY.done}`}
          </span>
        </div>
        {d.actionError !== null ? (
          <p role="alert" className="text-ui-sm text-status-danger">
            {d.actionError}
          </p>
        ) : null}
      </DrawerHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pt-5 pb-7">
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

        <DrawerSection title={COPY.cards} hint={children.length > 0 ? `${children.length}` : undefined} data-testid="goal-children">
          {children.length > 0 ? (
            <ul data-testid="goal-children-list" className="overflow-hidden rounded-xl border border-border bg-surface">
              {children.map((id) => (
                <ChildRow key={id} projectId={projectId} cardId={id} onOpen={onOpenCard} />
              ))}
            </ul>
          ) : (
            <EmptyState icon="tasks" title={COPY.noCards} description={COPY.noCardsHint} data-testid="goal-children-empty" />
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="goal-add-card"
            onClick={addCard}
            className="self-start px-2 font-normal text-text-muted"
          >
            <Icon name="add" size="sm" aria-hidden="true" />
            {COPY.addCard}
          </Button>
        </DrawerSection>

        <GoalPlanSection projectId={projectId} goal={goal} />

        <GoalAutoApproveRow projectId={projectId} />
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
