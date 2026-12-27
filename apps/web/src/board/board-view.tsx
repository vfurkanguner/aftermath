import "./board.css";
import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  BOARD_DISPLAY_COLUMNS,
  type BoardCard as BoardCardData,
  type BoardColumn as BoardColumnId,
  type BoardColumnDef,
  isVerifyStage,
  resolveCardColumn,
} from "@aftermath/contracts";
import {
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
  DragDropProvider,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDragDropManager,
} from "@dnd-kit/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type BoardMeta,
  type DropIndicator,
  findBoardCardByKey,
  getBoardCard,
  isActiveGoal,
  getDropIndicator,
  getShownLists,
  holdLists,
  moveCard,
  previewPlacement,
  setDropIndicator,
  shownPosition,
  useBoardCard,
} from "@/data/board";
import { type BoardActions, BoardActionsContext } from "./board-context";
import { CARD_CLASS, CardFace, HANDLE_CLASS, cardElement } from "./board-card";
import { watchBoardMoves } from "./board-move-motion";
import { BoardColumn, LANE_DROP_PREFIX, laneDropId } from "./board-column";
import { useBoardColumns } from "@/data/board-columns";
import { BoardToolbar } from "./board-toolbar";
import { BoardJoinBanner } from "./board-join-banner";
import { E2eScriptBanner } from "./e2e-script-banner";
import {
  clearBoardFilters,
  clearCardFacets,
  getBoardFilter,
  getBoardView,
  getCardFacets,
  getGoalFilter,
  matchesGoal,
  passesFacets,
  revealPlan,
  setBoardFilter,
  useBoardView,
} from "./board-ui-store";
import { setOpenCardDrawer } from "@/shell/presence";
import { CardDrawer } from "./card-drawer";
import { clearCardDrawerRequest, useCardDrawerRequest } from "./card-drawer-request";
import { ConfirmDialog } from "./confirm-dialog";
import { droppableIdsAt, type MeasurableDroppable, refreshShapes } from "./drag-shapes";
import { crossesLane, GoalLanes, laneCellColumn } from "./goal-lanes";
import { shownLaneOf } from "./goal-view";
import { isOtherReviewColumn, placeInVerify, verifyIsUnified, verifyStageOf } from "./verify-drop";

/** The click that ends a pointer drag lands within this long of the drop; it opens nothing. */
const DRAG_CLICK_GUARD_MS = 250;
/** A pointer drag starts after this many pixels, so a click opens the drawer instead. */
const POINTER_ACTIVATION_PX = 4;
const INSTRUCTIONS =
  "To pick up a card, press Space or Enter. While dragging, use the arrow keys to move it within " +
  "a column and across columns. Press Space again to drop it, or Escape to cancel. Press Shift+F10 " +
  "for the card's menu. Click a card to open it.";
const STOP_TITLE = "Stop the agent?";
const STOP_CONFIRM = "Stop and move";

/**
 * Scrolls `el` into view inside the board's own scroll boxes only (the column strip sideways,
 * the column's card list up and down), never an ancestor of the board (the dock).
 */
const revealInBoard = (root: HTMLElement | null, el: HTMLElement | null): void => {
  if (root === null || el === null) return;
  const strip = root.querySelector<HTMLElement>('[data-testid="board-columns"]');
  const column = el.closest<HTMLElement>('[data-testid="board-column"]');
  const body = el.closest<HTMLElement>('[data-testid="board-column-body"]');
  // Goals 2: the swimlanes are one scroll box; their cell is not a column.
  if (strip === null) {
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
  if (column !== null) {
    const s = strip.getBoundingClientRect();
    const c = column.getBoundingClientRect();
    if (c.left < s.left) strip.scrollLeft -= s.left - c.left;
    else if (c.right > s.right) strip.scrollLeft += Math.min(c.right - s.right, c.left - s.left);
  }
  if (body !== null) {
    const b = body.getBoundingClientRect();
    const e = el.getBoundingClientRect();
    if (e.top < b.top) body.scrollTop -= b.top - e.top;
    else if (e.bottom > b.bottom) body.scrollTop += e.bottom - b.bottom;
  }
};
const stopText = (title: string): string =>
  `“${title}” is running. Moving it out of In progress stops the agent.`;

type DndPlugins = NonNullable<Parameters<typeof DragDropProvider>[0]["plugins"]>;
type PluginList = Exclude<DndPlugins, (...args: never[]) => unknown>;
type DndSensors = NonNullable<Parameters<typeof DragDropProvider>[0]["sensors"]>;
type PointerOptions = NonNullable<Parameters<typeof PointerSensor.configure>[0]>;
type ConstraintsFn = Extract<NonNullable<PointerOptions["activationConstraints"]>, (...args: never[]) => unknown>;

/**
 * Pointer activation: a 4 px distance for a mouse or pen, so a click opens the drawer and does
 * not drag; touch keeps `@dnd-kit`'s press delay. `@dnd-kit/react` does not re-export the
 * constraint classes, so the distance class is taken from the sensor's own defaults (the one of
 * its default constraints without a `tolerance`). If that fails, the defaults stand, and the
 * board says so in `data-pointer-activation="default"` for the tests to catch.
 */
const pointerActivation = (): PointerOptions | null => {
  try {
    const defaults = PointerSensor.defaults.activationConstraints;
    if (typeof defaults !== "function") return null;
    const fn = defaults as ConstraintsFn;
    const probe = fn(
      { pointerType: "mouse", target: document.createElement("div"), defaultPrevented: false } as unknown as PointerEvent,
      { handle: undefined, element: undefined } as unknown as Parameters<ConstraintsFn>[1],
    );
    const distance = probe?.find((c) => {
      const options = (c as unknown as { options?: object }).options;
      return options !== undefined && !("tolerance" in options);
    });
    if (distance === undefined) return null;
    const Distance = distance.constructor as new (options: { value: number }) => NonNullable<typeof distance>;
    return {
      activationConstraints: (event, source) =>
        event.pointerType === "touch" ? fn(event, source) : [new Distance({ value: POINTER_ACTIVATION_PX })],
    };
  } catch {
    return null;
  }
};

let sensors: DndSensors | null = null;
let pointerMode: "distance" | "default" = "default";
const boardSensors = (): DndSensors => {
  if (sensors === null) {
    const pointer = pointerActivation();
    pointerMode = pointer === null ? "default" : "distance";
    sensors = [pointer === null ? PointerSensor : PointerSensor.configure(pointer), KeyboardSensor] as DndSensors;
  }
  return sensors;
};

type Announcer = (event: never, manager: unknown) => string | undefined;
type Monitor = { addEventListener(name: string, listener: (event: never, manager: unknown) => void): () => void };
type PluginBase = new (manager: { monitor: Monitor }) => { destroy(): void };
/** `@dnd-kit`'s own debounce of the announcements of events that fire on every move. */
const MOVE_ANNOUNCE_DEBOUNCE_MS = 500;
const MOVE_EVENTS: ReadonlySet<string> = new Set(["dragover", "dragmove"]);
/** The live region's id prefix: `@dnd-kit`'s own, which the board's drag tests read. */
const ANNOUNCEMENT_ID_PREFIX = "dnd-kit-announcement";

/**
 * The board's live region, in place of `@dnd-kit`'s Accessibility plugin (phase 13 perf). That
 * plugin's one effect walks every registered draggable and reads each one's drag state, so it
 * reruns over the whole board each time a card registers: mounting 1 000 cards cost a quadratic
 * 140 ms of attribute reads in one task. The attributes it set are the card handle's own
 * (`role`, `tabIndex`, `aria-roledescription`, `aria-describedby`, `aria-pressed`); this keeps
 * the rest, the polite live region with the board's announcements. `Base` is the plugin base
 * class, taken from the Accessibility plugin itself (`@dnd-kit/react` exports neither).
 */
const boardAnnouncer = (Base: PluginBase, id: string, announcements: Record<string, Announcer>) =>
  class BoardAnnouncer extends Base {
    constructor(manager: { monitor: Monitor }) {
      super(manager);
      const region = document.createElement("div");
      region.id = `${ANNOUNCEMENT_ID_PREFIX}-${id}`;
      region.setAttribute("role", "status");
      region.setAttribute("aria-live", "polite");
      region.setAttribute("aria-atomic", "true");
      region.className = "sr-only";
      const text = document.createTextNode("");
      region.appendChild(text);
      document.body.append(region);
      let latest: string | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const say = (): void => {
        if (latest !== null && text.nodeValue !== latest) text.nodeValue = latest;
      };
      const offs = Object.entries(announcements).map(([name, announce]) =>
        manager.monitor.addEventListener(name, (event, m) => {
          const said = announce(event, m);
          if (said === undefined || said === text.nodeValue) return;
          latest = said;
          clearTimeout(timer);
          if (MOVE_EVENTS.has(name)) timer = setTimeout(say, MOVE_ANNOUNCE_DEBOUNCE_MS);
          else say();
        }),
      );
      const destroy = this.destroy.bind(this);
      this.destroy = () => {
        destroy();
        clearTimeout(timer);
        for (const off of offs) off();
        region.remove();
      };
    }
  };

const label = (column: BoardColumnId): string => BOARD_COLUMN_LABELS[column];
/**
 * Final review A-M1: logged when @dnd-kit's Accessibility plugin is not found among its defaults
 * (a release moved the string it is found by). Its quadratic default is then back (~140 ms at 1 000
 * cards); this line makes that loud instead of leaving it to the perf lane.
 */
const A11Y_PLUGIN_MISSING_LOG = "[board] @dnd-kit's Accessibility plugin was not found; its default announcer is back";
const quoted = (title: string): string => `“${title}”`;
const isColumnId = (id: string): id is BoardColumnId => (BOARD_COLUMNS as readonly string[]).includes(id);

/** Moving this card to `toColumn` would stop its agent: ask first. */
const stopsAgent = (card: BoardCardData | undefined, toColumn: BoardColumnId): boolean =>
  card !== undefined &&
  toColumn !== card.column &&
  ((card.column === "in_progress" && (card.badge === "running" || card.badge === "needs-approval")) ||
    (card.column === "review" && (card.badge === "reviewing" || card.badge === "needs-approval")));

interface DragState {
  readonly cardId: string;
  readonly from: { column: BoardColumnId; index: number; count: number } | null;
  readonly release: () => void;
}

interface PendingConfirm {
  readonly cardId: string;
  readonly title: string;
  readonly toColumn: BoardColumnId;
  readonly toIndex: number;
  readonly columnId?: string;
  readonly release: () => void;
}

type DragEventLike = DragOverEvent | DragMoveEvent | DragEndEvent;

const sourceId = (event: { operation: { source: { id: unknown } | null } }): string | null => {
  const source = event.operation.source;
  return source === null ? null : String(source.id);
};

/**
 * Where the dragged card would land, counted with the card itself left out.
 * - Over itself: where it is.
 * - Over a column (empty space): the end of that column.
 * - Over a card, by pointer: before it, or after it when the pointer is below its middle.
 * - Over a card, by keyboard: in the card's own column it takes the target's slot; in another
 *   column it goes before the target, or after it when the last step went down that column.
 */
const computeDrop = (
  projectId: string,
  event: DragEventLike,
  cardId: string,
  previous: DropIndicator | null,
  lanes: readonly BoardColumnDef[] | null = null,
): DropIndicator | null => {
  const at0 = computeStageDrop(projectId, event, cardId, previous);
  if (at0 === null || at0 === previous || lanes === null) return at0;
  // P7b custom columns: which of the stage's columns. A custom column's own body, else the column
  // of the card it lands by (its own when over itself), else the stage's first.
  const target = event.operation.target;
  const targetId = target === null ? "" : String(target.id);
  if (targetId.startsWith(LANE_DROP_PREFIX)) {
    const columnId = targetId.slice(LANE_DROP_PREFIX.length);
    // A test card kept in `test` over Verify's body: the column counts as review, so it is not named.
    return lanes.some((c) => c.id === columnId && c.countsAs === at0.column) ? { ...at0, columnId } : at0;
  }
  // A built-in column's body (its droppable id is its stage): that column, not the card's old one.
  const own = lanes.find((c) => c.id === targetId && c.countsAs === at0.column);
  if (own !== undefined) return { ...at0, columnId: own.id };
  const over = getBoardCard(projectId, targetId);
  const lane = over === undefined ? undefined : resolveCardColumn(lanes, over.column, over.columnId);
  return lane === undefined || lane.countsAs !== at0.column ? at0 : { ...at0, columnId: lane.id };
};

/** Where in the stage lists (see `computeDrop`): the stage and index, before P7b's columns. */
const computeStageDrop = (
  projectId: string,
  event: DragEventLike,
  cardId: string,
  previous: DropIndicator | null,
): DropIndicator | null => {
  const target = event.operation.target;
  if (target === null) return previous;
  const rawId = String(target.id);
  // A custom column's body counts as its stage's (its id is `lane:<column id>`).
  const targetId = rawId.startsWith(LANE_DROP_PREFIX) ? (laneStageOf(projectId, rawId.slice(LANE_DROP_PREFIX.length)) ?? rawId) : rawId;
  const shown = getShownLists(projectId);
  const from = shownPosition(projectId, cardId);
  if (targetId === cardId) return from === null ? null : { cardId, column: from.column, index: from.index };
  // Group by goal: a cell or card of another lane is refused (a drag never changes a card's goal).
  if (getBoardView(projectId) === "goals") {
    const dragged = getBoardCard(projectId, cardId);
    const over = getBoardCard(projectId, targetId);
    // The lanes the cards are shown in: a card whose goal has no lane (archived) is under "No goal".
    const isLane = (goalId: string) => {
      const goal = getBoardCard(projectId, goalId);
      return goal !== undefined && isActiveGoal(goal);
    };
    const lane = (c: BoardCardData) => shownLaneOf(c, isLane);
    // Refused: the card's own place (a drop there moves nothing), not the last cell the pointer
    // crossed on its way (a drop released over another lane would land there).
    if (dragged !== undefined && crossesLane(targetId, lane(dragged), over === undefined ? null : lane(over))) {
      return from === null ? null : { cardId, column: from.column, index: from.index };
    }
  }
  // In a unified Verify a drag never changes review to test or back (`verify-drop.ts`).
  const lanes = lanesOf(projectId);
  const byGoal = getBoardView(projectId) === "goals";
  const overCard = getBoardCard(projectId, targetId);
  const targetLane =
    lanes === null || byGoal
      ? undefined
      : overCard === undefined
        ? lanes.find((c) => laneDropId(c) === rawId)
        : resolveCardColumn(lanes, overCard.column, overCard.columnId);
  const inVerify = verifyIsUnified(lanes, byGoal) && !isOtherReviewColumn(lanes, targetLane);
  // A column, or a swimlane's cell of one (Goals 2): the end of that column.
  const rawDropColumn = isColumnId(targetId) ? targetId : laneCellColumn(targetId);
  if (rawDropColumn !== null) {
    const dropColumn = inVerify && rawDropColumn === "review" ? verifyStageOf(from?.column) : rawDropColumn;
    return { cardId, column: dropColumn, index: shown[dropColumn].filter((id) => id !== cardId).length };
  }
  const at = shownPosition(projectId, targetId);
  if (at === null) return previous;
  const place = (index: number): DropIndicator => {
    const here: DropIndicator = { cardId, column: at.column, index };
    return inVerify ? placeInVerify(here, from?.column, shown.review.filter((id) => id !== cardId).length) : here;
  };
  const without = shown[at.column].filter((id) => id !== cardId);
  const slot = without.indexOf(targetId);
  if (event.operation.activatorEvent instanceof KeyboardEvent) {
    if (from !== null && from.column === at.column) {
      return place(at.index > from.index ? slot + 1 : slot);
    }
    const down = previous !== null && previous.column === at.column && previous.index <= slot;
    return place(down ? slot + 1 : slot);
  }
  const point = event.operation.shape?.current.center ?? event.operation.position.current;
  const below = target.shape !== null && target.shape !== undefined && point.y > target.shape.center.y;
  return place(below ? slot + 1 : slot);
};

/** P7b: the stage a custom column counts as, from the board's columns (set while a board is shown). */
const shownLanes = new Map<string, readonly BoardColumnDef[]>();
const lanesOf = (projectId: string): readonly BoardColumnDef[] | null => shownLanes.get(projectId) ?? null;
const laneStageOf = (projectId: string, columnId: string): BoardColumnId | null =>
  lanesOf(projectId)?.find((c) => c.id === columnId)?.countsAs ?? null;

/** The card under the pointer while dragging. */
function OverlayCard({ projectId, id }: { projectId: string; id: string }) {
  const card = useBoardCard(projectId, id);
  if (card === undefined) return null;
  return (
    <div data-testid="board-card-overlay" className={`${CARD_CLASS} board-card-overlay`}>
      <div className={HANDLE_CLASS}>
        <CardFace card={card} />
      </div>
    </div>
  );
}

/**
 * Follows the pointer inside one target (above or below a card's middle). Listens on the
 * manager directly: the provider's `onDragMove` would schedule a React transition per move.
 */
function DragMoveWatcher({ projectId, dragging }: { projectId: string; dragging: () => string | null }) {
  const manager = useDragDropManager();
  useEffect(() => {
    if (manager === null) return;
    /**
     * Card e695cef2 (see `drag-shapes.ts`): re-measures the card and column at `point`. Returns
     * whether a shape changed.
     */
    const refreshAt = (point: { x: number; y: number }): boolean => {
      const { source, status } = manager.dragOperation;
      if (!status.dragging || source === null) return false;
      const doc = source.element?.ownerDocument ?? document;
      const ids = droppableIdsAt(doc.elementsFromPoint(point.x, point.y));
      const droppable = (id: string) => manager.registry.droppables.get(id) as MeasurableDroppable | undefined;
      return refreshShapes(ids, droppable, source);
    };
    // With a held pointer `@dnd-kit` does not recompute the collisions for a changed shape (its
    // collision pass skips a position it has already seen): forced here.
    const refreshUnderPointer = (): void => {
      if (refreshAt(manager.dragOperation.position.current)) manager.collisionObserver.forceUpdate();
    };
    const isPointerDrag = (): boolean =>
      dragging() !== null && !(manager.dragOperation.activatorEvent instanceof KeyboardEvent);

    // A scroll moves what is under a held pointer. Measured after the scroll's frame and once
    // more a frame later, when a card scrolled in has rendered past its placeholder size.
    let frames: number[] = [];
    const cancelFrames = (): void => {
      for (const f of frames) cancelAnimationFrame(f);
      frames = [];
    };
    const onScroll = (): void => {
      if (!isPointerDrag() || frames.length > 0) return;
      const first = requestAnimationFrame(() => {
        refreshUnderPointer();
        const second = requestAnimationFrame(() => {
          frames = [];
          if (isPointerDrag()) refreshUnderPointer();
        });
        frames = [second];
      });
      frames = [first];
    };
    const scrollOptions = { capture: true, passive: true } as const;
    document.addEventListener("scroll", onScroll, scrollOptions);

    // Coalesce high-frequency pointer `dragmove` layout reads (`elementsFromPoint` +
    // `getBoundingClientRect`) to once per animation frame while keeping the pure-JS drop
    // indicator synchronous so fast sub-frame releases never observe a stale slot.
    let moveFrame = 0;
    let pendingPoint: { x: number; y: number } | null = null;
    const cancelMove = (): void => {
      if (moveFrame !== 0) {
        cancelAnimationFrame(moveFrame);
        moveFrame = 0;
      }
      pendingPoint = null;
    };
    const flushRefresh = (): void => {
      moveFrame = 0;
      const point = pendingPoint;
      pendingPoint = null;
      if (point === null || !isPointerDrag()) return;
      if (refreshAt(point)) manager.collisionObserver.forceUpdate();
    };
    const offMove = manager.monitor.addEventListener("dragmove", (event: DragMoveEvent) => {
      const cardId = dragging();
      if (cardId === null || event.operation.activatorEvent instanceof KeyboardEvent) return;
      const { to, by } = event;
      const from = event.operation.position.current;
      pendingPoint = to ?? { x: from.x + (by?.x ?? 0), y: from.y + (by?.y ?? 0) };
      if (moveFrame === 0) moveFrame = requestAnimationFrame(flushRefresh);
      setDropIndicator(projectId, computeDrop(projectId, event, cardId, getDropIndicator(projectId), lanesOf(projectId)));
    });
    const offEnd = manager.monitor.addEventListener("dragend", () => {
      cancelMove();
      cancelFrames();
    });
    return () => {
      offMove();
      offEnd();
      cancelMove();
      cancelFrames();
      document.removeEventListener("scroll", onScroll, scrollOptions);
    };
  }, [manager, projectId, dragging]);
  return null;
}

/** The board: header, six columns in a drag-and-drop context, the drawer and the stop confirm. */
export function BoardView({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const instructionsId = useId();
  const [drawerCardId, setDrawerCardId] = useState<string | null>(null);
  // The Spotlight's "open this card" (phase 10): taken once, by nonce, when it names this board.
  const drawerRequest = useCardDrawerRequest(projectId);
  // Taken once the board's snapshot is ready; a card the snapshot no longer holds (deleted while
  // the Spotlight showed its hit) opens nothing.
  const boardReady = meta.state === "ready";
  useEffect(() => {
    if (drawerRequest === null || !boardReady) return;
    const cardId =
      drawerRequest.cardKey !== undefined
        ? findBoardCardByKey(projectId, drawerRequest.cardKey)?.id
        : drawerRequest.cardId;
    if (cardId !== undefined && getBoardCard(projectId, cardId) !== undefined) setDrawerCardId(cardId);
    clearCardDrawerRequest(projectId, drawerRequest.nonce);
  }, [drawerRequest, projectId, boardReady]);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const drag = useRef<DragState | null>(null);
  const lastDragEnd = useRef(-Infinity);
  /**
   * The drag that just ended, as the board's own end handler saw it: the live region's "Dropped"
   * line reads it when that handler has already cleared the live drag (the two listen to the same
   * event, and their order is the library's).
   */
  const ended = useRef<{ readonly cardId: string; readonly from: DragState["from"]; readonly to: DropIndicator | null } | null>(null);
  const confirmRef = useRef<PendingConfirm | null>(null);
  confirmRef.current = confirm;
  // The dialog keeps its text while it closes.
  const confirmTitle = useRef("");
  if (confirm !== null) confirmTitle.current = confirm.title;

  // A board that goes away with a dialog or a drag open releases what it held.
  useEffect(
    () => () => {
      drag.current?.release();
      drag.current = null;
      setDropIndicator(projectId, null);
      confirmRef.current?.release();
    },
    [projectId],
  );

  const focusCard = useCallback((cardId: string) => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) cardElement(rootRef.current, cardId)?.focus();
    });
  }, []);

  /** Asks before stopping an agent; the card shows at its new place while the dialog is open. */
  const askConfirm = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number, columnId?: string) => {
      const card = getBoardCard(projectId, cardId);
      confirmRef.current?.release();
      const release = holdLists(projectId);
      previewPlacement(projectId, cardId, toColumn, toIndex);
      setConfirm({ cardId, title: card?.title ?? "", toColumn, toIndex, ...(columnId === undefined ? {} : { columnId }), release });
    },
    [projectId],
  );

  /** Sends the move; a refusal because the agent runs turns into the confirm, without a jump. */
  const commit = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number, columnId?: string) => {
      void moveCard(cardId, toColumn, toIndex, {
        onBusyRunning: () => askConfirm(cardId, toColumn, toIndex, columnId),
        ...(columnId === undefined ? {} : { columnId }),
      }).then(() => focusCard(cardId));
    },
    [askConfirm, focusCard],
  );

  const requestMove = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number) => {
      if (stopsAgent(getBoardCard(projectId, cardId), toColumn)) askConfirm(cardId, toColumn, toIndex);
      else commit(cardId, toColumn, toIndex);
    },
    [projectId, askConfirm, commit],
  );

  const onConfirm = useCallback(() => {
    const c = confirmRef.current;
    if (c === null) return;
    setConfirm(null);
    // The move's placement is in place before the dialog's hold is released: no jump.
    void moveCard(c.cardId, c.toColumn, c.toIndex, { confirmInterrupt: true, ...(c.columnId === undefined ? {} : { columnId: c.columnId }) }).then(() =>
      focusCard(c.cardId),
    );
    c.release();
  }, [focusCard]);

  const onCancelConfirm = useCallback(() => {
    const c = confirmRef.current;
    if (c === null) return;
    setConfirm(null);
    // The card goes back where the server has it.
    c.release();
    focusCard(c.cardId);
  }, [focusCard]);

  const openDrawer = useCallback((cardId: string) => setDrawerCardId(cardId), []);
  const reveal = useCallback(
    (cardId: string, focus: boolean) => {
      const show = (): void => {
        const el = cardElement(rootRef.current, cardId);
        revealInBoard(rootRef.current, el);
        if (focus) el?.focus({ preventScroll: true });
      };
      // A card the filter hides is `display: none`: scrolling to it or focusing it does nothing.
      const card = getBoardCard(projectId, cardId);
      const goalOk = matchesGoal(card?.parentId, getGoalFilter(projectId)) && passesFacets(card, getCardFacets(projectId));
      const plan = revealPlan(card?.title ?? "", getBoardFilter(projectId), focus, goalOk);
      if (plan === "skip") return;
      if (plan === "show") {
        show();
        return;
      }
      clearBoardFilters(projectId);
      // After the cards the filter hid are back on screen.
      requestAnimationFrame(show);
    },
    [projectId],
  );
  // Cloud 4b (presence): the open drawer is reported, so others see who looks at the card.
  useEffect(() => {
    setOpenCardDrawer(projectId, drawerCardId);
    return () => setOpenCardDrawer(projectId, null);
  }, [projectId, drawerCardId]);
  const closeDrawer = useCallback(() => {
    const id = drawerCardId;
    setDrawerCardId(null);
    if (id === null) return;
    // The card, or the board itself when the card is gone (deleted).
    const target = cardElement(rootRef.current, id) ?? rootRef.current;
    target?.focus();
  }, [drawerCardId]);

  // A card moved by an agent slides to its column (never one the owner drags: see the module).
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    return watchBoardMoves(projectId, root, () => drag.current !== null || performance.now() - lastDragEnd.current < DRAG_CLICK_GUARD_MS);
  }, [projectId]);

  const actions = useMemo<BoardActions>(
    () => ({
      projectId,
      requestMove,
      openDrawer,
      justDragged: () => performance.now() - lastDragEnd.current < DRAG_CLICK_GUARD_MS,
      instructionsId,
    }),
    [projectId, requestMove, openDrawer, instructionsId],
  );

  const draggingId = useCallback(() => drag.current?.cardId ?? null, []);

  const onDragStart = useCallback(
    (event: DragStartEvent) => {
      const cardId = sourceId(event);
      if (cardId === null) return;
      drag.current?.release();
      // Filter-hidden cards still hold their slots: a drop index (and a keyboard drag's arrows)
      // would count cards the owner cannot see. A drag shows the whole board (the goal filter too),
      // except in Group by goal: there the goal filter only hides other lanes, which a drag never
      // reaches, and bringing them back would move the lanes under the pointer.
      if (getBoardView(projectId) === "goals") {
        setBoardFilter(projectId, "");
        clearCardFacets(projectId);
      }
      else clearBoardFilters(projectId);
      const from = shownPosition(projectId, cardId);
      drag.current = { cardId, from, release: holdLists(projectId) };
      setDropIndicator(projectId, from === null ? null : { cardId, column: from.column, index: from.index });
    },
    [projectId],
  );

  // No list changes during a drag: only the indicator moves. Preventing the event also stops
  // `@dnd-kit`'s optimistic sorting from moving card elements behind React's back.
  const onDragOver = useCallback(
    (event: DragOverEvent) => {
      event.preventDefault();
      const d = drag.current;
      if (d === null) return;
      setDropIndicator(projectId, computeDrop(projectId, event, d.cardId, getDropIndicator(projectId), lanesOf(projectId)));
    },
    [projectId],
  );

  const onDragEnd = useCallback(
    (event: DragEndEvent) => {
      lastDragEnd.current = performance.now();
      const d = drag.current;
      drag.current = null;
      const to = getDropIndicator(projectId);
      setDropIndicator(projectId, null);
      if (d === null) return;
      ended.current = { cardId: d.cardId, from: d.from, to };
      // P7b: within one stage, a move to another of its columns is a move too.
      const lanes = lanesOf(projectId);
      const dragged = getBoardCard(projectId, d.cardId);
      const fromLane = lanes === null || dragged === undefined ? undefined : resolveCardColumn(lanes, dragged.column, dragged.columnId)?.id;
      const laneChanged = to?.columnId !== undefined && to.columnId !== fromLane;
      const moved =
        !event.canceled &&
        to !== null &&
        to.cardId === d.cardId &&
        (d.from === null || to.column !== d.from.column || to.index !== d.from.index || laneChanged);
      if (moved) {
        if (stopsAgent(dragged, to.column)) askConfirm(d.cardId, to.column, to.index, to.columnId);
        else commit(d.cardId, to.column, to.index, to.columnId);
      }
      d.release();
    },
    [projectId, askConfirm, commit],
  );

  // English announcements for the live region, with positions counted from 1.
  const plugins = useMemo<DndPlugins>(() => {
    const titleOf = (id: string): string => quoted(getBoardCard(projectId, id)?.title ?? "card");
    const at = (column: BoardColumnId, index: number, cardId: string): string => {
      const shown = getShownLists(projectId);
      const others = (c: BoardColumnId): number => shown[c].filter((id) => id !== cardId).length;
      // Verify shows its test cards under its review cards: one column, one count.
      const unified = isVerifyStage(column) && verifyIsUnified(lanesOf(projectId), getBoardView(projectId) === "goals");
      const above = unified && column === "test" ? others("review") : 0;
      const total = unified ? others("review") + others("test") : others(column);
      return `${label(column)}, position ${above + index + 1} of ${total + 1}`;
    };
    const announcements = {
      dragstart: (event: DragStartEvent) => {
        const id = sourceId(event);
        if (id === null) return undefined;
        const pos = shownPosition(projectId, id);
        return pos === null
          ? `Picked up ${titleOf(id)}.`
          : `Picked up ${titleOf(id)}. In ${at(pos.column, pos.index, id)}.`;
      },
      dragover: (event: DragOverEvent) => {
        const id = sourceId(event);
        if (id === null) return undefined;
        // Runs before the board's own handler: the same computation it is about to make.
        const next = computeDrop(projectId, event, id, getDropIndicator(projectId), lanesOf(projectId));
        if (next === null) return undefined;
        // Still the card's own starting slot (the first dragover fires with the dragstart): say
        // nothing, so "Picked up …" is not overwritten.
        const from = drag.current?.from ?? shownPosition(projectId, id);
        if (from !== null && from.column === next.column && from.index === next.index) return undefined;
        return `${titleOf(id)} will go to ${at(next.column, next.index, id)}.`;
      },
      dragend: (event: DragEndEvent) => {
        const id = sourceId(event);
        if (id === null) return undefined;
        // Live while the board's end handler has not run yet; else what that handler saw.
        const live = drag.current;
        const done = live === null && ended.current?.cardId === id ? ended.current : null;
        const from = live !== null ? live.from : (done?.from ?? null);
        const to = live !== null ? getDropIndicator(projectId) : (done?.to ?? null);
        if (event.canceled || to === null) {
          return from === null
            ? `Cancelled. ${titleOf(id)} was not moved.`
            : `Cancelled. ${titleOf(id)} is back in ${at(from.column, from.index, id)}.`;
        }
        return `Dropped ${titleOf(id)} in ${at(to.column, to.index, id)}.`;
      },
    };
    const options = {
      id: `board-${instructionsId}`,
      announcements,
      screenReaderInstructions: { draggable: INSTRUCTIONS },
    };
    // `@dnd-kit/react` does not export the Accessibility plugin. It is the default plugin whose
    // code sets `aria-roledescription` (a string no minifier renames); it is replaced by the
    // board's own announcer (above). Should it not be found, the old way stands: configuring the
    // defaults without a `configure` of their own (Cursor and PreventSelection take no such
    // options) sets the announcements without depending on the defaults' order.
    const isAccessibility = (plugin: unknown): plugin is PluginBase =>
      typeof plugin === "function" &&
      !Object.prototype.hasOwnProperty.call(plugin, "configure") &&
      Function.prototype.toString.call(plugin).includes("aria-roledescription");
    return ((defaults: PluginList): PluginList => {
      const found = defaults.find(isAccessibility);
      if (found !== undefined) {
        const announcer = boardAnnouncer(Object.getPrototypeOf(found) as PluginBase, options.id, announcements as unknown as Record<string, Announcer>);
        return defaults.map((plugin) => (plugin === found ? (announcer as unknown as typeof plugin) : plugin));
      }
      console.error(A11Y_PLUGIN_MISSING_LOG);
      return defaults.map((plugin) =>
        typeof plugin === "function" && !Object.prototype.hasOwnProperty.call(plugin, "configure")
          ? (plugin as unknown as { configure(o: object): typeof plugin }).configure(options)
          : plugin,
      );
    }) as DndPlugins;
  }, [projectId, instructionsId]);

  const boardSensorList = boardSensors();
  const view = useBoardView(projectId);
  // P7b: the board's own columns, when it has them; else the fixed ones, as before.
  const boardColumns = useBoardColumns(projectId);
  const lanes = boardColumns.custom ? boardColumns.columns : null;
  useEffect(() => {
    if (lanes === null) shownLanes.delete(projectId);
    else shownLanes.set(projectId, lanes);
    return () => {
      shownLanes.delete(projectId);
    };
  }, [projectId, lanes]);
  return (
    <BoardActionsContext.Provider value={actions}>
      <div
        ref={rootRef}
        tabIndex={-1}
        data-pointer-activation={pointerMode}
        className="board-root relative flex h-full min-h-0 flex-col outline-none"
      >
        <BoardToolbar projectId={projectId} meta={meta} onReveal={reveal} />
        <BoardJoinBanner projectId={projectId} />
        <E2eScriptBanner projectId={projectId} />
        <p id={instructionsId} hidden>
          {INSTRUCTIONS}
        </p>
        <DragDropProvider
          sensors={boardSensorList}
          plugins={plugins}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragEnd={onDragEnd}
        >
          <DragMoveWatcher projectId={projectId} dragging={draggingId} />
          {view === "goals" ? (
            <GoalLanes projectId={projectId} />
          ) : (
            <div
              data-testid="board-columns"
              data-custom-columns={lanes === null ? undefined : "true"}
              className="board-columns flex min-h-0 flex-1 items-stretch gap-3 overflow-x-auto overflow-y-hidden px-4 pt-3.5"
            >
              {lanes === null
                ? BOARD_DISPLAY_COLUMNS.map((column) => <BoardColumn key={column} projectId={projectId} column={column} />)
                : lanes.map((lane) => <BoardColumn key={lane.id} projectId={projectId} column={lane.countsAs} lane={lane} lanes={lanes} />)}
            </div>
          )}
          <DragOverlay>
            {(source) => <OverlayCard projectId={projectId} id={String(source.id)} />}
          </DragOverlay>
        </DragDropProvider>
        {drawerCardId !== null ? (
          <CardDrawer key={drawerCardId} projectId={projectId} cardId={drawerCardId} onClose={closeDrawer} />
        ) : null}
        <ConfirmDialog
          open={confirm !== null}
          title={STOP_TITLE}
          description={stopText(confirmTitle.current)}
          confirmLabel={STOP_CONFIRM}
          danger
          testId="confirm-dialog"
          onConfirm={onConfirm}
          onCancel={onCancelConfirm}
        />
      </div>
    </BoardActionsContext.Provider>
  );
}
