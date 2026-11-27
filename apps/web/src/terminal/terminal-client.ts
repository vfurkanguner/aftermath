import {
  type DockPanelParams,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalEvent,
  type TerminalInfo,
} from "@aftermath/contracts";
import { Cause, Effect, Stream } from "effect";
import { useSyncExternalStore } from "react";
import { type ChatClient, call, causeTag, isTransportError, onConnected } from "@/data/connection";

/*
 * The renderer's side of the integrated terminal. Terminal input and output are never logged:
 * only tags, ids and counts.
 */

/** Why a PTY could not be opened; the panel shows fixed copy per reason. */
export type TerminalFailReason =
  | "cwd-missing"
  | "limit"
  | "spawn-failed"
  | "helper-not-executable"
  | "project-missing"
  | "error";

export interface TerminalOpenError {
  readonly _tag: "TerminalOpenError";
  readonly reason: TerminalFailReason;
}

/** What an attached view receives: the server's events, plus `gone` for an unknown terminal. */
export type AttachEvent = TerminalEvent | { readonly type: "gone" };

const NOT_FOUND_TAG = "NotFound";
const UNAVAILABLE_TAG = "TerminalUnavailable";
const TERMINAL_NOT_FOUND_TAG = "TerminalNotFound";
const BUSY_TAG = "TerminalBusy";
const DISCONNECTED_TAG = "Disconnected";
/** The first wait before a `TerminalBusy` or disconnected write is sent again; doubles each time. */
const INPUT_RETRY_MIN_MS = 25;
const INPUT_RETRY_MAX_MS = 1_000;

const clamp = (n: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.floor(Number.isFinite(n) ? n : min)));

/** The fewest rows sent: a squeezed container can measure fewer than xterm can draw. */
const MIN_ROWS_SENT = Math.max(TERMINAL_MIN_ROWS, 2);

export const clampCols = (cols: number): number => clamp(cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS);
export const clampRows = (rows: number): number => clamp(rows, MIN_ROWS_SENT, TERMINAL_MAX_ROWS);

const tagOf = (value: unknown): string | null =>
  typeof value === "object" && value !== null && "_tag" in value
    ? String((value as { _tag: unknown })._tag)
    : null;

const openError = (reason: TerminalFailReason): TerminalOpenError => ({
  _tag: "TerminalOpenError",
  reason,
});

const toOpenError = (error: unknown): TerminalOpenError => {
  const tag = tagOf(error);
  if (tag === NOT_FOUND_TAG) return openError("project-missing");
  if (tag === UNAVAILABLE_TAG) {
    return openError((error as { reason: TerminalFailReason }).reason);
  }
  return openError("error");
};

interface OpenEntry {
  readonly promise: Promise<TerminalInfo | TerminalOpenError>;
  /** Set once the open has answered. */
  value: TerminalInfo | TerminalOpenError | null;
  /** The panel was removed while the open was in flight: the PTY it gets is closed at once. */
  abandoned: boolean;
}

/** Opens by panel id, until the panel's params carry the terminal id or the panel is gone. */
const opening = new Map<string, OpenEntry>();

export const isOpenError = (v: TerminalInfo | TerminalOpenError): v is TerminalOpenError =>
  "_tag" in v && v._tag === "TerminalOpenError";

/** Closes a PTY; idempotent on the server. */
export const closeTerminal = (terminalId: string): void => {
  dropInput(terminalId);
  void call((client) => client.CloseTerminal({ terminalId }));
};

/**
 * Opens one PTY for a terminal panel, on the first live connection. Single-flight per
 * `panelId`, so a StrictMode double mount never spawns two shells. A socket that drops
 * mid-open retries on the next connection; a PTY the lost call may have spawned has no attached
 * view and is reaped by the server's TTL.
 */
export const openPtyFor = (
  panelId: string,
  params: Extract<DockPanelParams, { kind: "terminal" }>,
  cols: number,
  rows: number,
): Promise<TerminalInfo | TerminalOpenError> => {
  const existing = opening.get(panelId);
  if (existing !== undefined) return existing.promise;
  let resolveOpen: (v: TerminalInfo | TerminalOpenError) => void = () => undefined;
  const entry: OpenEntry = {
    promise: new Promise((resolve) => {
      resolveOpen = resolve;
    }),
    value: null,
    abandoned: false,
  };
  opening.set(panelId, entry);
  const finish = (value: TerminalInfo | TerminalOpenError) =>
    Effect.sync(() => {
      if (entry.value !== null) return;
      entry.value = value;
      // After this run returns: the registration must not interrupt its own fiber.
      queueMicrotask(() => dispose());
      if (entry.abandoned) {
        opening.delete(panelId);
        if (!isOpenError(value)) closeTerminal(value.terminalId);
      }
      resolveOpen(value);
    });
  const dispose = onConnected((client) =>
    client
      .OpenTerminal({
        projectId: params.projectId,
        ...(params.threadId === undefined ? {} : { threadId: params.threadId }),
        cols: clampCols(cols),
        rows: clampRows(rows),
      })
      .pipe(
        Effect.matchCauseEffect({
          onSuccess: (info) => finish(info),
          onFailure: (cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            const error = Cause.squash(cause);
            if (isTransportError(error)) return Effect.failCause(cause);
            console.warn("[aftermath] terminal open failed:", causeTag(cause));
            return finish(toOpenError(error));
          },
        }),
      ),
  );
  return entry.promise;
};

/**
 * The panel is gone (closed or pruned), holding `terminalId` in its params or not: forget its
 * open. A PTY that never reached the params is closed, now or when its open answers.
 */
export const releasePanel = (panelId: string, terminalId: string | undefined): void => {
  setExited(panelId, false);
  const entry = opening.get(panelId);
  if (entry === undefined) return;
  if (entry.value === null) {
    entry.abandoned = true;
    return;
  }
  opening.delete(panelId);
  if (!isOpenError(entry.value) && entry.value.terminalId !== terminalId) {
    closeTerminal(entry.value.terminalId);
  }
};

/** The open has landed in the panel's params: a later mount attaches instead. */
export const forgetOpen = (panelId: string): void => {
  opening.delete(panelId);
};

/**
 * Streams a terminal's events on every (re)connect: one `replay`, then live `data`, then
 * `exit`. An unknown terminal (closed, reaped, or lost with a server respawn) emits `gone`.
 * Returns the disposer.
 */
export const attach = (terminalId: string, onEvent: (e: AttachEvent) => void): (() => void) =>
  onConnected((client) =>
    Stream.runForEachArray(client.AttachTerminal({ terminalId }), (events) =>
      Effect.sync(() => {
        for (const e of events) onEvent(e);
      }),
    ).pipe(
      Effect.catchTag(TERMINAL_NOT_FOUND_TAG, () =>
        Effect.sync(() => {
          dropInput(terminalId);
          onEvent({ type: "gone" });
        }),
      ),
    ),
  );

const utf8Length = (codePoint: number): number =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

interface Piece {
  readonly data: string;
  readonly bytes: number;
}

/** Splits `data` into pieces of at most `TERMINAL_INPUT_MAX_BYTES` UTF-8 bytes, on code points. */
const splitInput = (data: string): Piece[] => {
  const pieces: Piece[] = [];
  let start = 0;
  let bytes = 0;
  let i = 0;
  while (i < data.length) {
    const cp = data.codePointAt(i) ?? 0;
    const units = cp > 0xffff ? 2 : 1;
    const len = utf8Length(cp);
    if (bytes + len > TERMINAL_INPUT_MAX_BYTES) {
      pieces.push({ data: data.slice(start, i), bytes });
      start = i;
      bytes = 0;
    }
    bytes += len;
    i += units;
  }
  if (i > start) pieces.push({ data: data.slice(start, i), bytes });
  return pieces;
};

interface InputQueue {
  readonly pieces: Piece[];
  pumping: boolean;
  dropped: boolean;
}

/** Unsent input per terminal, in order. A queue exists only while it holds input. */
const inputs = new Map<string, InputQueue>();

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The head pieces that fit in one write (at least one), joined, and how many they are. */
const takeBatch = (q: InputQueue): { readonly data: string; readonly count: number } => {
  let bytes = 0;
  let count = 0;
  for (const piece of q.pieces) {
    if (count > 0 && bytes + piece.bytes > TERMINAL_INPUT_MAX_BYTES) break;
    bytes += piece.bytes;
    count += 1;
  }
  return { data: q.pieces.slice(0, count).map((p) => p.data).join(""), count };
};

const pump = async (terminalId: string, q: InputQueue): Promise<void> => {
  q.pumping = true;
  let backoff = INPUT_RETRY_MIN_MS;
  while (q.pieces.length > 0 && !q.dropped) {
    const batch = takeBatch(q);
    const result = await call((client) => client.WriteTerminal({ terminalId, data: batch.data }));
    if (q.dropped) break;
    const tag = result.ok ? null : result.error._tag;
    if (tag === BUSY_TAG || tag === DISCONNECTED_TAG) {
      // The same batch again, after a wait: nothing behind it may overtake it.
      await wait(backoff);
      backoff = Math.min(backoff * 2, INPUT_RETRY_MAX_MS);
      continue;
    }
    backoff = INPUT_RETRY_MIN_MS;
    if (tag === TERMINAL_NOT_FOUND_TAG) {
      q.dropped = true;
      break;
    }
    if (tag !== null) console.warn("[aftermath] terminal write failed:", tag);
    // Only what this batch took: input typed meanwhile was appended behind it.
    q.pieces.splice(0, batch.count);
  }
  q.pumping = false;
  if (inputs.get(terminalId) === q && (q.dropped || q.pieces.length === 0)) inputs.delete(terminalId);
};

/**
 * Sends input in order, in pieces of at most `TERMINAL_INPUT_MAX_BYTES`. A `TerminalBusy` (the
 * shell is not reading) or a dropped socket retries the same piece with backoff; nothing is
 * dropped or reordered until the terminal is gone.
 */
export const write = (terminalId: string, data: string): void => {
  if (data.length === 0) return;
  let q = inputs.get(terminalId);
  if (q === undefined) {
    q = { pieces: [], pumping: false, dropped: false };
    inputs.set(terminalId, q);
  }
  for (const piece of splitInput(data)) q.pieces.push(piece);
  if (!q.pumping) void pump(terminalId, q);
};

/** Forgets unsent input of a terminal that is gone or being closed. */
const dropInput = (terminalId: string): void => {
  const q = inputs.get(terminalId);
  if (q === undefined) return;
  q.dropped = true;
  q.pieces.length = 0;
  inputs.delete(terminalId);
};

export const resize = (terminalId: string, cols: number, rows: number): void => {
  void call((client) =>
    client.ResizeTerminal({ terminalId, cols: clampCols(cols), rows: clampRows(rows) }),
  );
};

/** Live PTY ids, from the given client (the restore asks on its `GetLayout` connection). */
export const listTerminalIds = (client: ChatClient): Effect.Effect<ReadonlySet<string>, unknown> =>
  client.ListTerminals({}).pipe(Effect.map((list) => new Set(list.map((t) => t.terminalId))));

/** Terminal panels whose shell has exited (or is gone): their tab shows a muted dot. */
const exitedPanels = new Set<string>();
const exitedListeners = new Set<() => void>();

export const setExited = (panelId: string, exited: boolean): void => {
  if (exitedPanels.has(panelId) === exited) return;
  if (exited) exitedPanels.add(panelId);
  else exitedPanels.delete(panelId);
  for (const l of exitedListeners) l();
};

const subscribeExited = (cb: () => void): (() => void) => {
  exitedListeners.add(cb);
  return () => exitedListeners.delete(cb);
};

export const useTerminalExited = (panelId: string): boolean =>
  useSyncExternalStore(subscribeExited, () => exitedPanels.has(panelId));

/** Diagnostics, counts only. */
export const terminalClientDiagnostics = (): {
  opening: number;
  inputQueues: number;
  exited: number;
  exitedListeners: number;
} => ({
  opening: opening.size,
  inputQueues: inputs.size,
  exited: exitedPanels.size,
  exitedListeners: exitedListeners.size,
});
