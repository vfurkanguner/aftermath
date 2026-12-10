/*
 * The two seams between the always-loaded shell (dock, diagnostics) and the lazily loaded board
 * chunk. This file stays tiny and imports nothing, so reaching it never pulls the board store
 * (or `@dnd-kit`) into the initial bundle.
 */

/** What the board needs from the dock. */
export interface BoardHost {
  /** `review`: with its review pane (the diff) open (UI 5: a finding's `file:line`). */
  openThreadBesideBoard(threadId: string, projectId: string, opts?: { readonly review?: boolean }): void;
}

let host: BoardHost | null = null;
/** The dock registers itself; `null` unregisters. */
export const setBoardHost = (next: BoardHost | null): void => {
  host = next;
};
/** The registered dock, or `null` before it registered. */
export const getBoardHost = (): BoardHost | null => host;

export interface BoardDiagnosticCounts {
  readonly subscriptions: number;
  readonly listeners: number;
  readonly cardRenders: number;
  /** `cardRenders` split by the column the card rendered in, keyed by column id. */
  readonly cardRendersByColumn: Readonly<Record<string, number>>;
  readonly drawerMounted: number;
  readonly toastTimers: number;
}

const NO_BOARD: BoardDiagnosticCounts = {
  subscriptions: 0,
  listeners: 0,
  cardRenders: 0,
  cardRendersByColumn: {},
  drawerMounted: 0,
  toastTimers: 0,
};
let reader: (() => BoardDiagnosticCounts) | null = null;
let announceLoaded: () => void = () => undefined;
/** Settles once the board chunk has been evaluated (the toast host loads after it). */
export const boardLoaded: Promise<void> = new Promise((resolve) => {
  announceLoaded = resolve;
});
/** The board store registers its counters when its chunk loads, which is also the load signal. */
export const registerBoardDiagnostics = (next: () => BoardDiagnosticCounts): void => {
  reader = next;
  announceLoaded();
};
/** Board counters, all zero until the board chunk has ever loaded. */
export const readBoardDiagnostics = (): BoardDiagnosticCounts => reader?.() ?? NO_BOARD;
