/**
 * Card e695cef2: a drop target's `@dnd-kit` shape can be missing or stale under a held pointer
 * once its column scrolls into view mid-drag. Then the pointer hits only the column, whose
 * collision says "the column's end", and a drop meant above the column's first card lands below
 * it. Two causes, both in `@dnd-kit/dom` 0.5.3's PositionObserver, are known:
 * - Hiding a droppable (scrolled out) clears its shape, but `notify` compares the new rect with
 *   the last one it reported, not with the cleared shape. A droppable shown again at the same
 *   rect (a strip scrolled back to the same offset, or to its end) never gets its shape back.
 * - A card has `content-visibility: auto`. One scrolled in mid-drag is measured at its
 *   placeholder size, and the resize when its content renders a frame later is the first
 *   resize its ResizeObserver reports, which is never passed on.
 *
 * The board therefore re-measures the droppables under the pointer, a card and its column, when
 * the pointer moves and after a scroll during a pointer drag. Only droppables that take the
 * dragged card are re-measured: an element hit at the pointer is on screen, so its rect is the
 * one a fresh observer would report.
 */

/** The parts of a `@dnd-kit/dom` Droppable this uses. `refreshShape` measures the element now. */
export interface MeasurableDroppable {
  readonly disabled: boolean;
  readonly shape?: unknown;
  readonly refreshShape?: () => unknown;
  accepts(source: never): boolean;
}

const CARD_SELECTOR = '[data-testid="board-card"]';
const COLUMN_SELECTOR = '[data-testid="board-column"]';
/** Group by goal: a lane's cell of a column, the column-level droppable there (`data-drop-id`: `laneCellId`). */
const LANE_CELL_SELECTOR = '[data-testid="lane-cell"]';

/**
 * The droppable ids at a point, from the elements there (topmost first): a card, then its column
 * (in Group by goal, the lane cell under the pointer, whose id names its lane too).
 */
export const droppableIdsAt = (elements: readonly Element[]): string[] => {
  let card: string | null = null;
  let column: string | null = null;
  for (const el of elements) {
    if (card === null && el.matches(CARD_SELECTOR)) card = el.getAttribute("data-card-id");
    else if (column === null && el.matches(COLUMN_SELECTOR)) column = el.getAttribute("data-column");
    else if (column === null && el.matches(LANE_CELL_SELECTOR)) column = el.getAttribute("data-drop-id");
    if (card !== null && column !== null) break;
  }
  return [card, column].filter((id): id is string => id !== null);
};

/**
 * Re-measures the droppables with these ids that take `source`. Returns whether any shape changed
 * (`refreshShape` keeps the shape when the new one is equal), so the caller can recompute
 * collisions once.
 */
export const refreshShapes = (
  ids: readonly string[],
  droppable: (id: string) => MeasurableDroppable | undefined,
  source: unknown,
): boolean => {
  let changed = false;
  for (const id of ids) {
    const d = droppable(id);
    if (d === undefined || d.disabled || typeof d.refreshShape !== "function") continue;
    if (!d.accepts(source as never)) continue;
    const before = d.shape;
    d.refreshShape();
    if (d.shape !== before) changed = true;
  }
  return changed;
};
