import type { BoardCard as BoardCardData, BoardColumn } from "@aftermath/contracts";
import { useSortable } from "@dnd-kit/react/sortable";
import { type KeyboardEvent, type MouseEvent, type ReactNode, memo, useCallback, useRef, useState } from "react";
import { countCardRender, useBoardCard } from "@/data/board";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { CardBadges } from "./card-badges";
import { MoveMenu } from "./move-menu";

/** The keys that open the card's menu: ⇧F10 and the context-menu key, matched on `e.key`. */
const MENU_KEY = "F10";
const CONTEXT_MENU_KEY = "ContextMenu";

/** What a card shows; shared by the sortable card and the drag overlay. */
export function CardFace({ card, menu }: { card: BoardCardData; menu?: ReactNode }) {
  return (
    <>
      <div className="flex items-start gap-1">
        <div data-testid="card-title" className="board-card-title min-w-0 flex-1 text-[13px] leading-snug text-text">
          {card.title}
        </div>
        {menu}
      </div>
      {card.branch !== null ? (
        <div data-testid="card-branch" className="mt-1 truncate font-mono text-[11px] text-text-muted">
          {card.branch}
        </div>
      ) : null}
      <CardBadges
        cardId={card.id}
        badge={card.badge}
        queuePosition={card.queuePosition}
        permissionMode={card.permissionMode}
        imageCount={card.imageCount}
      />
    </>
  );
}

export const CARD_CLASS =
  "board-card relative cursor-grab rounded-lg border border-border bg-surface px-3 py-2.5 text-left outline-none select-none hover:border-text-muted/40";

/**
 * One card. Reads its own card through a per-id selector, so a snapshot that changes another
 * card, or a drag in another column, never re-renders it. The movement of a drag is
 * `@dnd-kit`'s transform, never React state.
 */
export const BoardCard = memo(function BoardCard({
  projectId,
  id,
  index,
  column,
}: {
  projectId: string;
  id: string;
  index: number;
  column: BoardColumn;
}) {
  countCardRender();
  const card = useBoardCard(projectId, id);
  const actions = useBoardActions();
  const { ref, isDragSource } = useSortable({ id, index, group: column, type: "card", accept: "card" });
  const elementRef = useRef<HTMLDivElement | null>(null);
  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      elementRef.current = el;
      ref(el);
    },
    [ref],
  );
  const [menuOpen, setMenuOpen] = useState(false);

  const onClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || actions.justDragged()) return;
      actions.openDrawer(id);
    },
    [actions, id],
  );
  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if ((e.key === MENU_KEY && e.shiftKey) || e.key === CONTEXT_MENU_KEY) {
      e.preventDefault();
      setMenuOpen(true);
    }
  }, []);
  const openFromMenu = useCallback(() => actions.openDrawer(id), [actions, id]);
  // Back to the card, unless what the menu did took focus somewhere (the drawer).
  const onMenuClosed = useCallback(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) elementRef.current?.focus();
  }, []);

  if (card === undefined) return null;
  return (
    <div
      ref={setRef}
      role="button"
      tabIndex={0}
      aria-roledescription="card"
      aria-describedby={actions.instructionsId}
      data-testid="board-card"
      data-card-id={id}
      data-column={column}
      data-badge={card.badge ?? ""}
      data-queue-position={card.queuePosition ?? undefined}
      data-drag-source={isDragSource ? "true" : undefined}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={cn(CARD_CLASS, card.badge === "failed" && "border-danger/60")}
    >
      <CardFace
        card={card}
        menu={
          <MoveMenu
            cardId={id}
            column={column}
            title={card.title}
            open={menuOpen}
            onOpenChange={setMenuOpen}
            onOpenCard={openFromMenu}
            onClosed={onMenuClosed}
          />
        }
      />
    </div>
  );
});
