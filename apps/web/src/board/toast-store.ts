import { useSyncExternalStore } from "react";
import { call } from "@/data/connection";

/*
 * The board's toasts (phase 6): a start toast per run started from this window, with Undo and a
 * whole-second countdown, and short notices (a move that failed). The host (`shell/toast-host`,
 * Task 6) renders `useToasts()`. Each toast owns at most two timers: one `setTimeout` for its
 * dismissal and one for its next 1 s countdown tick. Both are cleared when it is dismissed, and
 * every toast is dropped when the last host unmounts. No animation frame, no interval.
 */

/**
 * At most this many toasts are shown; older ones collapse into "+n". A start toast whose undo
 * window is still open never collapses (final review I1): past this many, the stack scrolls.
 */
export const TOASTS_SHOWN_MAX = 3;
/** A start toast stays this long after its undo window. */
const START_LINGER_MS = 1_500;
/** A notice stays this long. */
const NOTICE_MS = 4_000;
const TICK_MS = 1_000;
const ALREADY_STARTED = "Already started";
const UNDO_FAILED = "Could not undo";

/** What a start toast says it is doing: the host draws its icon from this. */
export type StartToastVerb = "Starting" | "Queued" | "Testing" | typeof ALREADY_STARTED | typeof UNDO_FAILED;

export interface StartToastInput {
  readonly cardId: string;
  readonly runId: string;
  readonly title: string;
  readonly queued: boolean;
  readonly undoMs: number;
  /** A move into Test (e2e), or "Run tests again": `Testing “<title>”…` (ruling K-R1). */
  readonly test?: boolean;
}

export type StartToastPhase = "pending" | "undoing" | "expired" | "failed";

export interface StartToast {
  readonly kind: "start";
  /** The run id: one toast per run. */
  readonly id: string;
  readonly cardId: string;
  readonly runId: string;
  /**
   * The whole sentence: `Starting “<title>”…`, `Queued “<title>”…`, `Testing “<title>”…`, or
   * `Already started` / `Could not undo` once Undo lost or failed. Screen readers (and e2e) read this.
   */
  readonly text: string;
  /** The sentence's verb, shown apart as the toast's first line. */
  readonly verb: StartToastVerb;
  /** The card's title, shown apart as the second line; empty once the verb stands alone. */
  readonly title: string;
  /** The undo window's full length (ms); 0 for a start with no window (Resume). */
  readonly undoMs: number;
  /** `performance.now()` at which the undo window ends: the host's draining bar starts from it. */
  readonly deadline: number;
  /** Whole seconds left in the undo window (0 once it passed). */
  readonly secondsLeft: number;
  readonly phase: StartToastPhase;
  /** False for a start with no undo window (Resume): no Undo button at all. */
  readonly undoable: boolean;
}

export type NoticeTone = "done" | "alert";

export interface NoticeToast {
  readonly kind: "notice";
  readonly id: string;
  readonly text: string;
  /** The caller's say: "done" for good news (the run goes on, the move was saved), else "alert". */
  readonly tone: NoticeTone;
}

export type Toast = StartToast | NoticeToast;

export interface ToastsView {
  /**
   * Newest last: every start toast whose undo window is open, plus the newest others while fewer
   * than `TOASTS_SHOWN_MAX` show. More than that only while that many windows are open.
   */
  readonly shown: readonly Toast[];
  /** Older toasts not shown ("+n"): expired starts and notices only, never an open window. */
  readonly hidden: number;
}

interface Slot {
  toast: Toast;
  /** The server closed the window while this window's own Undo was in flight: its reply ends the toast. */
  closedWhileUndoing?: boolean;
  dismissTimer: ReturnType<typeof setTimeout> | null;
  tickTimer: ReturnType<typeof setTimeout> | null;
  /** `performance.now()` at which the undo window ends (start toasts). */
  readonly deadline: number;
}

const slots = new Map<string, Slot>();
const listeners = new Set<() => void>();
let timers = 0;
let noticeCounter = 0;
const EMPTY_VIEW: ToastsView = Object.freeze({ shown: Object.freeze([]), hidden: 0 });
let view: ToastsView = EMPTY_VIEW;

/** A start toast whose Undo can still be pressed: it must stay reachable (final review I1). */
const windowOpen = (t: Toast): boolean =>
  t.kind === "start" &&
  t.undoable &&
  t.secondsLeft > 0 &&
  (t.phase === "pending" || t.phase === "undoing" || t.phase === "failed");

const publish = (): void => {
  const all = [...slots.values()].map((s) => s.toast);
  if (all.length === 0) view = EMPTY_VIEW;
  else {
    const open = all.filter(windowOpen).length;
    const rest = all.filter((t) => !windowOpen(t));
    const restShown = new Set(rest.slice(Math.max(0, rest.length - Math.max(0, TOASTS_SHOWN_MAX - open))));
    view = {
      shown: all.filter((t) => windowOpen(t) || restShown.has(t)),
      hidden: rest.length - restShown.size,
    };
  }
  for (const l of [...listeners]) l();
};

/** Diagnostics, counts only: live toast timers (dismissals and countdown ticks). */
export const toastDiagnostics = (): { toastTimers: number } => ({ toastTimers: timers });

const arm = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
  timers += 1;
  return setTimeout(() => {
    timers -= 1;
    fn();
  }, ms);
};

const disarm = (timer: ReturnType<typeof setTimeout> | null): null => {
  if (timer !== null) {
    clearTimeout(timer);
    timers -= 1;
  }
  return null;
};

const clearSlot = (slot: Slot): void => {
  slot.dismissTimer = disarm(slot.dismissTimer);
  slot.tickTimer = disarm(slot.tickTimer);
};

/** Removes a toast and clears its timers. */
export const dismissToast = (id: string): void => {
  const slot = slots.get(id);
  if (slot === undefined) return;
  clearSlot(slot);
  slots.delete(id);
  publish();
};

const secondsUntil = (deadline: number): number => Math.max(0, Math.ceil((deadline - performance.now()) / TICK_MS));

const patchStart = (slot: Slot, patch: Partial<StartToast>): void => {
  if (slot.toast.kind !== "start") return;
  slot.toast = { ...slot.toast, ...patch };
  publish();
};

/** One tick timer at a time: re-armed for the next whole second until the window passed. */
const scheduleTick = (id: string): void => {
  const slot = slots.get(id);
  if (slot === undefined || slot.toast.kind !== "start") return;
  const left = slot.deadline - performance.now();
  if (left <= 0) return;
  // To the next whole-second boundary of the remaining time.
  const delay = left % TICK_MS || TICK_MS;
  slot.tickTimer = arm(() => {
    const current = slots.get(id);
    if (current === undefined) return;
    current.tickTimer = null;
    patchStart(current, { secondsLeft: secondsUntil(current.deadline) });
    scheduleTick(id);
  }, delay);
};

const startVerb = (queued: boolean, test: boolean): StartToastVerb => (test ? "Testing" : queued ? "Queued" : "Starting");

const startText = (verb: StartToastVerb, title: string): string => `${verb} “${title}”…`;

/** One toast per run; a second push of the same run is ignored. */
export const pushStartToast = (input: StartToastInput): void => {
  if (slots.has(input.runId)) return;
  const deadline = performance.now() + input.undoMs;
  const verb = startVerb(input.queued, input.test === true);
  const slot: Slot = {
    toast: {
      kind: "start",
      id: input.runId,
      cardId: input.cardId,
      runId: input.runId,
      text: startText(verb, input.title),
      verb,
      title: input.title,
      undoMs: Math.max(0, input.undoMs),
      deadline,
      secondsLeft: Math.ceil(input.undoMs / TICK_MS),
      phase: "pending",
      undoable: input.undoMs > 0,
    },
    dismissTimer: null,
    tickTimer: null,
    deadline,
  };
  slots.set(input.runId, slot);
  armStartDismiss(slot, input.runId, input.undoMs + START_LINGER_MS);
  scheduleTick(input.runId);
  publish();
};

/**
 * A start toast's dismissal. Never while Undo is in flight: the toast stays until Undo's reply
 * says what happened, so a slow reply never looks like a success while the run starts.
 */
const armStartDismiss = (slot: Slot, id: string, ms: number): void => {
  slot.dismissTimer = disarm(slot.dismissTimer);
  slot.dismissTimer = arm(() => {
    slot.dismissTimer = null;
    if (slot.toast.kind === "start" && slot.toast.phase === "undoing") return;
    dismissToast(id);
  }, ms);
};

/** A short notice with fixed copy (never server text); `tone` picks its icon (default: alert). */
export const pushNoticeToast = (text: string, tone: NoticeTone = "alert"): void => {
  noticeCounter += 1;
  const id = `notice-${noticeCounter}`;
  const slot: Slot = { toast: { kind: "notice", id, text, tone }, dismissTimer: null, tickTimer: null, deadline: 0 };
  slots.set(id, slot);
  slot.dismissTimer = arm(() => {
    slot.dismissTimer = null;
    dismissToast(id);
  }, NOTICE_MS);
  publish();
};

/**
 * The server says the window closed early (an agent-opened window the owner moved the card out
 * of, or undid; final review B-M2): the toast goes. Never while its own Undo is in flight (the
 * owner's Undo itself closes the window): that reply ends the toast, whatever it says.
 */
export const closeStartToast = (runId: string): void => {
  const slot = slots.get(runId);
  if (slot === undefined || slot.toast.kind !== "start") return;
  if (slot.toast.phase === "undoing") {
    slot.closedWhileUndoing = true;
    return;
  }
  dismissToast(runId);
};

/**
 * Undo of a start toast: `UndoStart`. Success dismisses the toast; `UndoExpired` (the window
 * passed on the server, which is the judge) swaps the text to `Already started`.
 */
export const undoStartToast = async (runId: string): Promise<void> => {
  const slot = slots.get(runId);
  // A failed Undo (a dropped connection) may be tried again; the server still judges the window.
  if (slot === undefined || slot.toast.kind !== "start") return;
  if (slot.toast.phase !== "pending" && slot.toast.phase !== "failed") return;
  const { cardId } = slot.toast;
  // Held until the reply: no dismissal while undoing.
  slot.dismissTimer = disarm(slot.dismissTimer);
  patchStart(slot, { phase: "undoing" });
  const r = await call((c) => c.UndoStart({ cardId, runId }));
  const current = slots.get(runId);
  if (r.ok || current?.closedWhileUndoing === true) {
    dismissToast(runId);
    return;
  }
  if (current === undefined) return;
  const tag = typeof r.error === "object" && r.error !== null && "_tag" in r.error ? r.error._tag : null;
  if (tag === "UndoExpired") {
    current.tickTimer = disarm(current.tickTimer);
    patchStart(current, { phase: "expired", text: ALREADY_STARTED, verb: ALREADY_STARTED, title: "", secondsLeft: 0 });
    armStartDismiss(current, runId, START_LINGER_MS);
  } else if (tag === "CardNotFound") {
    dismissToast(runId);
  } else {
    // Undo may be tried again while the window is open (the server judges it).
    patchStart(current, { phase: "failed", text: UNDO_FAILED, verb: UNDO_FAILED, title: "" });
    armStartDismiss(current, runId, Math.max(current.deadline - performance.now(), 0) + NOTICE_MS);
  }
};

/**
 * Undo from the card itself (driven by the board snapshot's `undoRunId`): the toast's Undo when
 * this window still shows one, else `UndoStart` directly. A reload or a second window has no
 * toast, but the card still offers Undo for the server's remaining window.
 */
export const undoRun = async (cardId: string, runId: string): Promise<void> => {
  const slot = slots.get(runId);
  if (slot !== undefined && slot.toast.kind === "start") return undoStartToast(runId);
  const r = await call((c) => c.UndoStart({ cardId, runId }));
  if (r.ok) return;
  const tag = typeof r.error === "object" && r.error !== null && "_tag" in r.error ? r.error._tag : null;
  if (tag === "UndoExpired") pushNoticeToast(ALREADY_STARTED, "done");
  else if (tag !== "CardNotFound") pushNoticeToast(UNDO_FAILED);
};

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    // The last host is gone: nothing can show a toast, so none keeps a timer.
    if (listeners.size === 0) {
      for (const slot of slots.values()) clearSlot(slot);
      slots.clear();
      view = EMPTY_VIEW;
    }
  };
};

/** The current view, outside React (unit tests). */
export const toastsView = (): ToastsView => view;

/** The toasts to show (newest last) and how many older ones are folded into "+n". */
export const useToasts = (): ToastsView => useSyncExternalStore(subscribe, () => view);
