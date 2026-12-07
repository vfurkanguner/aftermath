import { type NeedsYou, needsYouHeading, needsYouOf } from "@aftermath/contracts";
import { CircleAlert } from "lucide-react";
import { memo, useCallback, useState } from "react";
import { RunLamp } from "@/components/run-lamp";
import { findBoardCardByTitle, mergeCard, moveCard, resumeCard, useBoardAutoRounds, useBoardCard } from "@/data/board";
import { cn } from "@/lib/utils";
import { BADGE_LAMP } from "./badge-view";
import { useBoardActions } from "./board-context";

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
    case "move-to-todo":
      await moveCard(cardId, "todo", 0);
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

const NeedsYouRow = memo(function NeedsYouRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const autoRounds = useBoardAutoRounds(projectId);
  const { openDrawer } = useBoardActions();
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
      className="flex min-w-0 items-center gap-2 py-1 text-[12px]"
    >
      <RunLamp state={lamp === "idle" ? "needs-you" : lamp} aria-hidden="true" />
      <button
        type="button"
        data-testid="needs-you-open"
        onClick={() => openDrawer(cardId)}
        className="max-w-[40%] shrink-0 truncate text-left font-medium text-text hover:underline"
        title={card.title}
      >
        {card.title}
      </button>
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span data-testid="needs-you-reason" className="shrink-0 text-text">
          {needs.reason}
        </span>
        {card.attentionNote !== undefined ? (
          <span data-testid="needs-you-note" className="min-w-0 truncate text-text-muted" title={card.attentionNote}>
            {card.attentionNote}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        data-testid="needs-you-action"
        data-action={needs.action}
        disabled={busy}
        onClick={onAction}
        className="h-6 shrink-0 rounded border border-border px-2 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50"
      >
        {needs.actionLabel}
      </button>
    </li>
  );
});

/** The strip: nothing at all while no card needs the owner. */
export function NeedsYouStrip({ projectId, cardIds }: { projectId: string; cardIds: readonly string[] }) {
  if (cardIds.length === 0) return null;
  return (
    <section
      data-testid="needs-you-strip"
      data-count={cardIds.length}
      aria-label={needsYouHeading(cardIds.length)}
      className="mt-2 rounded-md border border-border bg-surface-2 px-3 py-1.5"
    >
      <h3 className={cn("flex items-center gap-1.5 text-[12px] font-medium text-text")}>
        <CircleAlert className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
        <span data-testid="needs-you-title">{needsYouHeading(cardIds.length)}</span>
      </h3>
      <ul className="max-h-40 overflow-y-auto">
        {cardIds.map((id) => (
          <NeedsYouRow key={id} projectId={projectId} cardId={id} />
        ))}
      </ul>
    </section>
  );
}
