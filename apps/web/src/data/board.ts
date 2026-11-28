import {
  BOARD_COLUMNS,
  CARD_TITLE_MAX,
  type Board,
  type BoardCard,
  type BoardColumn,
  type MoveResult,
} from "@aftermath/contracts";
import { Cause, Effect, Exit, Stream } from "effect";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { pushNoticeToast, pushStartToast } from "@/board/toast-store";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { call, onConnected } from "./connection";

/*
 * The kanban board's store (phase 6). One entry per project, shared by every component of that
 * board. `useBoard(projectId, enabled)` holds the entry's `WatchBoard` subscription, ref-counted:
 * the last holder to unmount (or to turn `enabled` off, a hidden panel) disposes it and its
 * `onConnected` registration. The data stays while anything still reads it, so a panel shown
 * again paints its last board at once and the next snapshot replaces it.
 *
 * Re-renders are per key: a card reads its own object (`useBoardCard`), kept by reference while
 * every field is equal (structural sharing), and a column reads its own id list (`useColumnIds`),
 * replaced only when its membership or order changes. A snapshot that changes one card
 * re-renders that card and nothing else.
 *
 * Moves are optimistic. While a drag, a move in flight or a confirm dialog holds the board, the
 * shown lists are local; snapshots still update the cards and the server's lists underneath, and
 * the first snapshot after the hold ends replaces the local lists. Nothing here polls, and
 * nothing logs a title, a description or an id.
 */

export type BoardLoadState = "loading" | "ready" | "missing";

export interface BoardMeta {
  readonly state: BoardLoadState;
  readonly maxRunning: number;
  /** Slots used across every project. */
  readonly runningAll: number;
}

export type ColumnLists = Readonly<Record<BoardColumn, readonly string[]>>;

const EMPTY_IDS: readonly string[] = Object.freeze([]);
const LOADING_META: BoardMeta = Object.freeze({ state: "loading", maxRunning: 0, runningAll: 0 });
const MISSING_TAG = "NotFound";

interface Entry {
  readonly projectId: string;
  meta: BoardMeta;
  readonly cards: Map<string, BoardCard>;
  /** The server's lists, from the last snapshot. */
  server: Record<BoardColumn, readonly string[]>;
  /** The lists on screen: the server's, or local ones while `holds > 0` or `awaitSnapshot`. */
  shown: Record<BoardColumn, readonly string[]>;
  /** Drags, moves in flight and open confirm dialogs that keep the local lists on screen. */
  holds: number;
  /** A move succeeded before the snapshot that confirms it arrived. */
  awaitSnapshot: boolean;
  /** `useBoard` holders with `enabled`; the subscription lives while this is above 0. */
  watchers: number;
  stopWatch: (() => void) | null;
  readonly metaListeners: Set<() => void>;
  readonly cardListeners: Map<string, Set<() => void>>;
  readonly columnListeners: Map<BoardColumn, Set<() => void>>;
  /** First runs started from this window, by card id → run id: their chat opens beside the board. */
  readonly pendingOpens: Map<string, string>;
}

const entries = new Map<string, Entry>();
let cardRenders = 0;

const emptyLists = (): Record<BoardColumn, readonly string[]> => ({
  backlog: EMPTY_IDS,
  todo: EMPTY_IDS,
  in_progress: EMPTY_IDS,
  review: EMPTY_IDS,
  done: EMPTY_IDS,
});

const entryFor = (projectId: string): Entry => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = {
      projectId,
      meta: LOADING_META,
      cards: new Map(),
      server: emptyLists(),
      shown: emptyLists(),
      holds: 0,
      awaitSnapshot: false,
      watchers: 0,
      stopWatch: null,
      metaListeners: new Set(),
      cardListeners: new Map(),
      columnListeners: new Map(),
      pendingOpens: new Map(),
    };
    entries.set(projectId, entry);
  }
  return entry;
};

const listenerCount = (entry: Entry): number => {
  let n = entry.metaListeners.size;
  for (const set of entry.cardListeners.values()) n += set.size;
  for (const set of entry.columnListeners.values()) n += set.size;
  return n;
};

/** Nothing holds or reads the entry any more: forget it, so a removed project leaves nothing. */
const maybeDrop = (entry: Entry): void => {
  if (entry.watchers > 0 || listenerCount(entry) > 0) return;
  if (entries.get(entry.projectId) === entry) entries.delete(entry.projectId);
};

const notifySet = (set: Set<() => void> | undefined): void => {
  if (set === undefined) return;
  for (const l of [...set]) l();
};

const addListener = <K>(map: Map<K, Set<() => void>>, key: K, cb: () => void): (() => void) => {
  let set = map.get(key);
  if (set === undefined) {
    set = new Set();
    map.set(key, set);
  }
  set.add(cb);
  return () => {
    const current = map.get(key);
    if (current === undefined) return;
    current.delete(cb);
    if (current.size === 0) map.delete(key);
  };
};

// ---------------------------------------------------------------------------------------------
// Diagnostics and the host seam.

/**
 * Diagnostics, counts only: live `WatchBoard` subscriptions, store listeners, and the renders of
 * `BoardCard` (counted only in a diagnostics run).
 */
export const boardDiagnostics = (): { subscriptions: number; listeners: number; cardRenders: number } => {
  let subscriptions = 0;
  let listeners = 0;
  for (const entry of entries.values()) {
    if (entry.stopWatch !== null) subscriptions += 1;
    listeners += listenerCount(entry);
  }
  return { subscriptions, listeners, cardRenders };
};

let drawersMounted = 0;
/** Diagnostics: card drawers mounted (0 or 1 per board). */
export const drawerDiagnostics = (): { drawerMounted: number } => ({ drawerMounted: drawersMounted });
/** Counts a mounted card drawer until the returned function runs. */
export const markDrawerMounted = (): (() => void) => {
  drawersMounted += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    drawersMounted -= 1;
  };
};

/** Called by `BoardCard` on each render; a no-op outside a diagnostics run. */
export const countCardRender = (): void => {
  if (DIAGNOSTICS_ENABLED) cardRenders += 1;
};

/** What the board needs from the dock (wired by the dock, Task 6). */
export interface BoardHost {
  openThreadBesideBoard(threadId: string, projectId: string): void;
}
let host: BoardHost | null = null;
/** The dock registers itself; `null` unregisters. */
export const setBoardHost = (next: BoardHost | null): void => {
  host = next;
};
/** Opens a card's chat beside the board; a no-op until the dock registered. */
export const openCardThread = (threadId: string, projectId: string): void => {
  host?.openThreadBesideBoard(threadId, projectId);
};

// ---------------------------------------------------------------------------------------------
// Snapshots.

const sameIds = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
};

const sameCard = (a: BoardCard, b: BoardCard): boolean => {
  const keys = Object.keys(a) as (keyof BoardCard)[];
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.is(a[k], b[k]));
};

/** Puts `next` on screen, replacing only the columns whose ids changed. */
const showLists = (entry: Entry, next: ColumnLists): void => {
  const changed: BoardColumn[] = [];
  for (const column of BOARD_COLUMNS) {
    const ids = next[column];
    if (entry.shown[column] === ids || sameIds(entry.shown[column], ids)) continue;
    entry.shown[column] = ids;
    changed.push(column);
  }
  for (const column of changed) notifySet(entry.columnListeners.get(column));
};

/** The server's lists go on screen unless something holds the local ones. */
const syncShown = (entry: Entry): void => {
  if (entry.holds > 0 || entry.awaitSnapshot) return;
  showLists(entry, entry.server);
};

/** A first run this window started has its thread now: open its chat once. */
const checkPendingOpens = (entry: Entry): void => {
  for (const [cardId, runId] of [...entry.pendingOpens]) {
    const card = entry.cards.get(cardId);
    if (card === undefined) {
      entry.pendingOpens.delete(cardId);
    } else if (card.threadId !== null) {
      entry.pendingOpens.delete(cardId);
      openCardThread(card.threadId, entry.projectId);
    } else if (card.badge === null || (card.undoRunId !== null && card.undoRunId !== runId)) {
      // Undone, or replaced by another run: nothing of ours will start.
      entry.pendingOpens.delete(cardId);
    }
  }
};

const setMeta = (entry: Entry, next: BoardMeta): void => {
  const prev = entry.meta;
  if (prev.state === next.state && prev.maxRunning === next.maxRunning && prev.runningAll === next.runningAll) {
    return;
  }
  entry.meta = next;
  notifySet(entry.metaListeners);
};

const applySnapshot = (entry: Entry, board: Board): void => {
  const lists: Record<BoardColumn, string[]> = { backlog: [], todo: [], in_progress: [], review: [], done: [] };
  const changedCards: string[] = [];
  const seen = new Set<string>();
  for (const card of board.cards) {
    const prev = entry.cards.get(card.id);
    if (prev === undefined || !sameCard(prev, card)) {
      entry.cards.set(card.id, card);
      changedCards.push(card.id);
    }
    lists[card.column].push(card.id);
    seen.add(card.id);
  }
  for (const id of [...entry.cards.keys()]) {
    if (!seen.has(id)) {
      entry.cards.delete(id);
      changedCards.push(id);
    }
  }
  for (const column of BOARD_COLUMNS) {
    if (!sameIds(entry.server[column], lists[column])) entry.server[column] = lists[column];
  }
  entry.awaitSnapshot = false;
  setMeta(entry, { state: "ready", maxRunning: board.maxRunning, runningAll: board.runningAll });
  syncShown(entry);
  for (const id of changedCards) notifySet(entry.cardListeners.get(id));
  checkPendingOpens(entry);
};

/** A card the server returned (a create, a move, an undo): stored at once, ahead of the snapshot. */
const upsertCard = (entry: Entry, card: BoardCard): void => {
  const prev = entry.cards.get(card.id);
  if (prev !== undefined && sameCard(prev, card)) return;
  entry.cards.set(card.id, card);
  notifySet(entry.cardListeners.get(card.id));
};

const startWatch = (entry: Entry): void => {
  if (entry.stopWatch !== null) return;
  const { projectId } = entry;
  entry.stopWatch = onConnected((client) =>
    Stream.runForEach(client.WatchBoard({ projectId }), (board) =>
      Effect.sync(() => {
        if (entry.stopWatch !== null) applySnapshot(entry, board);
      }),
    ).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (entry.stopWatch === null || !Exit.isFailure(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
          const failure = Cause.squash(exit.cause);
          if (typeof failure === "object" && failure !== null && "_tag" in failure && failure._tag === MISSING_TAG) {
            setMeta(entry, { ...entry.meta, state: "missing" });
          }
        }),
      ),
    ),
  );
};

const stopWatch = (entry: Entry): void => {
  entry.stopWatch?.();
  entry.stopWatch = null;
};

/** Holds the project's `WatchBoard` until the returned function runs. */
const retainWatch = (projectId: string): (() => void) => {
  const entry = entryFor(projectId);
  entry.watchers += 1;
  startWatch(entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.watchers -= 1;
    if (entry.watchers === 0) {
      stopWatch(entry);
      maybeDrop(entry);
    }
  };
};

// ---------------------------------------------------------------------------------------------
// Hooks.

const subscribeMeta = (projectId: string, cb: () => void): (() => void) => {
  const entry = entryFor(projectId);
  entry.metaListeners.add(cb);
  return () => {
    entry.metaListeners.delete(cb);
    maybeDrop(entry);
  };
};

/**
 * The project's board meta, and its live `WatchBoard` while `enabled`. Every mounted board panel
 * of the project shares one subscription; a hidden panel passes `enabled = false`.
 */
export const useBoard = (projectId: string, enabled: boolean): BoardMeta => {
  useEffect(() => (enabled ? retainWatch(projectId) : undefined), [projectId, enabled]);
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta ?? LOADING_META);
};

/** One card, by reference while unchanged; `undefined` once it is gone. */
export const useBoardCard = (projectId: string, id: string): BoardCard | undefined => {
  const sub = useCallback(
    (cb: () => void) => {
      const entry = entryFor(projectId);
      const off = addListener(entry.cardListeners, id, cb);
      return () => {
        off();
        maybeDrop(entry);
      };
    },
    [projectId, id],
  );
  return useSyncExternalStore(sub, () => entries.get(projectId)?.cards.get(id));
};

/** One column's card ids as shown, in order; the same array until its membership or order changes. */
export const useColumnIds = (projectId: string, column: BoardColumn): readonly string[] => {
  const sub = useCallback(
    (cb: () => void) => {
      const entry = entryFor(projectId);
      const off = addListener(entry.columnListeners, column, cb);
      return () => {
        off();
        maybeDrop(entry);
      };
    },
    [projectId, column],
  );
  return useSyncExternalStore(sub, () => entries.get(projectId)?.shown[column] ?? EMPTY_IDS);
};

// ---------------------------------------------------------------------------------------------
// Reads outside React (drag handlers, announcements).

export const getBoardCard = (projectId: string, id: string): BoardCard | undefined =>
  entries.get(projectId)?.cards.get(id);

export const getShownLists = (projectId: string): ColumnLists => entries.get(projectId)?.shown ?? emptyLists();

/** Where a card is shown: its column and index, or `null`. */
export const shownPosition = (
  projectId: string,
  id: string,
): { column: BoardColumn; index: number; count: number } | null => {
  const shown = getShownLists(projectId);
  for (const column of BOARD_COLUMNS) {
    const index = shown[column].indexOf(id);
    if (index !== -1) return { column, index, count: shown[column].length };
  }
  return null;
};

// ---------------------------------------------------------------------------------------------
// Local lists: drags, holds.

/** Keeps the local lists on screen until the returned function runs (a drag, a dialog). */
export const holdLists = (projectId: string): (() => void) => {
  const entry = entryFor(projectId);
  entry.holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.holds -= 1;
    syncShown(entry);
    maybeDrop(entry);
  };
};

/** Shows local lists (a drag over another slot). Only the columns that changed re-render. */
export const setShownLists = (projectId: string, next: ColumnLists): void => {
  const entry = entries.get(projectId);
  if (entry !== undefined) showLists(entry, next);
};

/** Back to the server's lists, whatever is held (a cancelled drag, a failed move). */
export const restoreServerLists = (projectId: string): void => {
  const entry = entries.get(projectId);
  if (entry === undefined) return;
  entry.awaitSnapshot = false;
  showLists(entry, entry.server);
};

/** `lists` with `id` taken out and put at `toIndex` of `toColumn`. */
const placed = (lists: ColumnLists, id: string, toColumn: BoardColumn, toIndex: number): ColumnLists => {
  const next: Record<BoardColumn, readonly string[]> = { ...lists };
  for (const column of BOARD_COLUMNS) {
    if (next[column].includes(id)) next[column] = next[column].filter((x) => x !== id);
  }
  const target = [...next[toColumn]];
  target.splice(Math.min(Math.max(0, toIndex), target.length), 0, id);
  next[toColumn] = target;
  return next;
};

// ---------------------------------------------------------------------------------------------
// Actions.

const tagOf = (value: unknown): string | null =>
  typeof value === "object" && value !== null && "_tag" in value
    ? String((value as { _tag: unknown })._tag)
    : null;

const reasonOf = (value: unknown): string | null =>
  typeof value === "object" && value !== null && "reason" in value && typeof value.reason === "string"
    ? value.reason
    : null;

/** Fixed copy per failure tag: never the server's text. */
const MOVE_ERROR_COPY: Readonly<Record<string, string>> = {
  CardNotFound: "That card no longer exists.",
  CardBusy: "The card is busy. Try again once it settles.",
  CardInvalid: "That move is not allowed.",
  WorktreeError: "Could not prepare the card's worktree.",
  DbError: "Could not save the move.",
  Disconnected: "Not connected. The move was not saved.",
};
const MOVE_ERROR_FALLBACK = "Could not move the card.";
const ACTION_ERROR_COPY: Readonly<Record<string, string>> = {
  CardNotFound: "That card no longer exists.",
  CardBusy: "The card is busy. Try again once it settles.",
  CardInvalid: "That change is not allowed.",
  CardLocked: "Agent and model are locked after the first run.",
  WorktreeError: "Could not prepare the card's worktree.",
  DbError: "Could not save the change.",
  Disconnected: "Not connected. The change was not saved.",
};
const ACTION_ERROR_FALLBACK = "Something went wrong.";

/** The fixed copy for a failed card action (drawer, menu, resume). */
export const actionErrorCopy = (error: unknown): string => ACTION_ERROR_COPY[tagOf(error) ?? ""] ?? ACTION_ERROR_FALLBACK;

export type MoveOutcome =
  | { readonly ok: true; readonly result: MoveResult }
  | { readonly ok: false; readonly tag: string; readonly reason: string | null };

/** A start from this window: toast it, and open the chat of a first run once it has a thread. */
const announceStart = (entry: Entry, before: BoardCard | undefined, result: MoveResult): void => {
  const { start, card } = result;
  if (start === null) return;
  pushStartToast({
    cardId: card.id,
    runId: start.runId,
    title: card.title,
    queued: start.queued,
    undoMs: start.undoMs,
  });
  if ((before?.threadId ?? card.threadId) === null) {
    entry.pendingOpens.set(card.id, start.runId);
  }
};

const entryOfCard = (cardId: string): Entry | undefined => {
  for (const entry of entries.values()) if (entry.cards.has(cardId)) return entry;
  return undefined;
};

export interface MoveOptions {
  readonly confirmInterrupt?: boolean;
  /** The shown lists already place the card there (a drop). Otherwise the move is applied first. */
  readonly applied?: boolean;
  /** `CardBusy("running")` is returned without a toast: the caller asks to confirm. */
  readonly quietBusy?: boolean;
}

/**
 * Applies the move on screen, then sends `MoveCard`. The confirming snapshot replaces the local
 * lists; a failure restores the server's lists and shows a toast with fixed copy. A start comes
 * back as a start toast.
 */
export const moveCard = async (
  cardId: string,
  toColumn: BoardColumn,
  toIndex: number,
  opts: MoveOptions = {},
): Promise<MoveOutcome> => {
  const entry = entryOfCard(cardId);
  if (entry === undefined) {
    pushNoticeToast(MOVE_ERROR_COPY.CardNotFound ?? MOVE_ERROR_FALLBACK);
    return { ok: false, tag: "CardNotFound", reason: null };
  }
  const before = entry.cards.get(cardId);
  entry.holds += 1;
  if (opts.applied !== true) showLists(entry, placed(entry.shown, cardId, toColumn, toIndex));
  const r = await call((c) =>
    c.MoveCard({
      cardId,
      toColumn,
      toIndex,
      ...(opts.confirmInterrupt === true ? { confirmInterrupt: true } : {}),
    }),
  );
  entry.holds -= 1;
  if (r.ok) {
    upsertCard(entry, r.value.card);
    // The snapshot carrying this move may already be here (same column and rank): show it.
    const fromServer = entry.server[toColumn].includes(cardId);
    entry.awaitSnapshot = !fromServer || entry.cards.get(cardId)?.rank !== r.value.card.rank;
    if (fromServer && !entry.awaitSnapshot) syncShown(entry);
    announceStart(entry, before, r.value);
    maybeDrop(entry);
    return { ok: true, result: r.value };
  }
  const tag = tagOf(r.error) ?? "unknown";
  const reason = reasonOf(r.error);
  entry.awaitSnapshot = false;
  if (entry.holds === 0) showLists(entry, entry.server);
  if (!(opts.quietBusy === true && tag === "CardBusy" && reason === "running")) {
    pushNoticeToast(MOVE_ERROR_COPY[tag] ?? MOVE_ERROR_FALLBACK);
  }
  maybeDrop(entry);
  return { ok: false, tag, reason };
};

/** `ResumeCard`: a start toast on success, a fixed-copy toast on failure. */
export const resumeCard = async (cardId: string): Promise<boolean> => {
  const entry = entryOfCard(cardId);
  const before = entry?.cards.get(cardId);
  const r = await call((c) => c.ResumeCard({ cardId }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  if (entry !== undefined) {
    upsertCard(entry, r.value.card);
    announceStart(entry, before, r.value);
  }
  return true;
};

/** `StopCard`; a fixed-copy toast on failure. */
export const stopCard = async (cardId: string): Promise<boolean> => {
  const r = await call((c) => c.StopCard({ cardId }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  const entry = entryOfCard(cardId);
  if (entry !== undefined) upsertCard(entry, r.value);
  return true;
};

export type CreateOutcome = { readonly ok: true; readonly card: BoardCard } | { readonly ok: false; readonly error: string };

const CREATE_ERROR_COPY: Readonly<Record<string, string>> = {
  title: `Titles are 1 to ${CARD_TITLE_MAX} characters.`,
  "too-many-cards": "This board is full.",
};

/** `CreateCard` at the top of `column`; shown at once, ahead of the snapshot. */
export const createCard = async (
  projectId: string,
  column: "backlog" | "todo",
  title: string,
): Promise<CreateOutcome> => {
  const r = await call((c) => c.CreateCard({ projectId, column, title }));
  if (!r.ok) {
    const reason = reasonOf(r.error);
    return { ok: false, error: (reason !== null ? CREATE_ERROR_COPY[reason] : undefined) ?? actionErrorCopy(r.error) };
  }
  const entry = entries.get(projectId);
  if (entry !== undefined) {
    upsertCard(entry, r.value);
    if (!entry.shown[column].includes(r.value.id)) {
      showLists(entry, { ...entry.shown, [column]: [r.value.id, ...entry.shown[column]] });
    }
  }
  return { ok: true, card: r.value };
};

/** `SetBoardSettings`; the next snapshot carries the value. */
export const setMaxRunning = async (projectId: string, maxRunning: number): Promise<boolean> => {
  const r = await call((c) => c.SetBoardSettings({ maxRunning }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  const entry = entries.get(projectId);
  if (entry !== undefined) setMeta(entry, { ...entry.meta, maxRunning: r.value.maxRunning });
  return true;
};
