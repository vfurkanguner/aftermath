import type { BoardCard as BoardCardData, BoardColumn } from "@aftermath/contracts";
import { useSortable } from "@dnd-kit/react/sortable";
import { type KeyboardEvent, type MouseEvent, memo, useCallback, useState } from "react";
import { countCardRender, useBoardCard, useCardIndex } from "@/data/board";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { CardBadges, CardResume } from "./card-badges";
import { MoveMenu } from "./move-menu";

/** The keys that open the card's menu: ⇧F10 and the context-menu key, matched on `e.key`. */
const MENU_KEY = "F10";
const CONTEXT_MENU_KEY = "ContextMenu";

/** The focusable handle of `cardId` (a card moved to another column is a new element). */
export const cardElement = (root: ParentNode | null, cardId: string): HTMLElement | null =>
  root?.querySelector<HTMLElement>(`[data-testid="board-card-handle"][data-card-id="${CSS.escape(cardId)}"]`) ?? null;

/** What a card shows inside its handle; shared by the sortable card and the drag overlay. */
export function CardFace({ card }: { card: BoardCardData }) {
  return (
    <>
      <div data-testid="card-title" className="board-card-title text-[13px] leading-snug text-text">
        {card.title}
      </div>
      {card.branch !== null ? (
        <div data-testid="card-branch" className="mt-1 truncate font-mono text-[11px] text-text-muted">
          {card.branch}
        </div>
      ) : null}
      <CardBadges
        badge={card.badge}
        queuePosition={card.queuePosition}
        permissionMode={card.permissionMode}
        imageCount={card.imageCount}
      />
    </>
  );
}

export const CARD_CLASS =
  "board-card relative rounded-lg border border-border bg-surface text-left select-none hover:border-text-muted/40";
export const HANDLE_CLASS = "block cursor-grab rounded-lg py-2.5 pr-9 pl-3 outline-none";

/**
 * One card. Its props are ids only: it reads its card and its index through per-key selectors,
 * so a snapshot that changes another card, or a drag anywhere, never re-renders it. A drag moves
 * the overlay by `@dnd-kit`'s transform and shows a drop indicator; no list changes until the drop.
 *
 * The card is a container: its handle (`board-card-handle`, `role="button"`, the drag handle and
 * the keyboard pick-up point) and its controls (the `…` menu, Resume) are siblings, so no
 * interactive element sits inside another.
 */
export const BoardCard = memo(function BoardCard({
  projectId,
  id,
  column,
}: {
  projectId: string;
  id: string;
  column: BoardColumn;
}) {
  countCardRender(column);
  const card = useBoardCard(projectId, id);
  const index = useCardIndex(projectId, column, id);
  const actions = useBoardActions();
  const { ref, handleRef, isDragSource } = useSortable({
    id,
    index,
    group: column,
    type: "card",
    accept: "card",
    // No list changes during a drag, so there is nothing to animate between slots.
    transition: null,
  });
  const [menuOpen, setMenuOpen] = useState(false);

  const onClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || actions.justDragged()) return;
      actions.openDrawer(id);
    },
    [actions, id],
  );
  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === MENU_KEY && e.shiftKey) || e.key === CONTEXT_MENU_KEY) {
      e.preventDefault();
      setMenuOpen(true);
    }
  }, []);
  const openFromMenu = useCallback(() => actions.openDrawer(id), [actions, id]);
  // Back to the card (found again: a move remounts it in its new column), unless what the menu
  // did took focus somewhere else (the drawer).
  const onMenuClosed = useCallback(() => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) cardElement(document, id)?.focus();
    });
  }, [id]);

  if (card === undefined) return null;
  return (
    <div
      ref={ref}
      data-testid="board-card"
      data-card-id={id}
      data-column={column}
      data-badge={card.badge ?? ""}
      data-queue-position={card.queuePosition ?? undefined}
      data-drag-source={isDragSource ? "true" : undefined}
      className={cn(CARD_CLASS, card.badge === "failed" && "border-danger/60")}
    >
      <div
        ref={handleRef}
        role="button"
        tabIndex={0}
        aria-roledescription="card"
        aria-describedby={actions.instructionsId}
        data-testid="board-card-handle"
        data-card-id={id}
        onClick={onClick}
        onKeyDown={onKeyDown}
        className={HANDLE_CLASS}
      >
        <CardFace card={card} />
      </div>
      <div className="absolute top-2 right-2">
        <MoveMenu
          cardId={id}
          column={column}
          title={card.title}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onOpenCard={openFromMenu}
          onClosed={onMenuClosed}
        />
      </div>
      {card.badge === "interrupted" || card.badge === "failed" ? (
        <div className="px-3 pb-2.5">
          <CardResume cardId={id} />
        </div>
      ) : null}
    </div>
  );
});
