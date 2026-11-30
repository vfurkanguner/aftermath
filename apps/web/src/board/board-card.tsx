import { type BoardCard as BoardCardData, type BoardColumn, createdByCopy } from "@aftermath/contracts";
import { useSortable } from "@dnd-kit/react/sortable";
import { type KeyboardEvent, type MouseEvent, memo, useCallback, useEffect, useRef, useState } from "react";
import { countCardRender, useBoardCard, useCardIndex } from "@/data/board";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { CardBadges, CardResume } from "./card-badges";
import { MoveMenu } from "./move-menu";
import { undoRun } from "./toast-store";

const TICK_MS = 1_000;

/**
 * Undo on the card itself, for the server's undo window (`undoRunId`, `undoRemainingMs` from the
 * snapshot): it survives a reload, a second window, and a lost toast. Its own 1 s timer only
 * re-renders this button, never the card.
 */
function CardUndo({ cardId, runId, remainingMs }: { cardId: string; runId: string; remainingMs: number }) {
  // The deadline is fixed when this run is first seen; later snapshots only confirm it.
  const deadline = useRef<{ runId: string; at: number } | null>(null);
  if (deadline.current === null || deadline.current.runId !== runId) {
    deadline.current = { runId, at: performance.now() + remainingMs };
  }
  const secondsLeft = (): number => Math.max(0, Math.ceil((deadline.current!.at - performance.now()) / TICK_MS));
  const [left, setLeft] = useState(secondsLeft);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setLeft(secondsLeft());
    const timer = setInterval(() => {
      const next = secondsLeft();
      setLeft(next);
      if (next === 0) clearInterval(timer);
    }, TICK_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);
  if (left === 0) return null;
  return (
    <button
      type="button"
      data-testid="board-card-undo"
      data-run-id={runId}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void undoRun(cardId, runId).finally(() => setBusy(false));
      }}
      className="h-6 rounded border border-border px-2 text-[12px] font-medium text-text underline underline-offset-2 hover:bg-surface-2 disabled:opacity-50"
    >
      Undo
      <span aria-hidden="true">{` (${left})`}</span>
    </button>
  );
}

/** The keys that open the card's menu: ⇧F10 and the context-menu key, matched on `e.key`. */
const MENU_KEY = "F10";
const CONTEXT_MENU_KEY = "ContextMenu";

/** The focusable handle of `cardId` (a card moved to another column is a new element). */
export const cardElement = (root: ParentNode | null, cardId: string): HTMLElement | null =>
  root?.querySelector<HTMLElement>(`[data-testid="board-card-handle"][data-card-id="${CSS.escape(cardId)}"]`) ?? null;

/**
 * Resume is offered only where the server can act on it: In progress (the agent resumes) and
 * Test (e2e) ("Run tests again"), on a card whose last run stopped short, or an idle Test card
 * (its e2e was just set up). Nowhere else.
 */
const resumable = (card: BoardCardData): boolean =>
  (card.column === "in_progress" &&
    (card.badge === "interrupted" || card.badge === "failed" || card.badge === "tests-failed" || card.badge === "test-error")) ||
  (card.column === "test" &&
    (card.badge === null || card.badge === "interrupted" || card.badge === "failed" || card.badge === "test-error"));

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
      {card.createdBy !== null ? (
        <div data-testid="card-created-by" className="mt-1 text-[11px] text-text-muted">
          {createdByCopy(card.createdBy)}
        </div>
      ) : null}
      <CardBadges
        badge={card.badge}
        queuePosition={card.queuePosition}
        permissionMode={card.permissionMode}
        imageCount={card.imageCount}
        failureReason={card.failureReason}
        waitingFor={card.waitingFor}
        testsPassed={card.testsPassed}
        liveKind={card.liveKind}
        testing={card.column === "test"}
      />
    </>
  );
}

export const CARD_CLASS =
  "board-card relative rounded-lg border border-border bg-surface text-left select-none hover:border-text-muted/40";
export const HANDLE_CLASS = "block cursor-grab rounded-lg py-3 pr-9 pl-3 outline-none";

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
        aria-pressed={isDragSource}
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
      {resumable(card) ? (
        <div className="px-3 pb-3">
          <CardResume cardId={id} test={card.column === "test"} />
        </div>
      ) : null}
      {card.undoRunId !== null && card.undoRemainingMs !== null && card.undoRemainingMs > 0 ? (
        <div className="px-3 pb-3">
          <CardUndo cardId={id} runId={card.undoRunId} remainingMs={card.undoRemainingMs} />
        </div>
      ) : null}
    </div>
  );
});
