import "./board.css";
import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardCard as BoardCardData,
  type BoardColumn as BoardColumnId,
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
  getBoardCard,
  getDropIndicator,
  getShownLists,
  holdLists,
  moveCard,
  previewPlacement,
  resumeAllPaused,
  retryBoard,
  setAutoPull,
  setDropIndicator,
  shownPosition,
  useBoardCard,
} from "@/data/board";
import { RunLamp } from "@/components/run-lamp";
import { useProject } from "@/data/store";
import { Switch } from "@/components/ui/switch";
import { type BoardActions, BoardActionsContext } from "./board-context";
import { CARD_CLASS, CardFace, HANDLE_CLASS, cardElement } from "./board-card";
import { BoardColumn } from "./board-column";
import { BoardSettings, OrphanWorktrees } from "./board-settings";
import { CardDrawer } from "./card-drawer";
import { clearCardDrawerRequest, useCardDrawerRequest } from "./card-drawer-request";
import { ConfirmDialog } from "./confirm-dialog";
import { GitStatusLine } from "./git-status-line";
import { NeedsYouStrip } from "./needs-you-strip";

/** The click that ends a pointer drag lands within this long of the drop; it opens nothing. */
const DRAG_CLICK_GUARD_MS = 250;
/** A pointer drag starts after this many pixels, so a click opens the drawer instead. */
const POINTER_ACTIVATION_PX = 4;
const HINT = "Drag a card to In progress to start an agent on it.";
const INSTRUCTIONS =
  "To pick up a card, press Space or Enter. While dragging, use the arrow keys to move it within " +
  "a column and across columns. Press Space again to drop it, or Escape to cancel. Press Shift+F10 " +
  "for the card's menu. Click a card to open it.";
const STOP_TITLE = "Stop the agent?";
const STOP_CONFIRM = "Stop and move";
const STALE_TEXT = "The board may be out of date: its live updates stopped.";
const needsApprovalText = (n: number): string => `${n} need${n === 1 ? "s" : ""} approval`;

/**
 * Scrolls `el` into view inside the board's own scroll boxes only (the column strip sideways,
 * the column's card list up and down), never an ancestor of the board (the dock).
 */
const revealInBoard = (root: HTMLElement | null, el: HTMLElement | null): void => {
  if (root === null || el === null) return;
  const strip = root.querySelector<HTMLElement>('[data-testid="board-columns"]');
  const column = el.closest<HTMLElement>('[data-testid="board-column"]');
  const body = el.closest<HTMLElement>('[data-testid="board-column-body"]');
  if (strip !== null && column !== null) {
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
): DropIndicator | null => {
  const target = event.operation.target;
  if (target === null) return previous;
  const targetId = String(target.id);
  const shown = getShownLists(projectId);
  const from = shownPosition(projectId, cardId);
  if (targetId === cardId) return from === null ? null : { cardId, column: from.column, index: from.index };
  if (isColumnId(targetId)) {
    return { cardId, column: targetId, index: shown[targetId].filter((id) => id !== cardId).length };
  }
  const at = shownPosition(projectId, targetId);
  if (at === null) return previous;
  const without = shown[at.column].filter((id) => id !== cardId);
  const slot = without.indexOf(targetId);
  if (event.operation.activatorEvent instanceof KeyboardEvent) {
    if (from !== null && from.column === at.column) {
      return { cardId, column: at.column, index: at.index > from.index ? slot + 1 : slot };
    }
    const down = previous !== null && previous.column === at.column && previous.index <= slot;
    return { cardId, column: at.column, index: down ? slot + 1 : slot };
  }
  const point = event.operation.shape?.current.center ?? event.operation.position.current;
  const below = target.shape !== null && target.shape !== undefined && point.y > target.shape.center.y;
  return { cardId, column: at.column, index: below ? slot + 1 : slot };
};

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
    return manager.monitor.addEventListener("dragmove", (event: DragMoveEvent) => {
      const cardId = dragging();
      if (cardId === null || event.operation.activatorEvent instanceof KeyboardEvent) return;
      setDropIndicator(projectId, computeDrop(projectId, event, cardId, getDropIndicator(projectId)));
    });
  }, [manager, projectId, dragging]);
  return null;
}

const AUTO_PULL_COPY = "Auto-pull from Todo";
export const AUTO_PULL_UNREAD_COPY = "Couldn't read auto-pull.";

/**
 * "Auto-pull from Todo" (C1 dispatcher): on, Todo cards start by themselves, in order, when a
 * slot is free and their dependencies are in. The value comes with each board snapshot, so a
 * change from another window shows here too; off and disabled until the first one. If the live
 * updates fail before it is known, the switch says so and offers Retry.
 */
export function AutoPullToggle({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const [busy, setBusy] = useState(false);
  const onChange = useCallback(
    (next: boolean) => {
      setBusy(true);
      void setAutoPull(projectId, next).then(() => setBusy(false));
    },
    [projectId],
  );
  const unread = meta.autoPull === null && meta.stale;
  return (
    <span className="flex shrink-0 items-center gap-2 text-[12px] text-text-muted">
      {unread ? (
        <span data-testid="board-auto-pull-error" role="status" className="flex items-center gap-1.5">
          {AUTO_PULL_UNREAD_COPY}
          <button
            type="button"
            data-testid="board-auto-pull-retry"
            onClick={() => retryBoard(projectId)}
            className="h-6 rounded border border-border px-2 text-[12px] text-text hover:bg-surface-2"
          >
            Retry
          </button>
        </span>
      ) : null}
      <label className="flex items-center gap-2">
        <span aria-hidden="true">{AUTO_PULL_COPY}</span>
        <Switch
          data-testid="board-auto-pull"
          data-checked={meta.autoPull === true ? "true" : "false"}
          aria-label={AUTO_PULL_COPY}
          checked={meta.autoPull === true}
          disabled={meta.autoPull === null || busy}
          onCheckedChange={onChange}
        />
      </label>
    </span>
  );
}

export const resumeAllPausedText = (count: number): string => `Resume all paused (${count})`;

/**
 * 2026-12-07 "Resume all paused": shown while two or more runs of one account wait on a retry or
 * its rate-limit reset. Each starts as soon as a slot is free; one still limited is paused again.
 */
function ResumeAllPaused({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const [busy, setBusy] = useState(false);
  const paused = meta.paused;
  if (paused === null) return null;
  return (
    <button
      type="button"
      data-testid="board-resume-all-paused"
      data-count={paused.count}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void resumeAllPaused(projectId, paused.accountId).then(() => setBusy(false));
      }}
      className="h-6 shrink-0 rounded border border-border px-2 text-[12px] text-text hover:bg-surface-2 disabled:opacity-50"
    >
      {resumeAllPausedText(paused.count)}
    </button>
  );
}

function BoardHeader({
  projectId,
  meta,
  onReveal,
}: {
  projectId: string;
  meta: BoardMeta;
  onReveal: (cardId: string, focus: boolean) => void;
}) {
  const project = useProject(projectId);
  // A card that newly needs approval is scrolled into view (never focused: the owner may be typing).
  const seen = useRef(meta.needsApproval);
  useEffect(() => {
    if (meta.needsApproval > seen.current && meta.firstNeedsApproval !== null) onReveal(meta.firstNeedsApproval, false);
    seen.current = meta.needsApproval;
  }, [meta.needsApproval, meta.firstNeedsApproval, onReveal]);
  return (
    <header className="shrink-0 px-4 pt-3 pb-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 data-testid="board-title" className="min-w-0 truncate text-[14px] font-medium text-text">
          {project?.name ?? "Board"}
        </h2>
        <span data-testid="board-running" className="shrink-0 font-mono text-[12px] text-text-muted tabular-nums">
          {`Running ${meta.runningAll} of ${meta.maxRunning}`}
        </span>
        {meta.needsApproval > 0 && meta.firstNeedsApproval !== null ? (
          <button
            type="button"
            data-testid="board-needs-approval"
            data-count={meta.needsApproval}
            onClick={() => onReveal(meta.firstNeedsApproval as string, true)}
            className="flex h-6 shrink-0 items-center gap-1.5 rounded px-1 text-[12px] text-text hover:bg-surface-2"
          >
            <RunLamp state="needs-you" aria-hidden="true" />
            {needsApprovalText(meta.needsApproval)}
          </button>
        ) : null}
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <OrphanWorktrees projectId={projectId} />
          <ResumeAllPaused projectId={projectId} meta={meta} />
          <AutoPullToggle projectId={projectId} meta={meta} />
          <BoardSettings projectId={projectId} maxRunning={meta.maxRunning} />
        </div>
      </div>
      <GitStatusLine projectId={projectId} git={meta.git} mergeQueue={meta.mergeQueue} />
      <NeedsYouStrip projectId={projectId} cardIds={meta.needsYou} />
      <p data-testid="board-hint" className="mt-1 text-[12px] text-text-muted">
        {HINT}
      </p>
      {meta.stale ? (
        <div
          data-testid="board-stale"
          role="status"
          className="mt-2 flex items-center gap-2 rounded-md border border-border bg-surface-2 px-3 py-1.5 text-[12px] text-text-muted"
        >
          <span>{STALE_TEXT}</span>
          <button
            type="button"
            data-testid="board-stale-retry"
            onClick={() => retryBoard(projectId)}
            className="ml-auto h-6 rounded border border-border px-2 text-[12px] text-text hover:bg-surface"
          >
            Retry
          </button>
        </div>
      ) : null}
    </header>
  );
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
    if (getBoardCard(projectId, drawerRequest.cardId) !== undefined) setDrawerCardId(drawerRequest.cardId);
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
    (cardId: string, toColumn: BoardColumnId, toIndex: number) => {
      const card = getBoardCard(projectId, cardId);
      confirmRef.current?.release();
      const release = holdLists(projectId);
      previewPlacement(projectId, cardId, toColumn, toIndex);
      setConfirm({ cardId, title: card?.title ?? "", toColumn, toIndex, release });
    },
    [projectId],
  );

  /** Sends the move; a refusal because the agent runs turns into the confirm, without a jump. */
  const commit = useCallback(
    (cardId: string, toColumn: BoardColumnId, toIndex: number) => {
      void moveCard(cardId, toColumn, toIndex, {
        onBusyRunning: () => askConfirm(cardId, toColumn, toIndex),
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
    void moveCard(c.cardId, c.toColumn, c.toIndex, { confirmInterrupt: true }).then(() => focusCard(c.cardId));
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
  const reveal = useCallback((cardId: string, focus: boolean) => {
    const el = cardElement(rootRef.current, cardId);
    revealInBoard(rootRef.current, el);
    if (focus) el?.focus({ preventScroll: true });
  }, []);
  const closeDrawer = useCallback(() => {
    const id = drawerCardId;
    setDrawerCardId(null);
    if (id === null) return;
    // The card, or the board itself when the card is gone (deleted).
    const target = cardElement(rootRef.current, id) ?? rootRef.current;
    target?.focus();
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

  const draggingId = useCallback(() => drag.current?.cardId ?? null, []);

  const onDragStart = useCallback(
    (event: DragStartEvent) => {
      const cardId = sourceId(event);
      if (cardId === null) return;
      drag.current?.release();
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
      setDropIndicator(projectId, computeDrop(projectId, event, d.cardId, getDropIndicator(projectId)));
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
      const moved =
        !event.canceled &&
        to !== null &&
        to.cardId === d.cardId &&
        (d.from === null || to.column !== d.from.column || to.index !== d.from.index);
      if (moved) {
        if (stopsAgent(getBoardCard(projectId, d.cardId), to.column)) askConfirm(d.cardId, to.column, to.index);
        else commit(d.cardId, to.column, to.index);
      }
      d.release();
    },
    [projectId, askConfirm, commit],
  );

  // English announcements for the live region, with positions counted from 1.
  const plugins = useMemo<DndPlugins>(() => {
    const titleOf = (id: string): string => quoted(getBoardCard(projectId, id)?.title ?? "card");
    const at = (column: BoardColumnId, index: number, cardId: string): string => {
      const others = getShownLists(projectId)[column].filter((id) => id !== cardId).length;
      return `${label(column)}, position ${index + 1} of ${others + 1}`;
    };
    const announcements = {
      dragstart: (event: DragStartEvent) => {
        const id = sourceId(event);
        if (id === null) return undefined;
        const pos = shownPosition(projectId, id);
        return pos === null
          ? `Picked up ${titleOf(id)}.`
          : `Picked up ${titleOf(id)}. In ${label(pos.column)}, position ${pos.index + 1} of ${pos.count}.`;
      },
      dragover: (event: DragOverEvent) => {
        const id = sourceId(event);
        if (id === null) return undefined;
        // Runs before the board's own handler: the same computation it is about to make.
        const next = computeDrop(projectId, event, id, getDropIndicator(projectId));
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
            : `Cancelled. ${titleOf(id)} is back in ${label(from.column)}, position ${from.index + 1} of ${from.count}.`;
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
  return (
    <BoardActionsContext.Provider value={actions}>
      <div
        ref={rootRef}
        tabIndex={-1}
        data-pointer-activation={pointerMode}
        className="board-root relative flex h-full min-h-0 flex-col outline-none"
      >
        <BoardHeader projectId={projectId} meta={meta} onReveal={reveal} />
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
          <div
            data-testid="board-columns"
            className="board-columns flex min-h-0 flex-1 items-stretch gap-3 overflow-x-auto overflow-y-hidden px-4 pb-4"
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
