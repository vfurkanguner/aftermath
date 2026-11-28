import "./board.css";
import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardCard as BoardCardData,
  type BoardColumn as BoardColumnId,
} from "@aftermath/contracts";
import { move } from "@dnd-kit/helpers";
import {
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  DragDropProvider,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
} from "@dnd-kit/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type BoardMeta,
  type ColumnLists,
  getBoardCard,
  getShownLists,
  holdLists,
  moveCard,
  setShownLists,
  shownPosition,
  useBoardCard,
} from "@/data/board";
import { useProject } from "@/data/store";
import { type BoardActions, BoardActionsContext } from "./board-context";
import { CARD_CLASS, CardFace } from "./board-card";
import { BoardColumn } from "./board-column";
import { BoardSettings } from "./board-settings";
import { CardDrawer, drawerFocusTarget } from "./card-drawer";
import { ConfirmDialog } from "./confirm-dialog";

/** The click that ends a pointer drag lands within this long of the drop; it opens nothing. */
const DRAG_CLICK_GUARD_MS = 250;
/** A pointer drag starts after this many pixels, so a click opens the drawer instead. */
const POINTER_ACTIVATION_PX = 4;
const HINT = "Drag a card to In Progress to start an agent on it.";
const INSTRUCTIONS =
  "To pick up a card, press Space or Enter. While dragging, use the arrow keys to move it within " +
  "a column and across columns. Press Space again to drop it, or Escape to cancel. Press Shift+F10 " +
  "for the card's menu. Click a card to open it.";
const STOP_TITLE = "Stop the agent?";
const STOP_CONFIRM = "Stop and move";
const stopText = (title: string): string =>
  `“${title}” is running. Moving it out of In Progress stops the agent.`;

type DndPlugins = NonNullable<Parameters<typeof DragDropProvider>[0]["plugins"]>;
type PluginList = Exclude<DndPlugins, (...args: never[]) => unknown>;
type DndSensors = NonNullable<Parameters<typeof DragDropProvider>[0]["sensors"]>;
type PointerOptions = NonNullable<Parameters<typeof PointerSensor.configure>[0]>;
type ConstraintsFn = Extract<NonNullable<PointerOptions["activationConstraints"]>, (...args: never[]) => unknown>;

/**
 * Pointer activation: a 4 px distance for a mouse or pen, so a click opens the drawer and does
 * not drag; touch keeps `@dnd-kit`'s press delay. `@dnd-kit/react` does not re-export the
 * constraint classes, so the distance class is taken from the sensor's own defaults (the one of
 * its default constraints without a `tolerance`). If that ever fails, the defaults stand.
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
const boardSensors = (): DndSensors => {
  if (sensors === null) {
    const pointer = pointerActivation();
    sensors = [pointer === null ? PointerSensor : PointerSensor.configure(pointer), KeyboardSensor] as DndSensors;
  }
  return sensors;
};

const label = (column: BoardColumnId): string => BOARD_COLUMN_LABELS[column];
const quoted = (title: string): string => `“${title}”`;

/** Moving this card to `toColumn` would stop its agent: ask first. */
const stopsAgent = (card: BoardCardData | undefined, toColumn: BoardColumnId): boolean =>
  card !== undefined &&
  card.column === "in_progress" &&
  toColumn !== "in_progress" &&
  (card.badge === "running" || card.badge === "needs-approval");

interface DragState {
  readonly cardId: string;
  readonly base: ColumnLists;
  readonly from: { column: BoardColumnId; index: number; count: number } | null;
  readonly release: () => void;
}

interface PendingConfirm {
  readonly cardId: string;
  readonly title: string;
  readonly toColumn: BoardColumnId;
  readonly toIndex: number;
  /** The shown lists already place the card there (a drop). */
  readonly applied: boolean;
  readonly release: () => void;
}

const sourceId = (event: { operation: { source: { id: unknown } | null } }): string | null => {
  const source = event.operation.source;
  return source === null ? null : String(source.id);
};

/** The card under the pointer while dragging. */
function OverlayCard({ projectId, id }: { projectId: string; id: string }) {
  const card = useBoardCard(projectId, id);
  if (card === undefined) return null;
  return (
    <div data-testid="board-card-overlay" className={`${CARD_CLASS} board-card-overlay`}>
      <CardFace card={card} />
    </div>
  );
}

function BoardHeader({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const project = useProject(projectId);
  return (
    <header className="shrink-0 px-4 pt-3 pb-2">
      <div className="flex items-center gap-3">
        <h2 data-testid="board-title" className="min-w-0 truncate text-[14px] font-medium text-text">
          {project?.name ?? "Board"}
        </h2>
        <span data-testid="board-running" className="text-[12px] text-text-muted tabular-nums">
          {`Running ${meta.runningAll}/${meta.maxRunning}`}
        </span>
        <div className="ml-auto">
          <BoardSettings projectId={projectId} maxRunning={meta.maxRunning} />
        </div>
      </div>
      <p data-testid="board-hint" className="mt-1 text-[12px] text-text-muted">
        {HINT}
      </p>
    </header>
  );
}

/** The board: header, five columns in a drag-and-drop context, the drawer and the stop confirm. */
export function BoardView({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const instructionsId = useId();
  const [drawerCardId, setDrawerCardId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const drag = useRef<DragState | null>(null);
  const lastDragEnd = useRef(-Infinity);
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
      confirmRef.current?.release();
    },
    [],
  );

  const askConfirm = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number, applied: boolean) => {
      const card = getBoardCard(projectId, cardId);
      confirmRef.current?.release();
      setConfirm({
        cardId,
        title: card?.title ?? "",
        toColumn,
        toIndex,
        applied,
        release: holdLists(projectId),
      });
    },
    [projectId],
  );

  /** Sends the move; a refusal because the agent runs turns into the confirm. */
  const commit = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number, applied: boolean) => {
      void moveCard(cardId, toColumn, toIndex, { applied, quietBusy: true }).then((outcome) => {
        if (!outcome.ok && outcome.tag === "CardBusy" && outcome.reason === "running") {
          askConfirm(cardId, toColumn, toIndex, false);
        }
      });
    },
    [askConfirm],
  );

  const requestMove = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number) => {
      if (stopsAgent(getBoardCard(projectId, cardId), toColumn)) askConfirm(cardId, toColumn, toIndex, false);
      else commit(cardId, toColumn, toIndex, false);
    },
    [projectId, askConfirm, commit],
  );

  const onConfirm = useCallback(() => {
    const c = confirmRef.current;
    if (c === null) return;
    setConfirm(null);
    // `moveCard` holds the lists itself before the dialog's hold is released.
    void moveCard(c.cardId, c.toColumn, c.toIndex, { applied: c.applied, confirmInterrupt: true });
    c.release();
  }, []);

  const onCancelConfirm = useCallback(() => {
    const c = confirmRef.current;
    if (c === null) return;
    setConfirm(null);
    // The card goes back where the server has it.
    c.release();
  }, []);

  const openDrawer = useCallback((cardId: string) => setDrawerCardId(cardId), []);
  const closeDrawer = useCallback(() => {
    const id = drawerCardId;
    setDrawerCardId(null);
    if (id !== null) drawerFocusTarget(rootRef.current, id)?.focus();
  }, [drawerCardId]);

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

  const onDragStart = useCallback(
    (event: DragStartEvent) => {
      const cardId = sourceId(event);
      if (cardId === null) return;
      drag.current?.release();
      const shown = getShownLists(projectId);
      drag.current = {
        cardId,
        base: { ...shown },
        from: shownPosition(projectId, cardId),
        release: holdLists(projectId),
      };
    },
    [projectId],
  );

  const onDragOver = useCallback(
    (event: DragOverEvent) => {
      if (event.operation.source?.type !== "card") return;
      const lists = getShownLists(projectId);
      const next = move(lists as unknown as Record<string, string[]>, event) as unknown as ColumnLists;
      if (next !== (lists as unknown)) setShownLists(projectId, next);
    },
    [projectId],
  );

  const onDragEnd = useCallback(
    (event: DragEndEvent) => {
      lastDragEnd.current = performance.now();
      const d = drag.current;
      drag.current = null;
      if (d === null) return;
      if (event.canceled) {
        setShownLists(projectId, d.base);
        d.release();
        return;
      }
      const to = shownPosition(projectId, d.cardId);
      const unchanged = to === null || (d.from !== null && to.column === d.from.column && to.index === d.from.index);
      if (to !== null && !unchanged) {
        if (stopsAgent(getBoardCard(projectId, d.cardId), to.column)) {
          askConfirm(d.cardId, to.column, to.index, true);
        } else {
          commit(d.cardId, to.column, to.index, true);
        }
      }
      d.release();
    },
    [projectId, askConfirm, commit],
  );

  // English announcements for the live region, with positions counted from 1.
  const plugins = useMemo<DndPlugins>(() => {
    const titleOf = (id: string): string => quoted(getBoardCard(projectId, id)?.title ?? "card");
    const where = (id: string): string => {
      const pos = shownPosition(projectId, id);
      return pos === null ? "" : ` In ${label(pos.column)}, position ${pos.index + 1} of ${pos.count}.`;
    };
    const announcements = {
      dragstart: (event: DragStartEvent) => {
        const id = sourceId(event);
        return id === null ? undefined : `Picked up ${titleOf(id)}.${where(id)}`;
      },
      dragover: (event: DragOverEvent) => {
        const id = sourceId(event);
        const target = event.operation.target;
        if (id === null || target === null || String(target.id) === id) return undefined;
        const targetId = String(target.id);
        if ((BOARD_COLUMNS as readonly string[]).includes(targetId)) {
          return `${titleOf(id)} is over ${label(targetId as BoardColumnId)}.`;
        }
        const pos = shownPosition(projectId, targetId);
        if (pos === null) return undefined;
        const from = shownPosition(projectId, id);
        const count = from !== null && from.column === pos.column ? pos.count : pos.count + 1;
        return `${titleOf(id)} moved to ${label(pos.column)}, position ${pos.index + 1} of ${count}.`;
      },
      dragend: (event: DragEndEvent) => {
        const id = sourceId(event);
        if (id === null) return undefined;
        if (event.canceled) {
          const from = drag.current?.from ?? null;
          return from === null
            ? `Cancelled. ${titleOf(id)} was not moved.`
            : `Cancelled. ${titleOf(id)} is back in ${label(from.column)}, position ${from.index + 1} of ${from.count}.`;
        }
        return `Dropped ${titleOf(id)}.${where(id)}`;
      },
    };
    const options = {
      id: `board-${instructionsId}`,
      announcements,
      screenReaderInstructions: { draggable: INSTRUCTIONS },
    };
    // `@dnd-kit/react` does not export the Accessibility plugin; it is the default plugin that
    // has no `configure` of its own. Configuring those (Cursor and PreventSelection take no
    // such options) sets the announcements without depending on the defaults' order.
    return ((defaults: PluginList): PluginList =>
      defaults.map((plugin) =>
        typeof plugin === "function" && !Object.prototype.hasOwnProperty.call(plugin, "configure")
          ? (plugin as unknown as { configure(o: object): typeof plugin }).configure(options)
          : plugin,
      )) as DndPlugins;
  }, [projectId, instructionsId]);

  return (
    <BoardActionsContext.Provider value={actions}>
      <div ref={rootRef} className="relative flex h-full min-h-0 flex-col">
        <BoardHeader projectId={projectId} meta={meta} />
        <p id={instructionsId} hidden>
          {INSTRUCTIONS}
        </p>
        <DragDropProvider
          sensors={boardSensors()}
          plugins={plugins}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragEnd={onDragEnd}
        >
          <div
            data-testid="board-columns"
            className="flex min-h-0 flex-1 items-stretch gap-3 overflow-x-auto overflow-y-hidden px-4 pb-4"
          >
            {BOARD_COLUMNS.map((column) => (
              <BoardColumn key={column} projectId={projectId} column={column} />
            ))}
          </div>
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
