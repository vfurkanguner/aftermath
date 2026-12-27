import {
  AUTO_ROUNDS_DEFAULT,
  BOARD_COLUMNS,
  isArchived,
  isFollowUpInBacklog,
  landingColumn,
  CARD_TITLE_MAX,
  type Board,
  type BoardCard,
  type BoardColumn,
  type BoardGit,
  type MergeSettings,
  type ProjectProfile,
  type BoardPresets,
  type BoardSettings,
  type BoardProjectSettingField,
  type WatchdogLimits,
  type MoveResult,
  type RiskLevel,
  type CardPriority,
  type ImportColumn,
  type ImportedTicket,
  type ImportSummary,
  type CardType,
  type CardDetail,
  TEST_REPORT_PATH,
} from "@aftermath/contracts";
import { Cause, Effect, Exit, Stream } from "effect";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { type NoticeTone, pushNoticeToast, pushStartToast, toastDiagnostics } from "@/board/toast-store";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { inMergeQueue } from "@/board/merge-view";
import { getBoardHost, registerBoardDiagnostics } from "./board-host";
import { needsYouIds } from "./needs-you-ids";
import { accountErrorCopy } from "./account-errors";
import { ownerOnlyCopy } from "./owner-only-errors";
import { call, onConnected } from "./connection";
import { isRemoteWindow, localCall } from "@/remote/remote-config";
import { type PausedGroup, pausedGroup } from "@/board/paused-runs";

/*
 * The kanban board's store (phase 6). One entry per project, shared by every component of that
 * board. `useBoard(projectId, enabled)` holds the entry's `WatchBoard` subscription, ref-counted:
 * the last holder to unmount (or to turn `enabled` off, a hidden panel) disposes it and its
 * `onConnected` registration. The data stays while anything still reads it, so a panel shown
 * again paints its last board at once and the next snapshot replaces it.
 *
 * Re-renders are per key: a card reads its own object (`useBoardCard`), kept by reference while
 * every field is equal (structural sharing), and its own index (`useCardIndex`); a column reads
 * its own id list (`useColumnIds`), replaced only when its membership or order changes.
 *
 * Moves are optimistic. Each move is a placement (card → column, index) laid over the server's
 * lists from the moment it is sent until the snapshot that confirms it (one carrying the card at
 * or after the move's `updatedAt`) arrives; a failed move drops only its own placement. While a
 * drag or a confirm dialog holds the board, the shown lists do not change at all; a drag shows
 * where the card will land with a drop indicator, never by moving cards. Nothing here polls, and
 * nothing logs a title, a description or an id.
 */

export type BoardLoadState = "loading" | "ready" | "missing";


export interface BoardMeta {
  readonly state: BoardLoadState;
  readonly maxRunning: number;
  /** Slots used across every project. */
  readonly runningAll: number;
  /** "Auto-pull from Todo"; null until the first snapshot. */
  readonly autoPull: boolean | null;
  /** The live stream failed: what is shown may be out of date until it is back. */
  readonly stale: boolean;
  /** Cards waiting for the owner's approval: the header shows the count at any board width. */
  readonly needsApproval: number;
  /** The first of them in board order (the header badge jumps to it). */
  readonly firstNeedsApproval: string | null;
  /** C2 §5: the checkout's git status line; null until the server has read it. */
  readonly git: BoardGit | null;
  /** C3: cards in the merge queue (queued, merging or waiting). */
  readonly mergeQueue: number;
  /** C3: "Pause merge queue" is on. */
  readonly mergePaused: boolean;
  /** C3: cards entering Done join the merge queue by themselves; null until the first snapshot. */
  readonly mergeAuto: boolean | null;
  /**
   * 2026-12-07: the account with the most runs paused on a retry or a rate limit, when at least
   * two are ("Resume all paused"); null otherwise.
   */
  readonly paused: PausedGroup | null;
  /** "Needs you" (2026-12-07): the cards waiting for the owner (`needsYouOf`), in board order. */
  readonly needsYou: readonly string[];
  /** "Automatic rounds per card" (`Board.autoRounds`): the `3` of a card's `2/3`. */
  readonly autoRounds: number;
  /**
   * Archived (2026-12-07): the Backlog's archived cards (`isArchived`), in board order. They are
   * left out of the shown Backlog list and gathered in its closed "Archived (N)" group.
   */
  readonly archived: readonly string[];
  /**
   * 2026-12-08: the Backlog's follow-up cards (`isFollowUpInBacklog`), in board order. Left out of
   * the shown Backlog list like the archived ones, and gathered in its closed "Follow-ups (N)" group.
   */
  readonly followUps: readonly string[];
  /** Owner 2026-12-09: tests that passed only on retry in the last 7 days (the Test column's badge). */
  readonly flakyTests: number;
  /**
   * Goals 2 (2026-12-11): the board's goals (`kind: "goal"`) that are not archived, in board order.
   * They are left out of every shown list: the goals strip and the swimlanes show them.
   */
  readonly goals: readonly string[];
}


export type ColumnLists = Readonly<Record<BoardColumn, readonly string[]>>;

/** Where a drag would put its card: `index` in `column` with the card itself left out. */
export interface DropIndicator {
  readonly cardId: string;
  readonly column: BoardColumn;
  readonly index: number;
  /** P7b custom columns: the board column (within `column`, the stage) it lands in; absent: the stage's first. */
  readonly columnId?: string;
}

const EMPTY_IDS: readonly string[] = Object.freeze([]);
const LOADING_META: BoardMeta = Object.freeze({
  state: "loading",
  maxRunning: 0,
  runningAll: 0,
  autoPull: null,
  stale: false,
  needsApproval: 0,
  firstNeedsApproval: null,
  git: null,
  mergeQueue: 0,
  mergePaused: false,
  mergeAuto: null,
  paused: null,
  needsYou: EMPTY_IDS,
  autoRounds: AUTO_ROUNDS_DEFAULT,
  archived: EMPTY_IDS,
  followUps: EMPTY_IDS,
  flakyTests: 0,
  goals: EMPTY_IDS,
});
const MISSING_TAG = "NotFound";

interface Placement {
  readonly column: BoardColumn;
  readonly index: number;
  /** The moved card's `updatedAt` from the reply; `null` while the move is in flight. */
  confirmAt: string | null;
}

interface Entry {
  readonly projectId: string;
  meta: BoardMeta;
  readonly cards: Map<string, BoardCard>;
  /** The server's lists, from the last snapshot. */
  server: Record<BoardColumn, readonly string[]>;
  /** The lists on screen: the server's with the placements laid over, unless held. */
  shown: Record<BoardColumn, readonly string[]>;
  /** O(1) index lookup matching `shown`, rebuilt only when a column's ids change. */
  shownIndex: Record<BoardColumn, ReadonlyMap<string, number>>;
  /** Moves sent and not yet confirmed by a snapshot, in send order. */
  readonly placements: Map<string, Placement>;
  /** Drags and open confirm dialogs that keep the shown lists as they are. */
  holds: number;
  indicator: DropIndicator | null;
  /** `useBoard` holders with `enabled`; the subscription lives while this is above 0. */
  watchers: number;
  stopWatch: (() => void) | null;
  readonly metaListeners: Set<() => void>;
  readonly cardListeners: Map<string, Set<() => void>>;
  readonly columnListeners: Map<BoardColumn, Set<() => void>>;
  readonly indicatorListeners: Map<BoardColumn, Set<() => void>>;
  /** `useBoardSelect`: told when any card or any shown list changes. */
  readonly selectListeners: Set<() => void>;
  /** First runs started from this window, by card id → run id: their chat opens beside the board. */
  readonly pendingOpens: Map<string, string>;
}

const entries = new Map<string, Entry>();
let cardRenders = 0;
/** `BoardCard` renders by the column the card rendered in (diagnostics runs only). */
/** One value per column, in board order. */
const perColumn = <T>(value: () => T): Record<BoardColumn, T> =>
  Object.fromEntries(BOARD_COLUMNS.map((c) => [c, value()])) as Record<BoardColumn, T>;
const cardRendersByColumn: Record<BoardColumn, number> = perColumn(() => 0);

const emptyLists = (): Record<BoardColumn, readonly string[]> => perColumn(() => EMPTY_IDS);
const EMPTY_LISTS: ColumnLists = Object.freeze(emptyLists());

const EMPTY_INDEX_MAP: ReadonlyMap<string, number> = new Map();
const emptyIndexMaps = (): Record<BoardColumn, ReadonlyMap<string, number>> => perColumn(() => EMPTY_INDEX_MAP);
const indexMapOf = (ids: readonly string[]): ReadonlyMap<string, number> => {
  if (ids.length === 0) return EMPTY_INDEX_MAP;
  const map = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 1) map.set(ids[i]!, i);
  return map;
};

const entryFor = (projectId: string): Entry => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = {
      projectId,
      meta: LOADING_META,
      cards: new Map(),
      server: emptyLists(),
      shown: emptyLists(),
      shownIndex: emptyIndexMaps(),
      placements: new Map(),
      holds: 0,
      indicator: null,
      watchers: 0,
      stopWatch: null,
      metaListeners: new Set(),
      cardListeners: new Map(),
      columnListeners: new Map(),
      indicatorListeners: new Map(),
      selectListeners: new Set(),
      pendingOpens: new Map(),
    };
    entries.set(projectId, entry);
  }
  return entry;
};

const listenerCount = (entry: Entry): number => {
  let n = entry.metaListeners.size + entry.selectListeners.size;
  for (const set of entry.cardListeners.values()) n += set.size;
  for (const set of entry.columnListeners.values()) n += set.size;
  for (const set of entry.indicatorListeners.values()) n += set.size;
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

const addListener = <K, F>(map: Map<K, Set<F>>, key: K, cb: F): (() => void) => {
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
export const boardDiagnostics = (): {
  subscriptions: number;
  listeners: number;
  cardRenders: number;
  cardRendersByColumn: Record<BoardColumn, number>;
} => {
  let subscriptions = 0;
  let listeners = 0;
  for (const entry of entries.values()) {
    if (entry.stopWatch !== null) subscriptions += 1;
    listeners += listenerCount(entry);
  }
  return { subscriptions, listeners, cardRenders, cardRendersByColumn: { ...cardRendersByColumn } };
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

/** Called by `BoardCard` on each render, with the column it renders in; a no-op outside a diagnostics run. */
export const countCardRender = (column: BoardColumn): void => {
  if (!DIAGNOSTICS_ENABLED) return;
  cardRenders += 1;
  cardRendersByColumn[column] += 1;
};

/** Opens a card's chat beside the board; a no-op until the dock registered (`board-host.ts`). */
export const openCardThread = (threadId: string, projectId: string, opts?: { readonly review?: boolean }): void => {
  getBoardHost()?.openThreadBesideBoard(threadId, projectId, opts);
};

// The shell's diagnostics read these counters without importing this module.
registerBoardDiagnostics(() => ({ ...boardDiagnostics(), ...drawerDiagnostics(), ...toastDiagnostics() }));

// ---------------------------------------------------------------------------------------------
// Lists.

const sameIds = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
};

/** Structural value equality for decoded JSON cards (arrays + plain objects, zero allocations). */
const deepEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  const bKeys = Object.keys(bo);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i]!;
    if (!Object.prototype.hasOwnProperty.call(bo, k) || !deepEqual(ao[k], bo[k])) return false;
  }
  return true;
};

const sameCard = (a: BoardCard, b: BoardCard): boolean => deepEqual(a, b);

/** `lists` with `id` taken out and put at `toIndex` of `toColumn`. Untouched columns keep identity. */
export const placed = (lists: ColumnLists, id: string, toColumn: BoardColumn, toIndex: number): ColumnLists => {
  const next: Record<BoardColumn, readonly string[]> = { ...lists };
  for (const column of BOARD_COLUMNS) {
    if (next[column].includes(id)) next[column] = next[column].filter((x) => x !== id);
  }
  const target = [...next[toColumn]];
  target.splice(Math.min(Math.max(0, toIndex), target.length), 0, id);
  next[toColumn] = target;
  return next;
};

/** A card shown in one column that is about to show in another. */
export interface CardMove {
  readonly id: string;
  readonly to: BoardColumn;
}
const moveWatchers = new Map<string, Set<(moves: readonly CardMove[]) => void>>();

/** Told right before cards show in another column, while the page still has them where they were. */
export const onBeforeCardsMove = (projectId: string, cb: (moves: readonly CardMove[]) => void): (() => void) => addListener(moveWatchers, projectId, cb);

const movesTo = (entry: Entry, next: ColumnLists): CardMove[] => {
  const moves: CardMove[] = [];
  for (const to of BOARD_COLUMNS) {
    if (entry.shown[to] === next[to]) continue;
    const here = entry.shownIndex[to];
    for (const id of next[to]) {
      if (!here.has(id) && BOARD_COLUMNS.some((c) => entry.shownIndex[c].has(id))) moves.push({ id, to });
    }
  }
  return moves;
};

/** Puts `next` on screen, replacing only the columns whose ids changed. */
const showLists = (entry: Entry, next: ColumnLists): void => {
  const changed: BoardColumn[] = [];
  const watchers = moveWatchers.get(entry.projectId);
  if (watchers !== undefined) {
    const moves = movesTo(entry, next);
    if (moves.length > 0) for (const w of [...watchers]) w(moves);
  }
  for (const column of BOARD_COLUMNS) {
    const ids = next[column];
    if (entry.shown[column] === ids || sameIds(entry.shown[column], ids)) continue;
    entry.shown[column] = ids;
    entry.shownIndex[column] = indexMapOf(ids);
    changed.push(column);
  }
  for (const column of changed) notifySet(entry.columnListeners.get(column));
  if (changed.length > 0) notifySet(entry.selectListeners);
};

/**
 * The lists without the Backlog's archived and follow-up cards (their own groups show them), and
 * without the goals (Goals 2: the goals strip shows them; a goal's column is derived, so it may sit
 * in any list). The server's lists keep them, so a move's index still finds its neighbour there
 * (`serverIndex`).
 */
const withoutArchived = (entry: Entry, lists: ColumnLists): ColumnLists => {
  const grouped = (id: string) => isArchivedId(entry, id) || isFollowUpId(entry, id);
  let next: Record<BoardColumn, readonly string[]> | null = null;
  for (const column of BOARD_COLUMNS) {
    const ids = lists[column];
    const out = (id: string) => isGoalId(entry, id) || (column === "backlog" && grouped(id));
    if (!ids.some(out)) continue;
    next ??= { ...lists };
    next[column] = ids.filter((id) => !out(id));
  }
  return next ?? lists;
};

/** Goals 2: a goal that is not archived (an archived goal stays in the Backlog's Archived group). */
export const isActiveGoal = (card: BoardCard): boolean => card.kind === "goal" && !isArchived(card);

const isGoalId = (entry: Entry, id: string): boolean => {
  const card = entry.cards.get(id);
  return card !== undefined && isActiveGoal(card);
};

/** The goals of `entry` in board order (column by column, as the server lists them). */
const goalIdsOf = (entry: Entry): string[] => {
  const ids = BOARD_COLUMNS.flatMap((c) => entry.server[c].filter((id) => isGoalId(entry, id)));
  // A goal made in this window before a snapshot lists it (`createCard`) stays, at the end.
  for (const id of entry.meta.goals) if (!ids.includes(id) && isGoalId(entry, id)) ids.push(id);
  return ids;
};

const isFollowUpId = (entry: Entry, id: string): boolean => {
  const card = entry.cards.get(id);
  return card !== undefined && isFollowUpInBacklog(card);
};

const isArchivedId = (entry: Entry, id: string): boolean => {
  const card = entry.cards.get(id);
  return card !== undefined && isArchived(card);
};

/** The server's lists with every unconfirmed placement laid over, unless a drag or dialog holds. */
const syncShown = (entry: Entry): void => {
  if (entry.holds > 0) return;
  let lists: ColumnLists = entry.server;
  for (const [cardId, p] of entry.placements) {
    if (entry.cards.has(cardId)) lists = placed(lists, cardId, p.column, p.index);
  }
  showLists(entry, withoutArchived(entry, lists));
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
    } else if (
      (card.badge !== "starting" && card.badge !== "queued" && card.badge !== "running") ||
      (card.undoRunId !== null && card.undoRunId !== runId)
    ) {
      // Undone, failed before it had a thread, or replaced by another run: nothing of ours will
      // start, so a later run never pops this chat open unasked.
      entry.pendingOpens.delete(cardId);
    }
  }
};

/** Each snapshot decodes a fresh object: compare the git line by value. */
const sameGit = (a: BoardGit | null, b: BoardGit | null): boolean =>
  a === b || (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));

const setMeta = (entry: Entry, next: BoardMeta): void => {
  const prev = entry.meta;
  if (
    prev.state === next.state &&
    prev.maxRunning === next.maxRunning &&
    prev.runningAll === next.runningAll &&
    prev.autoPull === next.autoPull &&
    prev.stale === next.stale &&
    prev.needsApproval === next.needsApproval &&
    prev.firstNeedsApproval === next.firstNeedsApproval &&
    prev.mergeQueue === next.mergeQueue &&
    prev.mergePaused === next.mergePaused &&
    prev.mergeAuto === next.mergeAuto &&
    prev.paused?.accountId === next.paused?.accountId &&
    prev.paused?.count === next.paused?.count &&
    sameIds(prev.needsYou, next.needsYou) &&
    sameIds(prev.archived, next.archived) &&
    sameIds(prev.followUps, next.followUps) &&
    sameIds(prev.goals, next.goals) &&
    prev.autoRounds === next.autoRounds &&
    prev.flakyTests === next.flakyTests &&
    sameGit(prev.git, next.git)
  ) {
    return;
  }
  entry.meta = next;
  notifySet(entry.metaListeners);
};

const applySnapshot = (entry: Entry, board: Board): void => {
  const lists: Record<BoardColumn, string[]> = perColumn((): string[] => []);
  const changedCards: string[] = [];
  const seen = new Set<string>();
  let needsApproval = 0;
  let firstNeedsApproval: string | null = null;
  let mergeQueue = 0;
  const autoRounds = board.autoRounds ?? AUTO_ROUNDS_DEFAULT;
  const archived: string[] = [];
  const followUps: string[] = [];
  for (const card of board.cards) {
    if (inMergeQueue(card.merge)) mergeQueue += 1;
    if (isArchived(card)) archived.push(card.id);
    if (isFollowUpInBacklog(card)) followUps.push(card.id);
    if (card.badge === "needs-approval") {
      needsApproval += 1;
      firstNeedsApproval ??= card.id;
    }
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
  // Follow-ups G: the same rule and order as `setCardArchived` (column by column), not server order.
  const needsYou = needsYouIds(entry.server, entry.cards, autoRounds);
  // A placement is confirmed by a snapshot that has the card at or after the move (or no card).
  for (const [cardId, p] of [...entry.placements]) {
    if (p.confirmAt === null) continue;
    const card = entry.cards.get(cardId);
    if (card === undefined || card.updatedAt >= p.confirmAt) entry.placements.delete(cardId);
  }
  setMeta(entry, {
    state: "ready",
    maxRunning: board.maxRunning,
    runningAll: board.runningAll,
    autoPull: board.autoPull,
    stale: false,
    needsApproval,
    firstNeedsApproval,
    git: board.git,
    mergeQueue,
    mergePaused: board.mergePaused,
    mergeAuto: board.mergeAuto,
    paused: pausedGroup(board.cards),
    needsYou,
    autoRounds,
    archived,
    followUps,
    flakyTests: board.flakyTests ?? 0,
    goals: goalIdsOf(entry),
  });
  syncShown(entry);
  for (const id of changedCards) notifySet(entry.cardListeners.get(id));
  if (changedCards.length > 0) notifySet(entry.selectListeners);
  checkPendingOpens(entry);
};


/** A card the server returned (a create, a move, an undo): stored at once, ahead of the snapshot. */
const upsertCard = (entry: Entry, card: BoardCard): void => {
  const prev = entry.cards.get(card.id);
  if (prev !== undefined && sameCard(prev, card)) return;
  entry.cards.set(card.id, card);
  notifySet(entry.cardListeners.get(card.id));
  notifySet(entry.selectListeners);
};

const failureTag = (cause: Cause.Cause<unknown>): string | null => {
  const failure: unknown = Cause.squash(cause);
  return typeof failure === "object" && failure !== null && "_tag" in failure ? String(failure._tag) : null;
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
          // Not found ends the board; any other failure is retried by the connection every 2 s,
          // and until a snapshot arrives the board says it may be out of date.
          if (failureTag(exit.cause) === MISSING_TAG) setMeta(entry, { ...entry.meta, state: "missing" });
          else setMeta(entry, { ...entry.meta, stale: true });
        }),
      ),
    ),
  );
};

const stopWatch = (entry: Entry): void => {
  entry.stopWatch?.();
  entry.stopWatch = null;
};

/** A hidden board panel keeps its `WatchBoard` this long (as a hidden chat keeps its stream). */
export const BOARD_RELEASE_DELAY_MS = 10_000;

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

/** Subscribes again at once (the stale banner's Retry). */
export const retryBoard = (projectId: string): void => {
  const entry = entries.get(projectId);
  if (entry === undefined || entry.watchers === 0) return;
  stopWatch(entry);
  startWatch(entry);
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
  // A hidden panel keeps its watch for `BOARD_RELEASE_DELAY_MS`, so going to a chat and back
  // neither resubscribes nor waits for a fresh snapshot (bug 2026-12-15); unmounting lets go at once.
  const held = useRef<{ release: () => void; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  useEffect(
    () => () => {
      if (held.current === null) return;
      if (held.current.timer !== null) clearTimeout(held.current.timer);
      held.current.release();
      held.current = null;
    },
    [projectId],
  );
  useEffect(() => {
    const h = held.current;
    if (!enabled) {
      if (h !== null && h.timer === null)
        h.timer = setTimeout(() => {
          if (held.current !== h) return;
          held.current = null;
          h.release();
        }, BOARD_RELEASE_DELAY_MS);
      return;
    }
    if (h !== null) {
      if (h.timer !== null) clearTimeout(h.timer);
      h.timer = null;
      return;
    }
    held.current = { release: retainWatch(projectId), timer: null };
  }, [projectId, enabled]);
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta ?? LOADING_META);
};

/**
 * C2 §5: the project checkout's branch from the git line (the stale-base badge's "behind main"),
 * or null. A string, so a card re-renders only when the branch itself changes.
 */
export const useBoardGitBranch = (projectId: string): string | null => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => {
    const status = entries.get(projectId)?.meta.git?.status;
    return status !== undefined && (status.state === "branch" || status.state === "unborn") ? status.branch : null;
  });
};

/** C3: "Pause merge queue" is on for the project (the Merge column's header). */
export const useBoardMergePaused = (projectId: string): boolean => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.mergePaused ?? false);
};

/** C3 §4: cards in the project's merge queue (the Merge column's "merge queue 2"). */
export const useBoardMergeQueue = (projectId: string): number => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.mergeQueue ?? 0);
};

/** Owner 2026-12-09: the Test column's flaky badge (tests that passed only on retry, last 7 days). */
export const useBoardFlakyTests = (projectId: string): number => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.flakyTests ?? 0);
};

/** "Needs you": the board's automatic rounds per card (a card's `2/3`). */
export const useBoardAutoRounds = (projectId: string): number => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.autoRounds ?? AUTO_ROUNDS_DEFAULT);
};

/** C3: the project's auto merge (`Board.mergeAuto`); null until the first snapshot. */
export const useBoardMergeAuto = (projectId: string): boolean | null => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.mergeAuto ?? null);
};

const useKeyed = <K>(
  projectId: string,
  pick: (entry: Entry) => Map<K, Set<() => void>>,
  key: K,
): ((cb: () => void) => () => void) =>
  // `pick` is a stable property accessor.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useCallback(
    (cb: () => void) => {
      const entry = entryFor(projectId);
      const off = addListener(pick(entry), key, cb);
      return () => {
        off();
        maybeDrop(entry);
      };
    },
    [projectId, key],
  );

const cardListenersOf = (e: Entry) => e.cardListeners;
const columnListenersOf = (e: Entry) => e.columnListeners;
const indicatorListenersOf = (e: Entry) => e.indicatorListeners;

/** One card, by reference while unchanged; `undefined` once it is gone. */
export const useBoardCard = (projectId: string, id: string): BoardCard | undefined =>
  useSyncExternalStore(useKeyed(projectId, cardListenersOf, id), () => entries.get(projectId)?.cards.get(id));

/** One column's card ids as shown, in order; the same array until its membership or order changes. */
export const useColumnIds = (projectId: string, column: BoardColumn): readonly string[] =>
  useSyncExternalStore(
    useKeyed(projectId, columnListenersOf, column),
    () => entries.get(projectId)?.shown[column] ?? EMPTY_IDS,
  );

/** Whether the board's first snapshot has arrived; avoids subscribing callers to unrelated `BoardMeta` changes. */
export const useBoardReady = (projectId: string): boolean =>
  useSyncExternalStore(
    useCallback(
      (cb: () => void) => {
        const entry = entryFor(projectId);
        entry.metaListeners.add(cb);
        return () => {
          entry.metaListeners.delete(cb);
          maybeDrop(entry);
        };
      },
      [projectId],
    ),
    () => entries.get(projectId)?.meta.state === "ready",
  );

/** A card's index in its shown column: O(1) lookup, changes only when that column's list does. */
export const useCardIndex = (projectId: string, column: BoardColumn, id: string): number =>
  useSyncExternalStore(
    useKeyed(projectId, columnListenersOf, column),
    () => entries.get(projectId)?.shownIndex[column].get(id) ?? -1,
  );

/** The drop indicator, when it is in `column`; only the columns it enters or leaves re-render. */
export const useDropIndicator = (projectId: string, column: BoardColumn): DropIndicator | null =>
  useSyncExternalStore(useKeyed(projectId, indicatorListenersOf, column), () => {
    const indicator = entries.get(projectId)?.indicator ?? null;
    return indicator !== null && indicator.column === column ? indicator : null;
  });

/** What `useBoardSelect`'s selector reads: the shown lists and a card by id. */
export type BoardLookup = (id: string) => BoardCard | undefined;

/**
 * A value derived from the shown lists and the cards, kept live: it is read again on every card or
 * list change, and the caller re-renders only when the value itself changes. `select` must return
 * a primitive (or a stable reference), not a new object or array on each call.
 */
const NOOP_UNSUBSCRIBE = (): void => undefined;

export const useBoardSelect = <T>(
  projectId: string,
  select: (shown: ColumnLists, card: BoardLookup) => T,
  enabled = true,
): T => {
  const sub = useCallback(
    (cb: () => void) => {
      if (!enabled) return NOOP_UNSUBSCRIBE;
      const entry = entryFor(projectId);
      entry.selectListeners.add(cb);
      return () => {
        entry.selectListeners.delete(cb);
        maybeDrop(entry);
      };
    },
    [projectId, enabled],
  );
  return useSyncExternalStore(sub, () => {
    const entry = entries.get(projectId);
    return select(entry?.shown ?? EMPTY_LISTS, (id) => entry?.cards.get(id));
  });
};

// ---------------------------------------------------------------------------------------------
// Reads outside React (drag handlers, announcements).

export const getBoardCard = (projectId: string, id: string): BoardCard | undefined =>
  entries.get(projectId)?.cards.get(id);

/** "Needs you": the board's open card with this title (the harness card a stuck card names), else undefined. */
export const findBoardCardByTitle = (projectId: string, title: string): BoardCard | undefined => {
  const cards = entries.get(projectId)?.cards;
  if (cards === undefined) return undefined;
  for (const card of cards.values()) if (card.title === title && card.column !== "done") return card;
  return undefined;
};

/** Card keys: the board's card with this key ("aft-12" finds "AFT-12"), else undefined. */
export const findBoardCardByKey = (projectId: string, key: string): BoardCard | undefined => {
  const cards = entries.get(projectId)?.cards;
  if (cards === undefined) return undefined;
  const wanted = key.trim().toUpperCase();
  for (const card of cards.values()) if (card.key !== undefined && card.key.toUpperCase() === wanted) return card;
  return undefined;
};

export const getShownLists = (projectId: string): ColumnLists => entries.get(projectId)?.shown ?? emptyLists();

export const getDropIndicator = (projectId: string): DropIndicator | null => entries.get(projectId)?.indicator ?? null;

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
// Drags, holds, previews.

/** Keeps the shown lists as they are until the returned function runs (a drag, a dialog). */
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

/**
 * 2026-12-07: the column a move to `toColumn` will land in, as the server decides it
 * (`landingColumn`): Done goes through Merge while the merge queue is in use (`Board.mergeAuto`, the
 * effective value), so the card is shown there at once instead of jumping back from Done. Unknown
 * (no snapshot yet, or the card not here): as asked.
 */
const landingOf = (entry: Entry, id: string, toColumn: BoardColumn): BoardColumn => {
  const card = entry.cards.get(id);
  const auto = entry.meta.mergeAuto;
  return card === undefined || auto === null ? toColumn : landingColumn(toColumn, auto, card.column, card.merge?.state === "merged");
};

/** Shows the card at a place while held (the stop confirm); the release puts the truth back. */
export const previewPlacement = (projectId: string, id: string, toColumn: BoardColumn, toIndex: number): void => {
  const entry = entries.get(projectId);
  if (entry !== undefined) showLists(entry, placed(entry.shown, id, landingOf(entry, id, toColumn), toIndex));
};

/** Moves the drop indicator; only the column it leaves and the one it enters re-render. */
export const setDropIndicator = (projectId: string, next: DropIndicator | null): void => {
  const entry = entries.get(projectId);
  if (entry === undefined) return;
  const prev = entry.indicator;
  if (
    prev === next ||
    (prev !== null &&
      next !== null &&
      prev.cardId === next.cardId &&
      prev.column === next.column &&
      prev.index === next.index &&
      prev.columnId === next.columnId)
  ) {
    return;
  }
  entry.indicator = next;
  if (prev !== null) notifySet(entry.indicatorListeners.get(prev.column));
  if (next !== null && next.column !== prev?.column) notifySet(entry.indicatorListeners.get(next.column));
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
  Disconnected: "The connection dropped. The move may not have been saved; checking once it is back.",
};
const MOVE_ERROR_FALLBACK = "Could not move the card.";
/** C0 §3: a move into Test (e2e), Merge or Done the diff gates refused (`CardInvalid` reasons). */
const MOVE_GATE_COPY: Readonly<Record<string, string>> = {
  "secret-found": "The card's changes add a secret: remove it first. The card says where.",
  "rule-file": "The card changes rule files: let them through from the card first.",
  "diff-gates": "The card's changes could not be checked for rule files and secrets.",
  uncommitted: "Commit your work before Done: the card's uncommitted changes could not be committed.",
  "uncommitted-review": "Commit your work before Review: the card's worktree has uncommitted changes.",
  acceptance: "The card has no acceptance tests to approve yet.",
  archived: "The card is archived: restore it to Backlog first.",
  goal: "A goal's column follows its cards: move its cards instead.",
};
/** After a lost `MoveCard` reply, the card as the server has it decides what the owner is told. */
const MOVE_LOST_SAVED = "The move was saved.";
const MOVE_LOST_NOT_SAVED = "The move was not saved.";
const MOVE_LOST_UNKNOWN = "Could not check the move. The board shows what the server has.";
/** How long a lost move waits for the connection to come back before it gives up checking. */
const MOVE_RECHECK_MS = 30_000;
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
export const actionErrorCopy = (error: unknown): string =>
  dependencyErrorCopy(error) ??
  accountErrorCopy(error) ??
  ownerOnlyCopy(error) ??
  (isTerminalOpen(error) ? TERMINAL_OPEN_COPY : undefined) ??
  ACTION_ERROR_COPY[tagOf(error) ?? ""] ??
  ACTION_ERROR_FALLBACK;

/** `DependencyInvalid` carries its own words (a loop names the cards by title). */
const dependencyErrorCopy = (error: unknown): string | undefined =>
  tagOf(error) === "DependencyInvalid" &&
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string"
    ? error.message
    : undefined;

/** A worktree removal or recreation refused because the card's chat still has a terminal open. */
export const TERMINAL_OPEN_COPY = "Close this thread's terminals (side panel) first";

/** `WorktreeError{ reason: "terminal-open" }`: the drawer offers "Close terminals" and a retry. */
export const isTerminalOpen = (error: unknown): boolean =>
  tagOf(error) === "WorktreeError" &&
  typeof error === "object" &&
  error !== null &&
  "reason" in error &&
  error.reason === "terminal-open";

export type MoveOutcome =
  | { readonly ok: true; readonly result: MoveResult }
  | { readonly ok: false; readonly tag: string; readonly reason: string | null };

/**
 * A `MoveCard` whose reply was lost (the socket dropped mid-call): the server may well have
 * applied it, and a move into In Progress then starts its run after the undo window. So the
 * placement stays, and once the connection is back the card is read again: moved means saved
 * (with the server's own undo run and remaining window, so Undo is offered), not moved means not
 * saved (the placement goes). The owner is never told "not saved" for a move the server kept.
 */
const recheckLostMove = (entry: Entry, cardId: string, toColumn: BoardColumn, placement: Placement): void => {
  let settled = false;
  let stop: (() => void) | null = null;
  const settle = (text: string, tone: NoticeTone = "alert"): void => {
    if (settled) return;
    settled = true;
    clearTimeout(giveUp);
    stop?.();
    pushNoticeToast(text, tone);
    maybeDrop(entry);
  };
  const giveUp = setTimeout(() => {
    if (entry.placements.get(cardId) === placement) entry.placements.delete(cardId);
    syncShown(entry);
    settle(MOVE_LOST_UNKNOWN);
  }, MOVE_RECHECK_MS);
  stop = onConnected((client) =>
    client.GetCard({ cardId }).pipe(
      Effect.match({
        onSuccess: (detail) => {
          if (settled) return;
          const card = detail.card;
          const mine = entry.placements.get(cardId) === placement;
          upsertCard(entry, card);
          if (card.column === toColumn) {
            if (mine) placement.confirmAt = card.updatedAt;
            syncShown(entry);
            if (card.undoRunId !== null && card.undoRemainingMs !== null && card.undoRemainingMs > 0) {
              pushStartToast({
                cardId,
                runId: card.undoRunId,
                title: card.title,
                queued: card.badge === "queued",
                undoMs: card.undoRemainingMs,
                test: card.column === "test",
              });
            }
            settle(MOVE_LOST_SAVED, "done");
          } else {
            if (mine) entry.placements.delete(cardId);
            syncShown(entry);
            settle(MOVE_LOST_NOT_SAVED);
          }
        },
        onFailure: (error) => {
          if (tagOf(error) !== "CardNotFound") return;
          if (entry.placements.get(cardId) === placement) entry.placements.delete(cardId);
          syncShown(entry);
          settle(MOVE_ERROR_COPY.CardNotFound ?? MOVE_ERROR_FALLBACK);
        },
      }),
    ),
  );
};

/** A start from this window: toast it, and open the chat of a first run once it has a thread. */
const announceStart = (entry: Entry, before: BoardCard | undefined, result: MoveResult): void => {
  const { start, card } = result;
  if (start === null) return;
  // A start in Test (e2e) is a test request: its own copy, and no chat to open (no agent turn yet).
  const test = card.column === "test";
  pushStartToast({
    cardId: card.id,
    runId: start.runId,
    title: card.title,
    queued: start.queued,
    undoMs: start.undoMs,
    test,
  });
  if (!test && (before?.threadId ?? card.threadId) === null) {
    entry.pendingOpens.set(card.id, start.runId);
  }
};

const entryOfCard = (cardId: string): Entry | undefined => {
  for (const entry of entries.values()) if (entry.cards.has(cardId)) return entry;
  return undefined;
};

/**
 * `toIndex` counted in the shown list, turned into the server's list: the card goes right after
 * the same neighbour, so a card that a mid-drag snapshot added or removed does not shift it.
 */
const serverIndex = (entry: Entry, cardId: string, toColumn: BoardColumn, toIndex: number): number => {
  const shownWithout = entry.shown[toColumn].filter((id) => id !== cardId);
  const serverWithout = entry.server[toColumn].filter((id) => id !== cardId);
  if (toIndex <= 0) return 0;
  const before = shownWithout[Math.min(toIndex, shownWithout.length) - 1];
  const at = before === undefined ? -1 : serverWithout.indexOf(before);
  return at === -1 ? Math.min(toIndex, serverWithout.length) : at + 1;
};

export interface MoveOptions {
  readonly confirmInterrupt?: boolean;
  /** P7b custom columns: the board column to land in, one that counts as `toColumn`. */
  readonly columnId?: string;
  /**
   * `CardBusy("running")`: called before the move's placement is dropped, with no toast, so the
   * caller can hold the lists and ask to confirm without the card jumping back first.
   */
  readonly onBusyRunning?: () => void;
}

/**
 * Shows the move at once, then sends `MoveCard`. The placement stays until the snapshot that
 * confirms it; a failure drops it (and only it) and shows a toast with fixed copy. A start comes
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
  // The server decides the landing column again (Done → Merge); the preview follows the same rule.
  const shownColumn = landingOf(entry, cardId, toColumn);
  const sendIndex = serverIndex(entry, cardId, shownColumn, toIndex);
  // Laid over the server's lists, so it is counted in them.
  const placement: Placement = { column: shownColumn, index: sendIndex, confirmAt: null };
  entry.placements.delete(cardId);
  entry.placements.set(cardId, placement);
  syncShown(entry);
  const r = await call((c) =>
    c.MoveCard({
      cardId,
      toColumn,
      toIndex: sendIndex,
      ...(opts.confirmInterrupt === true ? { confirmInterrupt: true } : {}),
      ...(opts.columnId !== undefined ? { columnId: opts.columnId } : {}),
    }),
  );
  const mine = entry.placements.get(cardId) === placement;
  if (r.ok) {
    // The confirming snapshot may already be here: one carrying the card at or after the reply.
    const snap = entry.cards.get(cardId);
    if (mine) {
      if (snap !== undefined && snap.updatedAt >= r.value.card.updatedAt) entry.placements.delete(cardId);
      else placement.confirmAt = r.value.card.updatedAt;
    }
    upsertCard(entry, r.value.card);
    syncShown(entry);
    announceStart(entry, before, r.value);
    maybeDrop(entry);
    return { ok: true, result: r.value };
  }
  const tag = tagOf(r.error) ?? "unknown";
  const reason = reasonOf(r.error);
  if (tag === "Disconnected" && mine) {
    // The reply was lost, not the move: keep showing it and ask the server once it is back.
    pushNoticeToast(MOVE_ERROR_COPY.Disconnected ?? MOVE_ERROR_FALLBACK);
    recheckLostMove(entry, cardId, toColumn, placement);
    return { ok: false, tag, reason };
  }
  if (tag === "CardBusy" && reason === "running" && opts.onBusyRunning !== undefined) opts.onBusyRunning();
  else pushNoticeToast((tag === "CardInvalid" ? MOVE_GATE_COPY[reason ?? ""] : undefined) ?? MOVE_ERROR_COPY[tag] ?? MOVE_ERROR_FALLBACK);
  if (mine) entry.placements.delete(cardId);
  syncShown(entry);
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

/** AFT-609: the owner's gate on the card's acceptance tests (the agent waits for the owner's OK). */
export const setAcceptanceGate = async (cardId: string, on: boolean): Promise<boolean> => {
  const r = await call((c) => c.SetAcceptanceGate({ cardId, on }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  const entry = entryOfCard(cardId);
  if (entry !== undefined) upsertCard(entry, r.value);
  return true;
};

/** AFT-609: the owner's OK on the card's acceptance tests; a card waiting for it resumes its agent. */
export const approveAcceptanceTests = async (cardId: string): Promise<boolean> => {
  const entry = entryOfCard(cardId);
  const before = entry?.cards.get(cardId);
  const r = await call((c) => c.ApproveAcceptanceTests({ cardId }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  if (entry !== undefined) {
    upsertCard(entry, r.value.card);
    if (r.value.start !== null) announceStart(entry, before, r.value);
  }
  return true;
};

/**
 * `SetUpE2e`: asks the card's agent to set e2e up (an agent turn; no undo window, no test start).
 * The error copy, or null.
 */
export const setUpE2e = async (cardId: string): Promise<string | null> => {
  const r = await call((c) => c.SetUpE2e({ cardId }));
  if (!r.ok) return actionErrorCopy(r.error);
  const entry = entryOfCard(cardId);
  if (entry !== undefined) upsertCard(entry, r.value.card);
  return null;
};

const NO_REPORT_COPY = "The report is gone. Run the tests again to get a new one.";
const NOT_CONNECTED_COPY = "Not connected to the server.";

/** The server's http origin from the renderer's config (`ws:` → `http:`), or null. */
const serverOrigin = (): string | null => {
  try {
    const config = window.aftermath;
    if (!config) return null;
    const url = new URL(config.serverUrl);
    url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
    return url.origin;
  } catch {
    return null;
  }
};

/**
 * `OpenTestReport`: the card's kept HTML report goes to the system browser through the app's one
 * external-link path (`window.open` → the desktop's window-open handler → the OS browser), as the
 * server's capability URL. Only a URL on the server's own origin with path `TEST_REPORT_PATH` is
 * ever opened. The error copy, or null.
 */
export const openTestReport = async (cardId: string): Promise<string | null> => {
  const r = await call((c) => c.OpenTestReport({ cardId }));
  if (!r.ok) return tagOf(r.error) === "CardInvalid" ? NO_REPORT_COPY : actionErrorCopy(r.error);
  const origin = serverOrigin();
  if (origin === null) return NOT_CONNECTED_COPY;
  let url: URL;
  try {
    url = new URL(r.value.url, origin);
  } catch {
    return NO_REPORT_COPY;
  }
  if (url.origin !== origin || url.pathname !== TEST_REPORT_PATH) return NO_REPORT_COPY;
  if (isRemoteWindow()) {
    // A paired host's report (remote access, Task 12): this Mac copies it through the window's
    // link and opens the copy from its own sandboxed `/test-report` route; the host's page never
    // runs on this Mac's origin, and the window's token never goes into a browser URL.
    const copy = await localCall((c) => c.OpenHostTestReport({ path: `${url.pathname}${url.search}` }));
    if (!copy.ok) return NO_REPORT_COPY;
    let own: URL;
    try {
      own = new URL(copy.value.url, origin);
    } catch {
      return NO_REPORT_COPY;
    }
    if (own.origin !== origin || own.pathname !== TEST_REPORT_PATH) return NO_REPORT_COPY;
    window.open(own.toString(), "_blank", "noopener");
    return null;
  }
  window.open(url.toString(), "_blank", "noopener");
  return null;
};

/**
 * 2026-12-07 `SetCardArchived`: the card menu's Archive (`true`) or the archive group's "Restore to
 * Backlog" (`false`). The reply's card is shown at once (out of, or back into, the Backlog list);
 * a fixed-copy toast on failure.
 */
export const setCardArchived = async (cardId: string, archived: boolean): Promise<boolean> => {
  const r = await call((c) => c.SetCardArchived({ cardId, archived }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  const entry = entryOfCard(cardId);
  if (entry !== undefined) {
    upsertCard(entry, r.value);
    setMeta(entry, {
      ...entry.meta,
      archived: entry.server.backlog.filter((id) => isArchivedId(entry, id)),
      followUps: entry.server.backlog.filter((id) => isFollowUpId(entry, id)),
      needsYou: needsYouIds(entry.server, entry.cards, entry.meta.autoRounds),
      goals: goalIdsOf(entry),
    });
    syncShown(entry);
  }
  return true;
};

/**
 * Goals 2: the ids of a goal's cards (archived and follow-up ones included), in board order. Read
 * again on every card change; the caller re-renders only when the ids themselves change.
 */
export const useGoalChildIds = (projectId: string, goalId: string): readonly string[] => {
  const sub = useCallback(
    (cb: () => void) => {
      const entry = entryFor(projectId);
      entry.selectListeners.add(cb);
      return () => {
        entry.selectListeners.delete(cb);
        maybeDrop(entry);
      };
    },
    [projectId],
  );
  const key = useSyncExternalStore(sub, () => {
    const entry = entries.get(projectId);
    if (entry === undefined) return "";
    const ids: string[] = [];
    for (const column of BOARD_COLUMNS) {
      for (const id of entry.server[column]) if (entry.cards.get(id)?.parentId === goalId) ids.push(id);
    }
    // A card made a moment ago is in `cards` before a snapshot lists it.
    for (const [id, card] of entry.cards) if (card.parentId === goalId && !ids.includes(id)) ids.unshift(id);
    return ids.join("\n");
  });
  return useMemo(() => (key === "" ? EMPTY_IDS : key.split("\n")), [key]);
};

/** Goals 2: the board's goals that are not archived (`BoardMeta.goals`), in board order. */
export const useGoalIds = (projectId: string): readonly string[] => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.goals ?? EMPTY_IDS);
};

/**
 * Goals 2 follow-up: the goal's open cards (neither Done nor archived) as the server leaves them
 * once it archived them with their goal: at the top of Backlog, archived. `lists` and `cards` are
 * not changed; the next snapshot confirms (or corrects) what this shows.
 */
export const archivedWithGoal = (
  lists: Readonly<Record<BoardColumn, readonly string[]>>,
  cards: ReadonlyMap<string, BoardCard>,
  goalId: string,
): { readonly lists: Record<BoardColumn, string[]>; readonly cards: BoardCard[] } => {
  const open = new Set<string>();
  for (const column of BOARD_COLUMNS) {
    for (const id of lists[column]) {
      const card = cards.get(id);
      if (card !== undefined && card.parentId === goalId && card.column !== "done" && !isArchived(card)) open.add(id);
    }
  }
  const next = perColumn((): string[] => []);
  for (const column of BOARD_COLUMNS) next[column] = lists[column].filter((id) => !open.has(id));
  next.backlog = [...open, ...next.backlog];
  return { lists: next, cards: [...open].map((id) => ({ ...cards.get(id)!, column: "backlog" as const, badge: "cancelled" as const })) };
};

/**
 * Goals 2: archives a goal from its drawer. `open-children`: the goal still has open cards, and
 * nothing changed (the drawer asks, then sends again `withChildren`, which archives them with it).
 */
export const archiveGoal = async (goalId: string, withChildren: boolean): Promise<"ok" | "open-children" | "failed"> => {
  const r = await call((c) => c.SetCardArchived({ cardId: goalId, archived: true, ...(withChildren ? { withChildren } : {}) }));
  if (!r.ok) {
    if (tagOf(r.error) === "CardInvalid" && reasonOf(r.error) === "goal-open-children") return "open-children";
    pushNoticeToast(actionErrorCopy(r.error));
    return "failed";
  }
  const entry = entryOfCard(goalId);
  if (entry !== undefined) {
    // The cards archived with it leave their columns and the drawer's open list now, not at the next snapshot.
    if (withChildren) {
      const after = archivedWithGoal(entry.server, entry.cards, goalId);
      entry.server = after.lists;
      for (const card of after.cards) upsertCard(entry, card);
    }
    upsertCard(entry, r.value);
    setMeta(entry, {
      ...entry.meta,
      archived: entry.server.backlog.filter((id) => isArchivedId(entry, id)),
      needsYou: needsYouIds(entry.server, entry.cards, entry.meta.autoRounds),
      goals: goalIdsOf(entry),
    });
    syncShown(entry);
  }
  return "ok";
};

/** The Backlog's archived cards (`BoardMeta.archived`), in board order. */
export const useArchivedIds = (projectId: string): readonly string[] => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.archived ?? EMPTY_IDS);
};

/** The Backlog's follow-up cards (`BoardMeta.followUps`), in board order. */
export const useFollowUpIds = (projectId: string): readonly string[] => {
  const sub = useCallback((cb: () => void) => subscribeMeta(projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => entries.get(projectId)?.meta.followUps ?? EMPTY_IDS);
};

/** `ResumeCardNow` ("Resume now" on a paused run); a fixed-copy toast on failure. */
export const resumeCardNow = async (cardId: string): Promise<boolean> => {
  const r = await call((c) => c.ResumeCardNow({ cardId }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  const entry = entryOfCard(cardId);
  if (entry !== undefined) upsertCard(entry, r.value);
  return true;
};

/** `ResumeAllPaused` (every paused run of the project on one account); a fixed-copy toast on failure. */
export const resumeAllPaused = async (projectId: string, accountId: string): Promise<boolean> => {
  const r = await call((c) => c.ResumeAllPaused({ projectId, accountId }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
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
  "goal-full": "This goal already has the most cards it holds. Split it, or archive a card it no longer needs.",
  "goal-level": "That goal can't take cards (goals are one level only).",
};

/** Goals 2: what a new card is (`goal`), or which goal it belongs to. */
export interface CreateOptions {
  readonly kind?: "goal";
  readonly parentId?: string;
  /** AFT-599: the new card's brief (a "Set up e2e" card made from a Test card's drawer). */
  readonly description?: string;
  readonly agent?: { readonly id: BoardCard["agent"]; readonly model: string };
}

/**
 * `CreateCard` at the top of `column`; shown at once, ahead of the snapshot. A goal (Goals 2) is
 * kept in Backlog by the server and shown in the goals strip, not in a column.
 */
export const createCard = async (
  projectId: string,
  column: "backlog" | "todo",
  title: string,
  accountId?: string,
  opts: CreateOptions = {},
): Promise<CreateOutcome> => {
  const r = await call((c) =>
    c.CreateCard({
      projectId,
      column,
      title,
      ...(accountId === undefined ? {} : { accountId }),
      ...(opts.kind === undefined ? {} : { kind: opts.kind }),
      ...(opts.parentId === undefined ? {} : { parentId: opts.parentId }),
      ...(opts.description === undefined ? {} : { description: opts.description }),
      ...(opts.agent === undefined ? {} : { agent: opts.agent.id, model: opts.agent.model }),
    }),
  );
  if (!r.ok) {
    const reason = reasonOf(r.error);
    return { ok: false, error: (reason !== null ? CREATE_ERROR_COPY[reason] : undefined) ?? actionErrorCopy(r.error) };
  }
  const entry = entries.get(projectId);
  if (entry !== undefined && isActiveGoal(r.value)) {
    upsertCard(entry, r.value);
    if (!entry.meta.goals.includes(r.value.id)) setMeta(entry, { ...entry.meta, goals: [...entry.meta.goals, r.value.id] });
  } else if (entry !== undefined) {
    upsertCard(entry, r.value);
    if (entry.holds === 0 && !entry.shown[column].includes(r.value.id)) {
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

/**
 * `SetBoardAutoPull`: false on failure (the error is shown as a toast). The meta is NOT written
 * here: the next snapshot (every window's) carries the value. An early write could stick: the
 * server sends a snapshot only when it differs from the last one sent, so a change undone
 * elsewhere within one coalesce window would never correct it.
 */
export const setAutoPull = async (projectId: string, autoPull: boolean): Promise<boolean> => {
  const r = await call((c) => c.SetBoardAutoPull({ projectId, autoPull }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  return true;
};

/** `GetBoardPresets`: the stored presets (empty = the default applies) and the defaults. */
export const getBoardPresets = async (projectId: string): Promise<BoardPresets | null> => {
  const r = await call((c) => c.GetBoardPresets({ projectId }));
  return r.ok ? r.value : null;
};

/** `SetBoardPresets`: the new stored presets, or the error copy. */
export const setBoardPresets = async (
  projectId: string,
  patch: { readonly implement?: string; readonly review?: string; readonly test?: string },
): Promise<{ readonly ok: true; readonly presets: BoardPresets } | { readonly ok: false; readonly error: string }> => {
  const r = await call((c) => c.SetBoardPresets({ projectId, ...patch }));
  return r.ok ? { ok: true, presets: r.value } : { ok: false, error: actionErrorCopy(r.error) };
};

/** `GetBoardSettings` (with `projectId`: that board's values), or null when it could not be read. */
export const getBoardSettings = async (projectId?: string): Promise<BoardSettings | null> => {
  const r = await call((c) => c.GetBoardSettings(projectId === undefined ? {} : { projectId }));
  return r.ok ? r.value : null;
};

/** `SetBoardSettings` for the pipeline: "Run the pipeline automatically" and "Automatic rounds". */
export const setPipelineSettings = async (
  patch: {
    readonly autoPipeline?: boolean;
    readonly updateFromMain?: boolean;
    readonly autoRounds?: number;
    readonly watchdog?: WatchdogLimits;
    /** P7a: with `projectId`, drop these board overrides first (the board follows the global values). */
    readonly reset?: ReadonlyArray<BoardProjectSettingField>;
  },
  /** P7a: the board whose overrides these are; absent: the global values. */
  projectId?: string,
): Promise<{ readonly ok: true; readonly settings: BoardSettings } | { readonly ok: false; readonly error: string }> => {
  const { reset, ...rest } = patch;
  const r = await call((c) =>
    c.SetBoardSettings(projectId === undefined ? rest : { ...rest, projectId, ...(reset === undefined ? {} : { reset: [...reset] }) }),
  );
  return r.ok ? { ok: true, settings: r.value } : { ok: false, error: actionErrorCopy(r.error) };
};

/**
 * C2 §5 `FetchProjectNow` (owner only): fetch the upstream now and fast-forward a clean checkout.
 * False on failure (the error is shown as a toast); what happened reaches the header with the
 * next snapshot.
 */
export const fetchProjectNow = async (projectId: string): Promise<boolean> => {
  const r = await call((c) => c.FetchProjectNow({ projectId }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  return true;
};

/**
 * C2 §4 `UndoLastGitMove` (owner only): null when undone, else the copy for why nothing moved
 * (the server's refusal reason, e.g. "main moved on since the sync").
 */
export const undoLastSync = async (projectId: string): Promise<string | null> => {
  const r = await call((c) => c.UndoLastGitMove({ projectId }));
  if (r.ok) return null;
  const error: unknown = r.error;
  if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "GitUndoRefused" && "reason" in error) {
    return `Couldn't undo: ${String(error.reason)}.`;
  }
  return actionErrorCopy(r.error);
};

/** The server's refusal reason (`MergeRefused`), or the fixed copy for the error. */
const mergeErrorCopy = (verb: string, error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "MergeRefused" && "reason" in error
    ? `Couldn't ${verb}: ${String(error.reason)}.`
    : actionErrorCopy(error);

/**
 * Risk policy `SetCardRisk` (owner only): raises the card's risk level (null: back to the policy's).
 * False on failure (shown as a toast); the card comes with the next snapshot.
 */
export const setCardRisk = async (cardId: string, raised: RiskLevel | null): Promise<boolean> => {
  const r = await call((c) => c.SetCardRisk({ cardId, raised }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  return true;
};

/**
 * Card fields `SetCardFields` (owner only): the card's priority and/or type (a null type clears it).
 * False on failure (shown as a toast); the card comes with the next snapshot.
 */
export const setCardFields = async (
  cardId: string,
  fields: { readonly priority?: CardPriority; readonly type?: CardType | null },
): Promise<boolean> => {
  const r = await call((c) => c.SetCardFields({ cardId, ...fields }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  return true;
};

/**
 * Ticket import `ImportTickets` (owner only): Jira or Linear tickets read from a CSV become cards
 * (one way, one shot). The summary, or null on failure (shown as a toast); the cards come with the
 * next snapshot.
 */
export const importTickets = async (
  projectId: string,
  tickets: ReadonlyArray<ImportedTicket>,
  column: ImportColumn,
): Promise<ImportSummary | null> => {
  const r = await call((c) => c.ImportTickets({ projectId, tickets, column }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return null;
  }
  return r.value;
};

/**
 * C3 `MergeCard` (owner only): the card joins the merge queue. False on failure (the reason is
 * shown as a toast); the badge comes with the next snapshot.
 */
export const mergeCard = async (cardId: string): Promise<boolean> => {
  const r = await call((c) => c.MergeCard({ cardId }));
  if (!r.ok) {
    pushNoticeToast(mergeErrorCopy("merge", r.error));
    return false;
  }
  return true;
};

/**
 * AFT-561 `CloseMergedCard` (owner only): "Mark merged and close" on a card in Merge whose branch
 * is already on its base. AFT-581: or in Code Review or Test whose work is already in its base. False on a refusal (the reason, with what to do instead, as a toast).
 */
export const closeMergedCard = async (cardId: string): Promise<boolean> => {
  const r = await call((c) => c.CloseMergedCard({ cardId }));
  if (!r.ok) {
    pushNoticeToast(mergeErrorCopy("close it as merged", r.error));
    return false;
  }
  return true;
};

/**
 * C3 §3 `RevertCardMerge` (owner only): true when the server acted (reverted, or opened a fix card
 * to revert by hand: said in a toast); false on a refusal (shown as a toast).
 */
export const revertCardMerge = async (cardId: string, reason: string): Promise<boolean> => {
  const trimmed = reason.trim();
  const r = await call((c) => c.RevertCardMerge(trimmed === "" ? { cardId } : { cardId, reason: trimmed }));
  if (!r.ok) {
    pushNoticeToast(mergeErrorCopy("revert", r.error));
    return false;
  }
  if (r.value.outcome === "needs-card") pushNoticeToast("The revert needs a card: a fix card is in Todo.", "done");
  return true;
};

/** C3 `SetMergeQueuePaused` (owner only); the header follows the next snapshot. */
export const setMergeQueuePaused = async (projectId: string, paused: boolean): Promise<boolean> => {
  const r = await call((c) => c.SetMergeQueuePaused({ projectId, paused }));
  if (!r.ok) {
    pushNoticeToast(actionErrorCopy(r.error));
    return false;
  }
  return true;
};

/** C3 `GetMergeSettings` (owner only), or null when it could not be read. */
export const getMergeSettings = async (projectId: string): Promise<MergeSettings | null> => {
  const r = await call((c) => c.GetMergeSettings({ projectId }));
  return r.ok ? r.value : null;
};

/** C3 `SetMergeSettings` (owner only): the stored settings, or the error copy. */
export const setMergeSettings = async (
  projectId: string,
  patch: { readonly auto?: boolean; readonly checks?: readonly string[]; readonly profile?: ProjectProfile | null },
): Promise<{ readonly ok: true; readonly settings: MergeSettings } | { readonly ok: false; readonly error: string }> => {
  const r = await call((c) => c.SetMergeSettings({ projectId, ...patch }));
  return r.ok ? { ok: true, settings: r.value } : { ok: false, error: actionErrorCopy(r.error) };
};

/** Comments on cards: why `AddCardComment` refused, as the composer shows it. */
export const COMMENT_INVALID_COPY = "Couldn't post the comment: it is empty, too long, or answers a comment that is gone.";

/**
 * Comments on cards `AddCardComment`: posts the comment (`parentId`: the comment it answers). The
 * card's fresh detail, or the copy to show under the composer.
 */
export const addCardComment = async (
  cardId: string,
  body: string,
  parentId: string | null,
): Promise<{ readonly detail: CardDetail } | { readonly error: string }> => {
  const r = await call((c) => c.AddCardComment({ cardId, body, ...(parentId === null ? {} : { parentId }) }));
  if (r.ok) return { detail: r.value };
  return { error: tagOf(r.error) === "CardInvalid" ? COMMENT_INVALID_COPY : actionErrorCopy(r.error) };
};
