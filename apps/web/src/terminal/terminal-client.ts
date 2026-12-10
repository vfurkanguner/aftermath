import {
  type DockPanelParams,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_INPUT_QUEUE_MAX_BYTES,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalEvent,
  type TerminalHoldEvent,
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
  /** Device final wave (review M4): a person (a paired non-owner) opens no shell on the host. */
  | "owner-only"
  | "error";

export interface TerminalOpenError {
  readonly _tag: "TerminalOpenError";
  readonly reason: TerminalFailReason;
}

/** What an attached view receives: the server's events, plus `gone` for an unknown terminal. */
/**
 * `superseded`: the server ended this stream without an exit, because another view attached to
 * the same terminal (last attach wins). The client never re-attaches on its own, or two views
 * would take the terminal from each other forever.
 */
export type AttachEvent =
  | TerminalEvent
  | { readonly type: "gone" }
  | { readonly type: "superseded" };

const NOT_FOUND_TAG = "NotFound";
const UNAVAILABLE_TAG = "TerminalUnavailable";
const TERMINAL_NOT_FOUND_TAG = "TerminalNotFound";
const OWNER_ONLY_TAG = "OwnerOnlySetting";
const BUSY_TAG = "TerminalBusy";
const DISCONNECTED_TAG = "Disconnected";
/** The first wait before a `TerminalBusy` write is sent again; doubles each time. */
const INPUT_RETRY_MIN_MS = 25;
const INPUT_RETRY_MAX_MS = 1_000;
/**
 * Input this page holds for one terminal before it refuses more. Larger than the server's queue
 * (`TERMINAL_INPUT_QUEUE_MAX_BYTES`): a paste over 1 MiB is fed to it as it drains, `TerminalBusy`
 * retrying each write, so it arrives whole and in order; only past this is input refused.
 */
const CLIENT_UNSENT_MAX_BYTES = 8 * TERMINAL_INPUT_QUEUE_MAX_BYTES;
/** The fewest rows sent: a squeezed container can measure fewer than xterm can draw. */
const MIN_ROWS_SENT = Math.max(TERMINAL_MIN_ROWS, 2);

const clamp = (n: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.floor(Number.isFinite(n) ? n : min)));

export const clampCols = (cols: number): number =>
  clamp(cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS);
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
  if (tag === OWNER_ONLY_TAG) return openError("owner-only");
  if (tag === UNAVAILABLE_TAG) {
    return openError((error as { reason: TerminalFailReason }).reason);
  }
  return openError("error");
};

// ---------------------------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------------------------

interface OpenEntry {
  readonly promise: Promise<TerminalInfo | TerminalOpenError>;
  /** Set once the open has answered. */
  value: TerminalInfo | TerminalOpenError | null;
  /** The panel was removed while the open was in flight: the PTY it gets is closed at once. */
  abandoned: boolean;
}

/** Opens by panel id, until the panel's params carry the terminal id or the panel is gone. */
const opening = new Map<string, OpenEntry>();

/**
 * Who holds terminal ids in this renderer: the dock's panels, the side column's tabs. Each
 * provider registers here, so the stray sweep spares every terminal any of them holds.
 */
const knownIdProviders = new Set<() => ReadonlySet<string>>();
/** Adds a holder of terminal ids to the stray sweep's known set; returns its removal. */
export const addKnownTerminalIds = (provider: () => ReadonlySet<string>): (() => void) => {
  knownIdProviders.add(provider);
  return () => {
    knownIdProviders.delete(provider);
  };
};

/** Every terminal this renderer owns: held by a provider, or answered to an open. */
const knownTerminalIds = (): Set<string> => {
  const known = new Set<string>();
  for (const provider of knownIdProviders) for (const id of provider()) known.add(id);
  for (const entry of opening.values()) {
    if (entry.value !== null && !isOpenError(entry.value)) known.add(entry.value.terminalId);
  }
  return known;
};

/**
 * Opens run one at a time, so the stray sweep of a retried open never sees a PTY that another
 * open has spawned but not yet been answered about.
 */
let openLock: Promise<void> = Promise.resolve();
const withOpenLock = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.promise(() => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => {
        release = r;
      });
      const before = openLock;
      openLock = before.then(() => held);
      return before.then(() => release);
    }),
    () => effect,
    (release) => Effect.sync(release),
  );

/**
 * Before an open whose answer was lost to a socket drop is retried: the lost call may have
 * spawned a PTY nobody will ever attach. Every live PTY of the project that no panel and no open
 * knows about is that stray (opens are serialized), and is closed.
 */
const sweepStrays = (client: ChatClient, projectId: string): Effect.Effect<void> =>
  client.ListTerminals({}).pipe(
    Effect.flatMap((list) => {
      const known = knownTerminalIds();
      const strays = list.filter((t) => t.projectId === projectId && !known.has(t.terminalId));
      if (strays.length > 0) console.info("[aftermath] terminal strays closed:", strays.length);
      return Effect.forEach(strays, (t) => client.CloseTerminal({ terminalId: t.terminalId }), {
        discard: true,
      });
    }),
    Effect.catchCause(() => Effect.void),
  );

/**
 * Once per renderer, after its first layout restore: a renderer that replaced another (a window
 * reopened from the Dock, a reload, a crash) starts with an empty side column, so the column
 * terminals of the one before are held by nothing and nothing can reach them. Every live project
 * PTY that no provider holds (the restored dock panels, the column's tabs, answered opens) is
 * closed. Account terminals (no project) are left alone: their panels re-adopt or re-open them.
 * Runs under the open lock, so an open in flight is either known or not yet spawned.
 */
export const closeUnheldTerminals = async (): Promise<void> => {
  const result = await call((client) =>
    withOpenLock(
      client.ListTerminals({}).pipe(
        Effect.flatMap((list) => {
          const known = knownTerminalIds();
          const unheld = list.filter((t) => t.projectId !== null && !known.has(t.terminalId));
          if (unheld.length > 0)
            console.info("[aftermath] unheld terminals closed:", unheld.length);
          return Effect.forEach(unheld, (t) => client.CloseTerminal({ terminalId: t.terminalId }), {
            discard: true,
          });
        }),
      ),
    ),
  );
  if (!result.ok) console.warn("[aftermath] unheld terminal sweep skipped:", result.error._tag);
};

export const isOpenError = (v: TerminalInfo | TerminalOpenError): v is TerminalOpenError =>
  "_tag" in v && v._tag === "TerminalOpenError";

/** Closes a PTY; idempotent on the server. */
export const closeTerminal = (terminalId: string): void => {
  dropInput(terminalId);
  receivedUnits.delete(terminalId);
  void call((client) => client.CloseTerminal({ terminalId }));
};

/**
 * Opens one PTY for a terminal panel, on the first live connection. Single-flight per
 * `panelId`, so a StrictMode double mount never spawns two shells. A socket that drops
 * mid-open retries on the next connection, after closing the PTY the lost call may have spawned.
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
  /** An earlier attempt's answer was lost: it may have spawned a PTY. */
  let lost = false;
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
    withOpenLock(
      Effect.gen(function* () {
        if (lost) yield* sweepStrays(client, params.projectId);
        lost = true;
        const info = yield* client.OpenTerminal({
          projectId: params.projectId,
          ...(params.threadId === undefined ? {} : { threadId: params.threadId }),
          cols: clampCols(cols),
          rows: clampRows(rows),
        });
        lost = false;
        return info;
      }),
    ).pipe(
      Effect.matchCauseEffect({
        onSuccess: (info) => finish(info),
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const error = Cause.squash(cause);
          if (isTransportError(error)) return Effect.failCause(cause);
          lost = false;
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
  if (terminalId !== undefined) {
    goneTerminals.delete(terminalId);
    setInputLost(terminalId, false);
  }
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

// ---------------------------------------------------------------------------------------------
// Attaching
// ---------------------------------------------------------------------------------------------

/**
 * Streams a terminal's events on every (re)connect: one `replay`, then live `data`, then
 * `exit`. The stream is acked only once every promise `onEvent` returned for a chunk has
 * settled, so a view that has not drawn its output yet holds the server back (and the server
 * pauses the PTY). An unknown terminal (closed, reaped, lost with a server respawn) emits `gone`
 * once and is never attached again. Returns the disposer.
 */
export const attach = (
  terminalId: string,
  onEvent: (e: AttachEvent) => void | Promise<void>,
): (() => void) => {
  let sawExit = false;
  const dispose = onConnected((client) =>
    Stream.runForEachArray(client.AttachTerminal({ terminalId }), (events) => {
      const waits: Promise<void>[] = [];
      for (const e of events) {
        if (e.type === "data" || e.type === "replay") countReceived(terminalId, e.data.length);
        if (e.type === "exit") {
          sawExit = true;
          receivedUnits.delete(terminalId);
        }
        if (e.type === "replay") noteReplay(terminalId, e.lastAppliedSeq);
        const w = onEvent(e);
        if (w !== undefined) waits.push(w);
      }
      return waits.length === 0 ? Effect.void : Effect.promise(() => Promise.all(waits));
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (!sawExit) void onEvent({ type: "superseded" });
        }),
      ),
      Effect.catchTag(TERMINAL_NOT_FOUND_TAG, () =>
        Effect.sync(() => {
          markGone(terminalId);
          onEvent({ type: "gone" });
          // After this run returns: the registration must not interrupt its own fiber.
          queueMicrotask(() => dispose());
        }),
      ),
    ),
  );
  return dispose;
};

/** What a hold reports: the shell's `exit` (then the hold is over), or `gone` for an unknown terminal. */
export type HoldEvent = TerminalHoldEvent | { readonly type: "gone" };

/**
 * Keeps a PTY from the server's detached-TTL reaper without its output (`HoldTerminal`): for a
 * terminal whose view is not mounted. Re-established on every reconnect until disposed; reports
 * `exit` or `gone` once and lets go by itself. Returns the disposer.
 */
export const holdTerminal = (terminalId: string, onEvent: (e: HoldEvent) => void): (() => void) => {
  let over = false;
  const finish = (e: HoldEvent): void => {
    if (over) return;
    over = true;
    receivedUnits.delete(terminalId);
    onEvent(e);
    // After this run returns: the registration must not interrupt its own fiber.
    queueMicrotask(() => dispose());
  };
  const dispose = onConnected((client) =>
    Stream.runForEach(client.HoldTerminal({ terminalId }), (e) =>
      Effect.sync(() => finish(e)),
    ).pipe(
      Effect.catchTag(TERMINAL_NOT_FOUND_TAG, () =>
        Effect.sync(() => {
          markGone(terminalId);
          finish({ type: "gone" });
        }),
      ),
    ),
  );
  return dispose;
};

/**
 * Terminal output (replay and live data, in UTF-16 units) this page has received per terminal,
 * for diagnostics: a held terminal whose view is not mounted must receive none. An entry goes
 * when its terminal ends (exit, gone, closed).
 */
const receivedUnits = new Map<string, number>();
const countReceived = (terminalId: string, units: number): void => {
  receivedUnits.set(terminalId, (receivedUnits.get(terminalId) ?? 0) + units);
};

/** Output units this page has received from a terminal so far (0 before its shell printed anything). */
export const receivedOutputUnits = (terminalId: string): number => receivedUnits.get(terminalId) ?? 0;

/** Whether the terminal ended for this page (its shell exited, it was closed, or the server lost it). */
export const isTerminalGone = (terminalId: string): boolean => goneTerminals.has(terminalId);

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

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

/** A write frozen with its `seq`: resent byte for byte until the server has answered it. */
interface Frozen {
  readonly seq: number;
  readonly data: string;
  readonly bytes: number;
}

/**
 * One terminal's input, for the terminal's whole life in this page (until it is closed or gone):
 * the `seq` counter must carry across re-attaches and reconnects.
 */
interface InputState {
  /** Typed but not yet frozen, in order. */
  readonly queued: Piece[];
  queuedBytes: number;
  inflight: Frozen | null;
  /** The next write's `seq`; `null` until this page's first replay says where the server is. */
  nextSeq: number | null;
  lastAppliedSeq: number;
  /** Bumped by every replay (a fresh attachment). */
  epoch: number;
  readonly wakers: (() => void)[];
  pumping: boolean;
  dropped: boolean;
}

const inputs = new Map<string, InputState>();

const stateOf = (terminalId: string): InputState => {
  let s = inputs.get(terminalId);
  if (s === undefined) {
    s = {
      queued: [],
      queuedBytes: 0,
      inflight: null,
      nextSeq: null,
      lastAppliedSeq: 0,
      epoch: 0,
      wakers: [],
      pumping: false,
      dropped: false,
    };
    inputs.set(terminalId, s);
  }
  return s;
};

const wake = (s: InputState): void => {
  for (const w of s.wakers.splice(0)) w();
};

const nextWake = (s: InputState): Promise<void> =>
  new Promise((resolve) => {
    s.wakers.push(resolve);
  });

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A (re)attachment's replay: where the server's input stands for this terminal. */
const noteReplay = (terminalId: string, lastAppliedSeq: number): void => {
  const s = stateOf(terminalId);
  s.lastAppliedSeq = Math.max(s.lastAppliedSeq, lastAppliedSeq);
  // A reloaded page starts its counter where the server is.
  s.nextSeq = Math.max(s.nextSeq ?? 0, s.lastAppliedSeq + 1);
  s.epoch += 1;
  wake(s);
  if (!s.pumping && (s.inflight !== null || s.queued.length > 0)) void pump(terminalId, s);
};

/** Freezes the queued pieces that fit in one write (at least one) under the next `seq`. */
const freeze = (s: InputState, seq: number): Frozen => {
  let bytes = 0;
  let count = 0;
  for (const piece of s.queued) {
    if (count > 0 && bytes + piece.bytes > TERMINAL_INPUT_MAX_BYTES) break;
    bytes += piece.bytes;
    count += 1;
  }
  const taken = s.queued.splice(0, count);
  s.queuedBytes -= bytes;
  return { seq, data: taken.map((p) => p.data).join(""), bytes };
};

const pump = async (terminalId: string, s: InputState): Promise<void> => {
  s.pumping = true;
  let backoff = INPUT_RETRY_MIN_MS;
  while (!s.dropped) {
    if (s.nextSeq === null) {
      await nextWake(s);
      continue;
    }
    if (s.inflight === null) {
      if (s.queued.length === 0) break;
      s.inflight = freeze(s, s.nextSeq);
      s.nextSeq += 1;
    }
    const frozen = s.inflight;
    // A replay said the server applied it before the answer was lost.
    if (frozen.seq <= s.lastAppliedSeq) {
      s.inflight = null;
      continue;
    }
    const epoch = s.epoch;
    const result = await call((client) =>
      client.WriteTerminal({ terminalId, data: frozen.data, seq: frozen.seq }),
    );
    if (s.dropped) break;
    const tag = result.ok ? null : result.error._tag;
    if (tag === BUSY_TAG) {
      // Not applied: the same seq and bytes again, after a wait; nothing overtakes it.
      await wait(backoff);
      backoff = Math.min(backoff * 2, INPUT_RETRY_MAX_MS);
      continue;
    }
    if (tag === DISCONNECTED_TAG) {
      // Applied or not, only the next replay's `lastAppliedSeq` can tell.
      if (s.epoch === epoch) await nextWake(s);
      continue;
    }
    backoff = INPUT_RETRY_MIN_MS;
    if (tag === TERMINAL_NOT_FOUND_TAG) {
      markGone(terminalId);
      break;
    }
    if (tag !== null) {
      // A write the server could not apply (a defect, too large) is not retried, since a
      // resend could run a command twice. It is shown on the tab instead of vanishing.
      console.warn("[aftermath] terminal write failed:", tag);
      setInputLost(terminalId, true);
    }
    s.inflight = null;
  }
  s.pumping = false;
};

/** Unsent input of a terminal, in bytes: queued plus the write in flight. */
const unsentBytes = (s: InputState): number => s.queuedBytes + (s.inflight?.bytes ?? 0);

/**
 * Sends input in order, in writes of at most `TERMINAL_INPUT_MAX_BYTES`, each with its own
 * `seq`. A `TerminalBusy` resends the same write with backoff; a dropped socket waits for the
 * re-attach's `lastAppliedSeq` and resends only what was not applied. `false` when the input was
 * refused whole: the shell is not reading and `CLIENT_UNSENT_MAX_BYTES` is unsent already.
 */
export const write = (terminalId: string, data: string): boolean => {
  // A gone terminal shows as exited; what is typed into it goes nowhere and holds nothing.
  if (data.length === 0 || goneTerminals.has(terminalId)) return true;
  const s = stateOf(terminalId);
  const pieces = splitInput(data);
  const bytes = pieces.reduce((n, p) => n + p.bytes, 0);
  if (unsentBytes(s) + bytes > CLIENT_UNSENT_MAX_BYTES) return false;
  for (const piece of pieces) s.queued.push(piece);
  s.queuedBytes += bytes;
  if (!s.pumping) void pump(terminalId, s);
  return true;
};

/** Terminals the server no longer knows: no input state is kept for them again. */
const goneTerminals = new Set<string>();

const markGone = (terminalId: string): void => {
  goneTerminals.add(terminalId);
  receivedUnits.delete(terminalId);
  dropInput(terminalId);
};

/** Forgets the input state of a terminal that is gone or being closed. */
const dropInput = (terminalId: string): void => {
  const s = inputs.get(terminalId);
  if (s === undefined) return;
  s.dropped = true;
  s.queued.length = 0;
  s.queuedBytes = 0;
  s.inflight = null;
  inputs.delete(terminalId);
  wake(s);
};

export const resize = (terminalId: string, cols: number, rows: number): void => {
  void call((client) =>
    client.ResizeTerminal({ terminalId, cols: clampCols(cols), rows: clampRows(rows) }),
  );
};

/** Live PTY ids, from the given client (the restore asks on its `GetLayout` connection). */
export const listTerminalIds = (client: ChatClient): Effect.Effect<ReadonlySet<string>, unknown> =>
  client.ListTerminals({}).pipe(Effect.map((list) => new Set(list.map((t) => t.terminalId))));

// ---------------------------------------------------------------------------------------------
// Exited panels
// ---------------------------------------------------------------------------------------------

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

/** Whether a terminal panel's shell has exited (or is gone); `⌘J` never focuses such a panel. */
export const isTerminalExited = (panelId: string): boolean => exitedPanels.has(panelId);

export const useTerminalExited = (panelId: string): boolean =>
  useSyncExternalStore(subscribeExited, () => exitedPanels.has(panelId));

/** Terminal panels whose shell could not be opened (the panel shows "failed" and offers a retry). */
const failedPanels = new Set<string>();

export const setTerminalFailed = (panelId: string, failed: boolean): void => {
  if (failedPanels.has(panelId) === failed) return;
  if (failed) failedPanels.add(panelId);
  else failedPanels.delete(panelId);
  for (const l of exitedListeners) l();
};

export const useTerminalFailed = (panelId: string): boolean =>
  useSyncExternalStore(subscribeExited, () => failedPanels.has(panelId));

/** Terminals that lost a write to a server error: their tab shows it. */
const inputLost = new Set<string>();

const setInputLost = (terminalId: string, lost: boolean): void => {
  if (inputLost.has(terminalId) === lost) return;
  if (lost) inputLost.add(terminalId);
  else inputLost.delete(terminalId);
  for (const l of exitedListeners) l();
};

export const useTerminalInputLost = (terminalId: string | undefined): boolean =>
  useSyncExternalStore(subscribeExited, () =>
    terminalId === undefined ? false : inputLost.has(terminalId),
  );

/** Diagnostics, counts only. */
export const terminalClientDiagnostics = (): {
  opening: number;
  inputStates: number;
  gone: number;
  inputLost: number;
  exited: number;
  exitedListeners: number;
  receivedUnits: Readonly<Record<string, number>>;
} => ({
  opening: opening.size,
  inputStates: inputs.size,
  gone: goneTerminals.size,
  inputLost: inputLost.size,
  exited: exitedPanels.size,
  exitedListeners: exitedListeners.size,
  receivedUnits: Object.fromEntries(receivedUnits),
});
