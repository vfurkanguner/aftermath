import { useSyncExternalStore } from "react";
import { respond } from "@/data/store";
import { activateSiblingTab } from "@/dock/dock-store";
import { type CommandId, matchCommand } from "./commands";
import { getDictationView, insertDictated, setCommandHandler, subscribeDictation } from "./dictation";
import { type DockCommand, panelVoice, pendingApprovalsOf, runDock } from "./voice-targets";

/*
 * What a spoken command does, and how it is shown. Every command answers in one toast:
 *  - moving around (a new chat, the board, Settings, a terminal, the next tab) happens at once;
 *  - send, approve and stop change things that cannot be taken back, so they wait a few seconds
 *    with an Undo first, and only then run;
 *  - clear runs at once and Undo puts the text back;
 *  - deny waits for a confirmation, spoken ("yes", "evet") or clicked.
 * An utterance that is no command goes into the composer as dictated text, said so in the toast.
 *
 * A waiting send/approve/stop is never dropped by what comes after it: "yes" runs it now, "cancel"
 * (or Undo) drops it, and any other command runs it first, then itself. Its clock stops while the
 * command key listens, so a spoken "cancel" always arrives in time. When it comes due it checks
 * again that it still applies (the message unchanged, the request still waiting) and says what
 * actually happened.
 */

/** How long send, approve and stop wait for an Undo. */
export const UNDO_WINDOW_MS = 3_000;
/** How long an answer stays up. */
const NOTE_MS = 3_500;
/** A confirmation nobody answers goes away (and nothing runs). */
const CONFIRM_MS = 15_000;
const QUOTE_MAX = 60;

export type VoiceToast =
  | { readonly kind: "note"; readonly id: number; readonly text: string }
  /** Runs when its time comes unless undone. */
  | {
      readonly kind: "pending";
      readonly id: number;
      readonly text: string;
      readonly durationMs: number;
      readonly paused: boolean;
      /** A word about what was said meanwhile (not a command, or not now). */
      readonly aside?: string;
    }
  /** Ran; Undo takes it back. */
  | { readonly kind: "undoable"; readonly id: number; readonly text: string }
  /** Waits for a confirmation. */
  | { readonly kind: "confirm"; readonly id: number; readonly text: string; readonly confirmLabel: string; readonly aside?: string };

/** A pending or confirmed action: runs, and says what happened (its note). */
type Act = () => string;

let toast: VoiceToast | null = null;
let nextId = 1;
let timer: ReturnType<typeof setTimeout> | null = null;
/** The toast's action: a pending one's or a confirm's `Act`, or an undoable's undo. */
let action: Act | null = null;
/** The toast's own duration (restarted in full after the command key paused it). */
let durationMs = 0;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

const clearTimer = (): void => {
  if (timer !== null) clearTimeout(timer);
  timer = null;
};

/** Starts (or restarts) the current toast's clock. */
const arm = (): void => {
  clearTimer();
  const current = toast;
  if (current === null || durationMs <= 0) return;
  timer = setTimeout(() => {
    timer = null;
    if (toast?.id !== current.id) return;
    if (current.kind === "pending") runPendingNow();
    // An unanswered confirmation ends saying so: nothing was done.
    else if (current.kind === "confirm") note("No answer, so nothing was done.");
    else show(null);
  }, durationMs);
};

const show = (next: VoiceToast | null, run: Act | null = null, ms = 0): void => {
  toast = next;
  action = run;
  durationMs = ms;
  // While the command key listens, clocks wait (`pauseForListening`).
  if (next?.kind === "pending" && commandListening()) {
    clearTimer();
    toast = { ...next, paused: true };
  } else {
    arm();
  }
  emit();
};

const note = (text: string): void => show({ kind: "note", id: nextId++, text }, null, NOTE_MS);

const pending = (text: string, run: Act): void =>
  show({ kind: "pending", id: nextId++, text, durationMs: UNDO_WINDOW_MS, paused: false }, run, UNDO_WINDOW_MS);

/**
 * Adds `aside` to a waiting toast, keeping its action. Its clock starts over in full (the owner
 * just spoke to it), unless the command key is still listening.
 */
const annotate = (aside: string): void => {
  if (toast?.kind !== "pending" && toast?.kind !== "confirm") return;
  toast = { ...toast, aside };
  if (toast.kind === "pending" && commandListening()) toast = { ...toast, paused: true };
  else if (!commandListening()) arm();
  emit();
};

/** Runs `run` and says what happened; a throw is said too, never a toast stuck on screen. */
const runAndNote = (run: Act | null): void => {
  let text: string;
  try {
    text = run?.() ?? "Done.";
  } catch {
    text = "That didn't work.";
  }
  note(text);
};

/** Runs a waiting action now (its time came, "yes", or another command) and shows what happened. */
const runPendingNow = (): void => {
  if (toast?.kind !== "pending") return;
  const run = action;
  action = null;
  clearTimer();
  runAndNote(run);
};

const commandListening = (): boolean => {
  const view = getDictationView();
  return view.purpose === "command" && view.phase !== "idle";
};

// The command key listening stops a waiting action's clock; it restarts in full afterwards.
let wasListening = false;
subscribeDictation(() => {
  const listening = commandListening();
  if (listening === wasListening) return;
  wasListening = listening;
  if (toast?.kind === "pending") {
    if (listening) clearTimer();
    else arm();
    toast = { ...toast, paused: listening };
    emit();
  } else if (toast?.kind === "confirm") {
    if (listening) clearTimer();
    else arm();
  }
});

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const getVoiceToast = (): VoiceToast | null => toast;
export const useVoiceToast = (): VoiceToast | null => useSyncExternalStore(subscribe, getVoiceToast);

/** The toast's Undo (pending: it never runs; undoable: it is taken back). */
export const undoVoiceToast = (): void => {
  if (toast?.kind === "pending") {
    note("Cancelled.");
  } else if (toast?.kind === "undoable") {
    const undo = action;
    action = null;
    undo?.();
    note("Undone.");
  }
};

/** The confirm toast's Confirm. */
export const confirmVoiceToast = (): void => {
  if (toast?.kind !== "confirm") return;
  const run = action;
  action = null;
  runAndNote(run);
};

export const dismissVoiceToast = (): void => show(null);

const quote = (text: string): string => {
  const t = text.trim();
  return `“${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}”`;
};

const DOCK: Partial<Record<CommandId, { readonly command: DockCommand; readonly text: string }>> = {
  "new-chat": { command: "new-tab", text: "New thread." },
  "open-board": { command: "board", text: "Board." },
  "open-settings": { command: "settings", text: "Settings." },
  "open-terminal": { command: "terminal", text: "Terminal." },
  "open-usage": { command: "usage", text: "Usage." },
  "toggle-sidebar": { command: "toggle-sidebar", text: "Sidebar." },
};

/** Runs what `utterance` says, for the chat panel `panelId` (the one the command key was pressed over). */
export const runVoiceCommand = (utterance: string, panelId: string | null): void => {
  const text = utterance.trim();
  if (text === "") return;
  const match = matchCommand(text);
  const id = match?.id ?? null;
  const waiting = toast?.kind === "pending" || toast?.kind === "confirm";
  if (id === "confirm") {
    if (toast?.kind === "pending") runPendingNow();
    else if (toast?.kind === "confirm") confirmVoiceToast();
    // "Yes" after a clear keeps its Undo up rather than replacing it.
    else if (toast?.kind !== "undoable") note("Nothing to confirm.");
    return;
  }
  // "Stop" while something waits means stop THAT: dropping it can be redone, running it cannot.
  if (id === "cancel" || (id === "stop" && waiting)) {
    // "Cancel" after a clear takes the clear back.
    if (toast?.kind === "undoable") undoVoiceToast();
    else note(waiting ? "Cancelled." : "Nothing to cancel.");
    return;
  }
  if (waiting) {
    // A waiting send/approve/deny is neither run early nor dropped by anything else said now:
    // moving around still works (its toast stays), everything else is answered on the toast.
    const dock = id === null ? undefined : DOCK[id];
    if (dock !== undefined) {
      runDock(dock.command);
      return;
    }
    if (id === "next-tab" || id === "previous-tab") {
      activateSiblingTab(id === "next-tab" ? 1 : -1);
      return;
    }
    annotate(id === null ? `Didn't catch that (${quote(text)}). Say “yes” or “cancel”.` : "Say “yes” or “cancel” for this first.");
    return;
  }
  if (id === null) {
    // Never a guess: what is no command is what the owner said, for the composer.
    if (panelId !== null && panelVoice(panelId) !== null) {
      insertDictated(panelId, text);
      note(`Not a command, added as text: ${quote(text)}`);
    } else {
      note(`Not a command: ${quote(text)}`);
    }
    return;
  }
  const dock = DOCK[id];
  if (dock !== undefined) {
    note(runDock(dock.command) ? dock.text : "Nothing to open that in.");
    return;
  }
  if (id === "next-tab" || id === "previous-tab") {
    if (activateSiblingTab(id === "next-tab" ? 1 : -1)) dismissVoiceToast();
    else note("No other tab here.");
    return;
  }
  const panel = panelVoice(panelId);
  if (panel === null) {
    note("Open a thread first.");
    return;
  }
  const fresh = () => panelVoice(panelId);
  switch (id) {
    case "send": {
      if (!panel.canSend) {
        note("Nothing to send.");
        return;
      }
      // What was there when it was said is what goes; anything typed since stops it.
      const said = panel.text;
      const queued = panel.running;
      pending(queued ? "Queueing the message…" : "Sending the message…", () => {
        const now = fresh();
        if (now === null) return "The thread closed; nothing was sent.";
        if (now.text !== said) return "The message changed; not sent.";
        if (!now.canSend) return "Nothing to send.";
        now.send();
        return queued ? "Queued." : "Sent.";
      });
      return;
    }
    case "stop":
      if (!panel.running) {
        note("Nothing is running.");
        return;
      }
      pending("Stopping the turn…", () => {
        const now = fresh();
        if (now === null || !now.running) return "It had already stopped.";
        now.stop();
        return "Stopped.";
      });
      return;
    case "clear": {
      if (!panel.hasText) {
        note("Nothing to clear.");
        return;
      }
      const undo = panel.clear();
      show({ kind: "undoable", id: nextId++, text: "Cleared the message." }, () => {
        undo();
        return "Undone.";
      }, UNDO_WINDOW_MS * 2);
      return;
    }
    case "approve":
    case "deny": {
      const threadId = panel.threadId;
      const waiting = pendingApprovalsOf(threadId);
      const requestId = waiting[0];
      if (threadId === null || requestId === undefined) {
        note("No request is waiting.");
        return;
      }
      const which = waiting.length > 1 ? `the oldest of ${waiting.length} requests` : "the request";
      /** Answers it if it still waits (it may have been answered by hand meanwhile). */
      const answer = (decision: "approve" | "deny", done: string): Act => () => {
        if (!pendingApprovalsOf(threadId).includes(requestId)) return "That request was already answered.";
        void respond(threadId, requestId, decision);
        return done;
      };
      if (id === "approve") {
        pending(`Approving ${which}…`, answer("approve", "Approved."));
      } else {
        // Saying no to the agent is the one command that asks first.
        show(
          { kind: "confirm", id: nextId++, text: `Deny ${which}? Say “yes” or confirm.`, confirmLabel: "Deny" },
          answer("deny", "Denied."),
          CONFIRM_MS,
        );
      }
      return;
    }
    default:
      return;
  }
};

setCommandHandler(runVoiceCommand);
