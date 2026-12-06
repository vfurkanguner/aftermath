import { useSyncExternalStore } from "react";
import { isRemoteWindow } from "@/remote/remote-config";
import {
  autoSendDelay,
  type Endpointer,
  endpointLevel,
  endpointStatus,
  endpointStop,
  endpointText,
  newEndpointer,
} from "./auto-send";
import { COMMAND_PHRASES, splitTrailingSend } from "./commands";
import { getDictationPrefs } from "./dictation-prefs";
import { MicrophoneError, type Recorder, startRecorder } from "./recorder";
import { joinTranscript } from "./transcript";

/*
 * One dictation at a time, for one composer: the microphone opens, the desktop's on-device
 * recogniser turns the speech into text (shown live above the composer), and when the speaker is
 * done the text goes into that composer at the caret, for the owner to read, edit and send. It is
 * sent for them only when they ask: Enter or Send while it listens, a send phrase at the very end
 * ("…, gönder"), or a silence after speech (Settings › Dictation), shown as a countdown first that
 * Esc stops. Esc otherwise drops it. Nothing is recorded or kept.
 */

export type DictationPhase = "idle" | "starting" | "listening" | "downloading" | "finishing";

/**
 * `dictate`: the text goes into the composer. `command`: the utterance is a voice command
 * (`command-runner.ts`), from its own key; plain dictation never runs a command.
 */
export type DictationPurpose = "dictate" | "command";

export interface DictationView {
  readonly phase: DictationPhase;
  readonly purpose: DictationPurpose;
  /** The composer's dock panel the text goes to (a command's: the chat it acts on, if any). */
  readonly panelId: string | null;
  /** How it was started: a held key stops on release, a tap or the button on the next press. */
  readonly mode: "hold" | "toggle";
  /** Text the recogniser has settled on, and the words it is still unsure of. */
  readonly settled: string;
  readonly volatile: string;
  /** The microphone's level, 0…1. */
  readonly level: number;
  /** The language it listens in (a BCP-47 tag). */
  readonly locale: string;
  /** The live text ends with a send phrase: it will be sent, not only inserted. */
  readonly willSend: boolean;
  /** The auto-send countdown after a silence, while it runs. */
  readonly countdown: { readonly remainingMs: number; readonly totalMs: number } | null;
  /** Finishing to send (not only to insert). */
  readonly sending: boolean;
  /**
   * The last failure, for the composer it happened in (a dictation) or the command bar (a
   * command); cleared by the next dictation or dismissal.
   */
  readonly error: { readonly panelId: string | null; readonly purpose: DictationPurpose; readonly message: string } | null;
}

const IDLE: DictationView = {
  phase: "idle",
  purpose: "dictate",
  panelId: null,
  mode: "toggle",
  settled: "",
  volatile: "",
  level: 0,
  locale: "",
  willSend: false,
  countdown: null,
  sending: false,
  error: null,
};
/** A dictation left running this long stops by itself (a forgotten toggle must not listen all day). */
const MAX_DICTATION_MS = 5 * 60_000;
/** A command is a few words: listening for one stops after this. */
const MAX_COMMAND_MS = 15_000;
/** The recogniser's cap on contextual strings (the desktop's too). */
const MAX_CONTEXT_WORDS = 200;
/** Every command phrase, for the recogniser to expect while it listens for a command. */
const commandWords: readonly string[] = [...new Set(Object.values(COMMAND_PHRASES).flat())];
/** Send phrases, expected while dictating too: "gönder" at the end, not "gönderen". */
const sendWords: readonly string[] = COMMAND_PHRASES.send;
/** A send phrase the recogniser settled on, then this much quiet: it stops and sends. */
const PHRASE_SEND_MS = 1_200;
/** How often a listening dictation checks its silence (and moves the countdown). */
const TICK_MS = 100;
/** After a stop, the final text comes within this or the live text is taken as it is. */
const FINISH_TIMEOUT_MS = 8_000;
/** An error message clears itself after this. */
const ERROR_SHOWN_MS = 8_000;

export const DICTATION_MESSAGES = {
  desktopOnly: "Dictation works in the Aftermath desktop app.",
  "unsupported-os": "Dictation needs macOS 26 or later.",
  "no-helper": "This build has no speech recogniser (build the device helper).",
  "engine-unavailable": "On-device speech recognition isn't available on this Mac.",
  "helper-failed": "The speech recogniser didn't start. Try again.",
  "helper-exited": "The speech recogniser stopped. Try again.",
  "mic-denied": "Aftermath can't use the microphone. Allow it in System Settings › Privacy & Security › Microphone.",
  "mic-restricted": "The microphone is restricted on this Mac.",
  "mic-missing": "No microphone was found.",
  "mic-failed": "The microphone couldn't be opened.",
  "unsupported-locale": "On-device dictation doesn't support this language. Choose another in Settings › Dictation.",
  "locale-unavailable":
    "This Mac doesn't offer an on-device speech model for this language. Choose another in Settings › Dictation.",
  assets: "The speech model for this language couldn't be downloaded. Check the connection and try again.",
  "speech-denied":
    "Aftermath can't use speech recognition. Allow it in System Settings › Privacy & Security › Speech Recognition.",
  analyzer: "Speech recognition failed. Try again.",
} as const;

type MessageKey = keyof typeof DICTATION_MESSAGES;
const messageFor = (reason: string): string =>
  reason in DICTATION_MESSAGES ? DICTATION_MESSAGES[reason as MessageKey] : DICTATION_MESSAGES.analyzer;

/** Joins settled and live text (see `transcript.ts`). */
export { joinTranscript };

interface Session {
  readonly id: string;
  readonly purpose: DictationPurpose;
  /** Always set for `dictate`; a command may have no chat to act on. */
  readonly panelId: string | null;
  recorder: Recorder | null;
  /** Released (or stopped) before the microphone was open. */
  stopWanted: boolean;
  cancelled: boolean;
  /** The recogniser's last error, shown if the dictation ends with no text. */
  error: string | null;
  limit: ReturnType<typeof setTimeout> | null;
  finishing: ReturnType<typeof setTimeout> | null;
  /**
   * The text is to be sent once inserted: asked (Enter, Send) or after a silence ("auto": only
   * if there is text). A send phrase at the end sends without this.
   */
  send: "asked" | "auto" | null;
  /** Esc stopped a send on its way (countdown or phrase): this dictation only inserts, unless asked. */
  noAutoSend: boolean;
  endpointer: Endpointer;
  tick: ReturnType<typeof setInterval> | null;
  phraseTimer: ReturnType<typeof setTimeout> | null;
}

let view: DictationView = IDLE;
let session: Session | null = null;
let errorTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
let unlisten: (() => void) | null = null;
/** Where finished text goes (the composer registers `insertIntoComposer` here, so no import cycle). */
let sink: ((panelId: string, text: string, submit: boolean) => void) | null = null;

const set = (patch: Partial<DictationView>): void => {
  view = { ...view, ...patch };
  for (const l of listeners) l();
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const getDictationView = (): DictationView => view;
/** Calls `l` on every change of the view; returns its remover. */
export const subscribeDictation = subscribe;
export const useDictation = (): DictationView => useSyncExternalStore(subscribe, getDictationView);
export const dictationActive = (): boolean => session !== null;

/**
 * Where finished text goes: into the composer of `panelId`, then (`submit`) sent the way Enter
 * sends it (queued while a turn runs); `text` may be "" to send what is already there.
 */
export const setDictationSink = (fn: (panelId: string, text: string, submit: boolean) => void): void => {
  sink = fn;
};

/** Puts dictated `text` into the composer of `panelId` (a command that was none falls back here). */
export const insertDictated = (panelId: string, text: string): void => sink?.(panelId, text, false);

/** Where a command utterance goes (`command-runner.ts` registers itself, so no import cycle). */
let commandHandler: ((utterance: string, panelId: string | null) => void) | null = null;
export const setCommandHandler = (fn: (utterance: string, panelId: string | null) => void): void => {
  commandHandler = fn;
};

/** The desktop's recogniser; a host's window (remote access) has none: the microphone is this Mac's. */
const bridge = (): DictationBridge | undefined => (isRemoteWindow() ? undefined : window.aftermathShell?.dictation);
export const dictationAvailable = (): boolean => bridge() !== undefined;

const newId = (): string =>
  typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `d${Date.now()}${Math.random().toString(36).slice(2)}`;

const showError = (panelId: string | null, message: string, purpose: DictationPurpose = "dictate"): void => {
  if (errorTimer !== null) clearTimeout(errorTimer);
  set({ error: { panelId, purpose, message } });
  errorTimer = setTimeout(() => {
    errorTimer = null;
    set({ error: null });
  }, ERROR_SHOWN_MS);
};

export const dismissDictationError = (): void => {
  if (errorTimer !== null) clearTimeout(errorTimer);
  errorTimer = null;
  set({ error: null });
};

/** The session is over: the microphone closes and the view goes idle (an error stays shown). */
const end = (s: Session): void => {
  s.recorder?.close();
  s.recorder = null;
  if (s.limit !== null) clearTimeout(s.limit);
  if (s.finishing !== null) clearTimeout(s.finishing);
  stopClocks(s);
  if (session !== s) return;
  session = null;
  set({ ...IDLE, error: view.error });
};

/** The silence clock and the phrase's wait stop (the session finishes or ends). */
const stopClocks = (s: Session): void => {
  if (s.tick !== null) clearInterval(s.tick);
  if (s.phraseTimer !== null) clearTimeout(s.phraseTimer);
  s.tick = null;
  s.phraseTimer = null;
};

/** Whether a send phrase at the end of `text` sends this dictation. */
const phraseSends = (s: Session, text: string): boolean =>
  s.purpose === "dictate" && !s.noAutoSend && getDictationPrefs().sendPhrase && splitTrailingSend(text) !== null;

/**
 * Puts the dictation's text into its composer (a command's: runs it), if there is any, and sends
 * it when asked, after a silence, or when it ends with a send phrase (which is not inserted).
 */
const deliver = (s: Session, text: string): void => {
  const clean = text.trim();
  if (s.purpose === "command") {
    if (clean !== "") commandHandler?.(clean, s.panelId);
    else if (s.error !== null) showError(s.panelId, s.error, s.purpose);
    return;
  }
  const trailing = phraseSends(s, clean) ? splitTrailingSend(clean) : null;
  const body = trailing?.body ?? clean;
  // A phrase alone sends what the composer holds; a silence alone never sends an empty dictation.
  const submit = trailing !== null || s.send === "asked" || (s.send === "auto" && body !== "");
  if (body === "" && s.error !== null) showError(s.panelId, s.error, s.purpose);
  if (s.panelId !== null && (body !== "" || submit)) sink?.(s.panelId, body, submit);
};

/** Whether the live text will be sent as it stands (a phrase at the end); a held key's included. */
const liveWillSend = (s: Session, settled: string, volatile: string): boolean =>
  phraseSends(s, joinTranscript(settled, volatile));

/** New text: the silence starts over, and a settled send phrase sends after a short quiet. */
const onText = (s: Session, settled: string, volatile: string): void => {
  s.endpointer = endpointText(s.endpointer, joinTranscript(settled, volatile), Date.now());
  if (s.phraseTimer !== null) clearTimeout(s.phraseTimer);
  s.phraseTimer = null;
  const willSend = liveWillSend(s, settled, volatile);
  set({ settled, volatile, willSend });
  // Only once the recogniser settled it (nothing live after it), and not while a key is held
  // (letting go sends it then).
  if (willSend && volatile.trim() === "" && phraseSends(s, settled) && view.mode === "toggle" && s.recorder !== null) {
    armPhraseSend(s, PHRASE_SEND_MS);
  }
};

/**
 * Stops and sends after `ms` of quiet following a settled send phrase. Voice meanwhile (the
 * speaker went on: "I want to send… the logs") waits again; new text clears it (`onText`).
 */
const armPhraseSend = (s: Session, ms: number): void => {
  s.phraseTimer = setTimeout(() => {
    s.phraseTimer = null;
    if (session !== s || s.noAutoSend) return;
    const quiet = Date.now() - s.endpointer.lastActivity;
    if (quiet < PHRASE_SEND_MS) armPhraseSend(s, PHRASE_SEND_MS - quiet);
    else stopDictation();
  }, ms);
};

/** Every `TICK_MS` while listening: the silence's countdown, and the send when it runs out. */
const onTick = (s: Session): void => {
  if (session !== s || view.phase === "finishing") return;
  const delay = autoSendDelay(getDictationPrefs().autoSendMs, s.purpose, view.mode);
  const status = endpointStatus(s.endpointer, Date.now(), delay);
  if (status.kind === "due") {
    s.send = "auto";
    stopDictation();
    return;
  }
  const countdown =
    status.kind === "countdown" && delay !== null ? { remainingMs: status.remainingMs, totalMs: delay } : null;
  if (countdown?.remainingMs !== view.countdown?.remainingMs) set({ countdown });
};

const listen = (): void => {
  const api = bridge();
  if (unlisten !== null || api === undefined) return;
  unlisten = api.onEvent((event) => {
    const s = session;
    if (s === null || event.id !== s.id || s.cancelled) return;
    switch (event.type) {
      case "state":
        if (event.state === "downloading") set({ phase: "downloading" });
        else if (event.state === "listening" && view.phase === "downloading") set({ phase: "listening" });
        break;
      case "text":
        onText(s, event.final, event.volatile);
        break;
      case "error":
        s.error = messageFor(event.reason);
        break;
      case "done":
        deliver(s, event.text !== "" ? event.text : joinTranscript(view.settled, view.volatile));
        end(s);
        break;
    }
  });
};

/**
 * Starts a dictation into the composer of `panelId`, or (`purpose` "command") listens for a voice
 * command acting on that chat, if any; a no-op while one runs.
 */
export const startDictation = async (
  panelId: string | null,
  mode: "hold" | "toggle",
  purpose: DictationPurpose = "dictate",
): Promise<void> => {
  if (session !== null) return;
  if (purpose === "dictate" && panelId === null) return;
  const api = bridge();
  if (api === undefined) {
    showError(panelId, DICTATION_MESSAGES.desktopOnly, purpose);
    return;
  }
  dismissDictationError();
  const s: Session = {
    id: newId(),
    purpose,
    panelId,
    recorder: null,
    stopWanted: false,
    cancelled: false,
    error: null,
    limit: null,
    finishing: null,
    send: null,
    noAutoSend: false,
    endpointer: newEndpointer(Date.now()),
    tick: null,
    phraseTimer: null,
  };
  session = s;
  const prefs = getDictationPrefs();
  set({ ...IDLE, phase: "starting", purpose, panelId, mode, locale: prefs.locale === "" ? navigator.language : prefs.locale });
  listen();
  const readiness = await api.prepare().catch(() => ({ ok: false as const, reason: "helper-failed" as const }));
  if (session !== s || s.cancelled) return;
  if (!readiness.ok) {
    end(s);
    showError(panelId, messageFor(readiness.reason), purpose);
    return;
  }
  // Let go before anything was ready (a quick tap of a held key during the first prompt): nothing to do.
  if (s.stopWanted) {
    end(s);
    return;
  }
  // A command's own phrases go first: the recogniser then expects "gönder", not "gönderen". A
  // dictation expects the owner's words first, then the send phrases (when they send).
  const words =
    purpose === "command"
      ? [...new Set([...commandWords, ...prefs.words])].slice(0, MAX_CONTEXT_WORDS)
      : prefs.sendPhrase
        ? [...new Set([...prefs.words, ...sendWords])].slice(0, MAX_CONTEXT_WORDS)
        : prefs.words;
  // The recogniser gets ready while the microphone opens; audio that comes first waits in it.
  api.start(s.id, prefs.locale, words);
  try {
    s.recorder = await startRecorder(
      (pcm) => {
        if (session === s && !s.cancelled) api.audio(s.id, pcm);
      },
      (level) => {
        if (session !== s) return;
        s.endpointer = endpointLevel(s.endpointer, level, Date.now());
        set({ level });
      },
    );
  } catch (error) {
    api.cancel(s.id);
    end(s);
    const kind = error instanceof MicrophoneError ? error.kind : "failed";
    showError(panelId, DICTATION_MESSAGES[kind === "denied" ? "mic-denied" : kind === "missing" ? "mic-missing" : "mic-failed"], purpose);
    return;
  }
  if (session !== s || s.cancelled) {
    s.recorder.close();
    return;
  }
  s.limit = setTimeout(() => stopDictation(), purpose === "command" ? MAX_COMMAND_MS : MAX_DICTATION_MS);
  if (purpose === "dictate") s.tick = setInterval(() => onTick(s), TICK_MS);
  if (view.phase === "starting") set({ phase: "listening" });
  if (s.stopWanted) stopDictation();
};

/**
 * The speaker is done: the microphone closes, the rest is transcribed, then it goes into the
 * composer; `send` (Enter, the Send button) sends it too.
 */
export const stopDictation = (options?: { readonly send?: boolean }): void => {
  const s = session;
  if (s === null || view.phase === "finishing") return;
  if (options?.send === true && s.purpose === "dictate") s.send = "asked";
  if (s.recorder === null) {
    s.stopWanted = true;
    return;
  }
  stopClocks(s);
  const sending = s.send !== null || liveWillSend(s, view.settled, view.volatile);
  set({ phase: "finishing", level: 0, countdown: null, sending });
  // The microphone stays open a moment for the last syllable and hands on what it buffered; only
  // then is the recogniser told the speech is over. A cancel meanwhile closes it at once (`end`).
  const recorder = s.recorder;
  void recorder.finish().then(() => {
    if (session === s && !s.cancelled) bridge()?.stop(s.id);
  });
  s.finishing = setTimeout(() => {
    if (session !== s) return;
    // The recogniser is late (a model still downloading, a slow finish): take the live text and
    // let it go, so it stops working on a dictation nobody waits for.
    bridge()?.cancel(s.id);
    deliver(s, joinTranscript(view.settled, view.volatile));
    end(s);
  }, FINISH_TIMEOUT_MS);
};

/** Drops the dictation: nothing goes into the composer. */
export const cancelDictation = (): void => {
  const s = session;
  if (s === null) return;
  s.cancelled = true;
  bridge()?.cancel(s.id);
  end(s);
};

/**
 * Esc: a send on its way (the countdown, or a send phrase heard) is stopped and the dictation
 * goes on, only inserting from now on; a send already finishing only inserts; otherwise the
 * dictation is dropped.
 */
export const escapeDictation = (): void => {
  const s = session;
  if (s === null) return;
  if (s.purpose === "dictate" && view.phase !== "finishing" && (view.countdown !== null || view.willSend)) {
    s.noAutoSend = true;
    s.endpointer = endpointStop(s.endpointer);
    if (s.phraseTimer !== null) clearTimeout(s.phraseTimer);
    s.phraseTimer = null;
    set({ countdown: null, willSend: false });
    return;
  }
  // A moment late (the countdown ran out, or Send was pressed): the text still goes in, unsent.
  if (s.purpose === "dictate" && view.phase === "finishing" && view.sending) {
    s.noAutoSend = true;
    s.send = null;
    set({ sending: false });
    return;
  }
  cancelDictation();
};

/** A held key or the button pressed again: stop a running dictation of `panelId`, else start one. */
export const toggleDictation = (panelId: string): void => {
  if (session === null) void startDictation(panelId, "toggle");
  else if (session.purpose === "dictate" && session.panelId === panelId) stopDictation();
};

/** The window lost focus: a key's release would never arrive, so a live dictation stops now. */
export const stopOnBlur = (): void => {
  const s = session;
  if (s === null) return;
  if (s.recorder !== null) {
    stopDictation();
    return;
  }
  // Still starting (the system's microphone prompt takes the focus the first time): the key's
  // release may be lost behind it, so a held dictation becomes a toggle; the next press (or ■)
  // ends it instead of a release that never comes.
  if (view.mode === "hold") set({ mode: "toggle" });
};

let warmed = false;
/** Starts the recogniser ahead of the first dictation (no microphone prompt); once per window. */
export const warmDictation = (): void => {
  const api = bridge();
  if (warmed || api === undefined) return;
  warmed = true;
  void api.prepare({ microphone: false }).catch(() => undefined);
};

/** A held dictation became a toggle (the key was only tapped). */
export const keepListening = (): void => {
  if (session !== null) set({ mode: "toggle" });
};
