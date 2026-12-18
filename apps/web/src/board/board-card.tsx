import { type BoardCard as BoardCardData, type BoardColumn, priorityOf } from "@aftermath/contracts";
import { useSortable } from "@dnd-kit/react/sortable";
import { type KeyboardEvent, type MouseEvent, memo, useCallback, useEffect, useRef, useState } from "react";
import { countCardRender, useBoardAutoRounds, useBoardCard, useBoardMergeAuto, useCardIndex } from "@/data/board";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { readyWhileAutoPullOff, resumable } from "./badge-view";
import { CardChips, CardResume, CardStartReady, CardStatusRow } from "./card-badges";
import { CardFooter } from "./card-footer";
import { useCardMatches } from "./board-ui-store";
import { CardLeaveMergeQueueButtons, CardMergeButton, CardRevertButton } from "./merge-actions";
import { canLeaveMergeQueue, canMerge, canRevert } from "./merge-view";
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
      className="h-6 rounded-md px-2 text-ui-xs font-medium text-text underline underline-offset-2 shadow-outline outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
    >
      Undo
      <span aria-hidden="true">{` (${left})`}</span>
    </button>
  );
}

/** The keys that open the card's menu: ⇧F10 and the context-menu key, matched on `e.key`. */
const MENU_KEY = "F10";
const GOAL_CHIP_SELECTOR = '[data-testid="card-goal-chip"]';
const CONTEXT_MENU_KEY = "ContextMenu";

/** The focusable handle of `cardId` (a card moved to another column is a new element). */
export const cardElement = (root: ParentNode | null, cardId: string): HTMLElement | null =>
  root?.querySelector<HTMLElement>(`[data-testid="board-card-handle"][data-card-id="${CSS.escape(cardId)}"]`) ?? null;

/**
 * What a card shows inside its handle; shared by the sortable card and the drag overlay (UI 7,
 * UI v2 `BoardCard.dc.html`): the title (two lines at most), its chips (goal, type), one status
 * row (the run state in a few words, then the meta icons), and the footer (source, the card's key,
 * branch or issue key, pull request, priority, assignee). The rest is in the drawer, or in a tooltip.
 */
export function CardFace({ card, hideGoal = false }: { card: BoardCardData; hideGoal?: boolean }) {
  const maxRounds = useBoardAutoRounds(card.projectId);
  return (
    <>
      <div data-testid="card-title" className="board-card-title text-ui-md font-medium text-text">
        {card.title}
      </div>
      <CardChips card={card} hideGoal={hideGoal} />
      <CardStatusRow card={card} maxRounds={maxRounds} />
      <CardFooter card={card} />
    </>
  );
}

/**
 * Only cards within this margin of their column's visible area accept a dragged card (phase 13
 * perf, a full board of 1 000 cards). `@dnd-kit` measures and observes every accepting droppable
 * when a drag starts (one 50-80 ms task), and its sortable keyboard plugin measures every
 * accepting droppable on each arrow key (frame p95 15 ms). Acceptance is the one filter both
 * apply. A card that scrolls near the view (auto-scroll during a drag included) accepts again
 * at once: `accept` is reactive in `@dnd-kit`, and the card re-renders with it.
 */
const NEAR_VIEW_MARGIN = "50% 0px";
const COLUMN_BODY_SELECTOR = '[data-testid="board-column-body"]';
/**
 * Before its observer first reports, a card guesses from its slot: a column opens scrolled to
 * the top, and this many cards cover its tallest view plus the margin. The observer corrects a
 * wrong guess at once; a right one costs no render.
 */
const NEAR_VIEW_FIRST_SLOTS = 24;
const ACCEPTS_CARDS = "card";
const ACCEPTS_NOTHING: string[] = [];
/** One observer per column body; each card's own callback. */
const nearObservers = new WeakMap<Element, IntersectionObserver>();
const nearCallbacks = new WeakMap<Element, (near: boolean) => void>();

function observeNear(el: Element, onChange: (near: boolean) => void): () => void {
  const root = el.closest(COLUMN_BODY_SELECTOR);
  if (root === null || typeof IntersectionObserver === "undefined") {
    onChange(true);
    return () => undefined;
  }
  let observer = nearObservers.get(root);
  if (observer === undefined) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) nearCallbacks.get(entry.target)?.(entry.isIntersecting);
      },
      { root, rootMargin: NEAR_VIEW_MARGIN },
    );
    nearObservers.set(root, observer);
  }
  nearCallbacks.set(el, onChange);
  observer.observe(el);
  const o = observer;
  return () => {
    o.unobserve(el);
    nearCallbacks.delete(el);
  };
}

/** UI v3 (`.s3-card`): the surface with a quiet hairline that firms up under the pointer. */
export const CARD_CLASS =
  "board-card group/card relative rounded-card border border-sidebar-line bg-surface text-left select-none hover:border-text/16";
export const HANDLE_CLASS = "block cursor-grab rounded-card p-3 outline-none";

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
  inLane = false,
}: {
  projectId: string;
  id: string;
  column: BoardColumn;
  /** Goals 2: shown in a goal's swimlane, which already says the goal. */
  inLane?: boolean;
}) {
  countCardRender(column);
  const card = useBoardCard(projectId, id);
  const index = useCardIndex(projectId, column, id);
  const actions = useBoardActions();
  const mergeAuto = useBoardMergeAuto(projectId);
  // UI 7: the toolbar's filter hides a card whose title does not hold it; a hidden card takes no drop.
  const matches = useCardMatches(projectId, card?.title ?? "", card?.parentId, card);
  const [element, setElement] = useState<Element | null>(null);
  const [nearView, setNearView] = useState(() => index < NEAR_VIEW_FIRST_SLOTS);
  useEffect(() => (element === null ? undefined : observeNear(element, setNearView)), [element]);
  const { ref, handleRef, isDragSource } = useSortable({
    id,
    index,
    group: column,
    type: "card",
    // A drop target only near its column's view (see `NEAR_VIEW_MARGIN`); always draggable.
    accept: nearView && matches ? ACCEPTS_CARDS : ACCEPTS_NOTHING,
    // No list changes during a drag, so there is nothing to animate between slots.
    transition: null,
  });
  const cardRef = useCallback(
    (el: HTMLDivElement | null) => {
      ref(el);
      setElement(el);
    },
    [ref],
  );
  const [menuOpen, setMenuOpen] = useState(false);

  const onClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || actions.justDragged()) return;
      // UI 12: a click on the goal chip opens the card's goal (its parent card) instead.
      const chip = e.target instanceof Element ? e.target.closest<HTMLElement>(GOAL_CHIP_SELECTOR) : null;
      actions.openDrawer(chip?.dataset.goalId ?? id);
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
  const mergeable = canMerge(card.column, card.merge, mergeAuto);
  const leavable = canLeaveMergeQueue(card.column, card.merge);
  return (
    <div
      ref={cardRef}
      data-testid="board-card"
      data-card-id={id}
      data-column={column}
      data-badge={card.badge ?? ""}
      data-queue-position={card.queuePosition ?? undefined}
      data-merge-state={card.merge?.state ?? undefined}
      data-drag-source={isDragSource ? "true" : undefined}
      data-filtered-out={matches ? undefined : "true"}
      hidden={!matches}
      className={cn(CARD_CLASS, card.badge === "failed" && "border-status-danger-border")}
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
        <CardFace card={card} hideGoal={inLane} />
      </div>
      <div className="board-card-menu absolute top-1.5 right-1.5">
        <MoveMenu
          cardId={id}
          column={column}
          title={card.title}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onOpenCard={openFromMenu}
          onClosed={onMenuClosed}
          priority={priorityOf(card)}
          type={card.type ?? null}
        />
      </div>
      {/* The card's next step, when it has one: a compact row of its own under the face. */}
      {resumable(card.column, card.badge) ||
      readyWhileAutoPullOff(card.column, card.todoWaiting) ||
      mergeable ||
      leavable ||
      (card.merge !== null && canRevert(card.merge)) ||
      (card.undoRunId !== null && card.undoRemainingMs !== null && card.undoRemainingMs > 0) ? (
        <div data-testid="card-actions" className="flex flex-wrap gap-2 px-3 pb-3">
          {resumable(card.column, card.badge) ? <CardResume cardId={id} test={card.column === "test"} /> : null}
          {readyWhileAutoPullOff(card.column, card.todoWaiting) ? <CardStartReady cardId={id} /> : null}
          {mergeable ? <CardMergeButton cardId={id} /> : null}
          {leavable ? <CardLeaveMergeQueueButtons cardId={id} /> : null}
          {card.merge !== null && canRevert(card.merge) ? <CardRevertButton cardId={id} merge={card.merge} /> : null}
          {card.undoRunId !== null && card.undoRemainingMs !== null && card.undoRemainingMs > 0 ? (
            <CardUndo cardId={id} runId={card.undoRunId} remainingMs={card.undoRemainingMs} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
