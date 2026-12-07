import { type NeedsYou, needsYouHeading, needsYouOf } from "@aftermath/contracts";
import { ChevronDown, ChevronRight, CircleAlert } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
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
        className="h-6 max-w-[40%] shrink-0 truncate text-left font-medium text-text hover:underline"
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

/**
 * A board shorter than this (a bottom panel beside a chat, a small window) shows the strip folded to
 * its heading: open, its rows would take the height the columns need, and the cards would be
 * pushed out of the pane. The owner can still open it there; a taller board shows it open.
 */
export const SHORT_BOARD_PX = 520;

/** The strip: nothing at all while no card needs the owner. */
export function NeedsYouStrip({ projectId, cardIds }: { projectId: string; cardIds: readonly string[] }) {
  const ref = useRef<HTMLElement>(null);
  const [boardHeight, setBoardHeight] = useState<number | null>(null);
  // The owner's own choice wins over the board's height.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const shown = cardIds.length > 0;
  useLayoutEffect(() => {
    const root = ref.current?.closest(".board-root");
    if (!shown || !(root instanceof HTMLElement)) return;
    setBoardHeight(root.getBoundingClientRect().height);
    const observer = new ResizeObserver(() => setBoardHeight(root.getBoundingClientRect().height));
    observer.observe(root);
    return () => observer.disconnect();
  }, [shown]);
  if (!shown) return null;
  const open = chosen ?? (boardHeight === null || boardHeight >= SHORT_BOARD_PX);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section
      ref={ref}
      data-testid="needs-you-strip"
      data-count={cardIds.length}
      data-open={open ? "true" : "false"}
      aria-label={needsYouHeading(cardIds.length)}
      className="mt-2 rounded-md border border-border bg-surface-2 px-3 py-1"
    >
      <h3 className={cn("text-[12px] font-medium text-text")}>
        <button
          type="button"
          data-testid="needs-you-toggle"
          aria-expanded={open}
          onClick={() => setChosen(!open)}
          className="flex h-6 w-full items-center gap-1.5 text-left"
        >
          <CircleAlert className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
          <span data-testid="needs-you-title">{needsYouHeading(cardIds.length)}</span>
          <Chevron className="ml-auto size-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        </button>
      </h3>
      {open ? (
        <ul className="max-h-40 overflow-y-auto">
          {cardIds.map((id) => (
            <NeedsYouRow key={id} projectId={projectId} cardId={id} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
