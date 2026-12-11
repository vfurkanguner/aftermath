import { type NeedsYou, needsYouHeading, needsYouOf } from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
import { RunLamp } from "@/components/run-lamp";
import { findBoardCardByTitle, mergeCard, moveCard, resumeCard, useBoardAutoRounds, useBoardCard } from "@/data/board";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { BADGE_LAMP } from "./badge-view";
import { useBoardActions } from "./board-context";
import { Icon } from "@/components/ui/icon";
import { goalOfText } from "./goal-view";

/*
 * "Needs you (N)" (2026-12-07): every card of the board that waits for the owner, at the top of
 * the board, each with what is wrong and the one action that unblocks it. Stuck is a state, not a
 * stage: the cards stay in their columns; this only gathers them. The mapping is `needsYouOf`
 * (contracts), the same the notifications and `board_card_status` use. Every note is agent or
 * tool output: text only.
 */

/** Runs a row's action; `open` and `open-card` open a drawer, the rest call the server. */
const runAction = async (
  projectId: string,
  cardId: string,
  needs: NeedsYou,
  openDrawer: (cardId: string) => void,
): Promise<void> => {
  switch (needs.action) {
    case "resume":
      await resumeCard(cardId);
      return;
    case "merge":
      await mergeCard(cardId);
      return;
    case "move-to-in-progress":
      await moveCard(cardId, "in_progress", 0);
      return;
    case "open-card": {
      const target = needs.targetTitle === undefined ? undefined : findBoardCardByTitle(projectId, needs.targetTitle);
      openDrawer(target?.id ?? cardId);
      return;
    }
    case "open":
      openDrawer(cardId);
      return;
  }
};

/** Goals 2: the goal a child card belongs to, under its title. */
function NeedsYouGoal({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  if (goal === undefined) return null;
  return (
    <span data-testid="needs-you-goal" data-goal-id={goalId} title={goalOfText(goal.title)} className="flex min-w-0 items-center gap-1 text-ui-xs text-text-muted">
      <Icon name="goal" size="auto" className="size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{goalOfText(goal.title)}</span>
    </span>
  );
}

const NeedsYouRow = memo(function NeedsYouRow({
  projectId,
  cardId,
  onOpenCard,
}: {
  projectId: string;
  cardId: string;
  /** A row that opens a drawer closes the list first (the drawer would open under it). */
  onOpenCard: () => void;
}) {
  const card = useBoardCard(projectId, cardId);
  const autoRounds = useBoardAutoRounds(projectId);
  const actions = useBoardActions();
  const openDrawer = useCallback(
    (id: string) => {
      onOpenCard();
      actions.openDrawer(id);
    },
    [actions, onOpenCard],
  );
  const [busy, setBusy] = useState(false);
  const needs = card === undefined ? null : needsYouOf(card, autoRounds);
  const onAction = useCallback(() => {
    if (needs === null || busy) return;
    setBusy(true);
    void runAction(projectId, cardId, needs, openDrawer).finally(() => setBusy(false));
  }, [projectId, cardId, needs, openDrawer, busy]);
  if (card === undefined || needs === null) return null;
  const lamp = card.badge !== null ? BADGE_LAMP[card.badge] : "needs-you";
  return (
    <li
      data-testid="needs-you-row"
      data-card-id={cardId}
      data-kind={needs.kind}
      className="flex min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-ui-sm hover:bg-surface-2"
    >
      <span className="flex h-5 items-center">
        <RunLamp state={lamp === "idle" ? "needs-you" : lamp} aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <button
          type="button"
          data-testid="needs-you-open"
          onClick={() => openDrawer(cardId)}
          className="h-5 min-w-0 truncate text-left font-medium text-text hover:underline focus-visible:underline focus-visible:outline-none"
          title={card.title}
        >
          {card.title}
        </button>
        {card.parentId !== undefined ? <NeedsYouGoal projectId={projectId} goalId={card.parentId} /> : null}
        <span className="flex min-w-0 items-baseline gap-1.5 text-ui-xs">
          <span data-testid="needs-you-reason" className="shrink-0 text-text">
            {needs.reason}
          </span>
          {card.attentionNote !== undefined ? (
            <span data-testid="needs-you-note" className="min-w-0 truncate text-text-muted" title={card.attentionNote}>
              {card.attentionNote}
            </span>
          ) : null}
        </span>
      </span>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        data-testid="needs-you-action"
        data-action={needs.action}
        disabled={busy}
        onClick={onAction}
      >
        {needs.actionLabel}
      </Button>
    </li>
  );
});

/** UI 7: the banner's words ("2 cards need you"); its list is one press away. */
export const needsYouBannerText = (n: number): string => `${n} card${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you`;
const REVIEW = "Review";

/**
 * UI 7: one slim banner under the toolbar ("2 cards need you · Review"), nothing at all while no
 * card needs the owner. Its list opens in a popover, so a long list never pushes the board down.
 */
export function NeedsYouStrip({ projectId, cardIds }: { projectId: string; cardIds: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  if (cardIds.length === 0) return null;
  return (
    <section
      data-testid="needs-you-strip"
      data-count={cardIds.length}
      data-open={open ? "true" : "false"}
      aria-label={needsYouHeading(cardIds.length)}
      className="px-4 pb-2"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-testid="needs-you-toggle"
          className="flex h-8 w-full items-center gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 text-left text-ui-sm text-text outline-none hover:bg-status-warning-wash focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Icon name="error" size="sm" className="shrink-0 text-status-warning" aria-hidden="true" />
          <span data-testid="needs-you-title" className="font-medium">
            {needsYouBannerText(cardIds.length)}
          </span>
          <span aria-hidden="true" className="text-text-muted">
            ·
          </span>
          <span className="text-status-warning">{REVIEW}</span>
          <Icon name="chevronDown" size="sm" className="ml-auto shrink-0 text-text-muted" aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent
          data-testid="needs-you-list"
          aria-label={needsYouHeading(cardIds.length)}
          className="w-(--radix-popover-trigger-width) max-w-xl min-w-80 p-1"
        >
          <ul className="flex max-h-80 flex-col overflow-y-auto">
            {cardIds.map((id) => (
              <NeedsYouRow key={id} projectId={projectId} cardId={id} onOpenCard={close} />
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </section>
  );
}
