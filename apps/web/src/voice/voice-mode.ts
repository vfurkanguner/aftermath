import type { ThreadStatus } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import type { TurnView } from "@/data/thread-view";
import { isRemoteWindow } from "@/remote/remote-config";
import {
  cancelDictation,
  type DictationPhase,
  dictationAvailable,
  getDictationView,
  sendDictated,
  setVoiceHandler,
  startDictation,
  subscribeDictation,
} from "./dictation";
import { getDictationPrefs } from "./dictation-prefs";
import { type VoiceSent, voiceReplyStep } from "./voice-loop";

/*
 * Voice mode (UI v3 P8d, ChatSlack's voice overlay): a hands-free loop on one chat. It listens
 * (dictation's recogniser, purpose `voice`); when the speaker falls silent the words are sent as
 * Enter sends them; it waits while the agent works ("thinking"); the reply is read aloud by
 * macOS's own speech through the desktop shell ("speaking"); then it listens again. Mute keeps the
 * microphone closed (the loop goes on reading replies); End, Esc, the window losing focus, or a
 * turn that stops for the owner's approval end it. Nothing heard or said is kept.
 */

export type VoicePhase = "listening" | "thinking" | "speaking";

export interface VoiceModeView {
  readonly active: boolean;
  readonly panelId: string | null;
  readonly threadId: string | null;
  readonly phase: VoicePhase;
  /** The microphone is closed by the owner: listening waits for Unmute. */
  readonly muted: boolean;
  /** What was last sent (shown while the agent thinks). */
  readonly said: string;
  /** What is being read aloud. */
  readonly reply: string;
  /** Why voice mode ended or what went wrong, shown on that chat's composer for a while. */
  readonly notice: { readonly panelId: string; readonly text: string } | null;
}

const IDLE: VoiceModeView = {
  active: false,
  panelId: null,
  threadId: null,
  phase: "listening",
  muted: false,
  said: "",
  reply: "",
  notice: null,
};

export const VOICE_MESSAGES = {
  approval: "Voice mode stopped: the agent is waiting for your approval.",
  failed: "Voice mode stopped: the turn ended without a reply.",
  nothingHeard: "Voice mode stopped: nothing was heard.",
  speechFailed: "The reply couldn't be read aloud.",
  unavailable: "Voice mode works in the Aftermath desktop app.",
} as const;

/** A notice clears itself after this. */
const NOTICE_MS = 8_000;

let view: VoiceModeView = IDLE;
const listeners = new Set<() => void>();
/** What was sent and is waiting for its reply. */
let sent: VoiceSent | null = null;
/** The last turn the panel's view held (the turn a send comes after). */
let lastTurnId: string | null = null;
/** The utterance being spoken, so a late `speak` result of an older one is ignored. */
let speaking: string | null = null;
/** A listen asked of the recogniser and not yet answered (its end without an answer ends the loop). */
let listening = false;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeDictation: (() => void) | null = null;

const set = (patch: Partial<VoiceModeView>): void => {
  view = { ...view, ...patch };
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const getVoiceMode = (): VoiceModeView => view;
export const useVoiceMode = (): VoiceModeView => useSyncExternalStore(subscribe, getVoiceMode);

const speechOut = (): SpeechOutBridge | undefined => (isRemoteWindow() ? undefined : window.aftermathShell?.speechOut);

/** The recogniser and the system's speech are both here (this Mac's desktop window). */
export const voiceModeAvailable = (): boolean => dictationAvailable() && speechOut() !== undefined;

const newId = (): string =>
  typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `v${Date.now()}${Math.random().toString(36).slice(2)}`;

const showNotice = (panelId: string | null, text: string): void => {
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = null;
  if (panelId === null) return;
  set({ notice: { panelId, text } });
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    set({ notice: null });
  }, NOTICE_MS);
};

export const dismissVoiceNotice = (): void => {
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = null;
  set({ notice: null });
};

/** The window lost focus: the microphone stops listening to a room nobody watches. */
const onBlur = (): void => {
  // The system's first microphone prompt takes the focus while the recogniser starts.
  if (view.phase === "listening" && getDictationView().phase === "starting") return;
  endVoiceMode();
};

/** Opens the microphone for the next utterance (unless muted). */
const listen = (): void => {
  if (!view.active || view.panelId === null) return;
  set({ phase: "listening", reply: "" });
  if (view.muted) return;
  listening = true;
  void startDictation(view.panelId, "toggle", "voice");
};

/** The dictation's phase at its last change (a change to idle is an utterance's end). */
let dictationPhase: DictationPhase = "idle";

/** Dictation went idle: an utterance's end that brought no answer (a failure, Esc, a cancel). */
const onDictation = (): void => {
  const d = getDictationView();
  const was = dictationPhase;
  dictationPhase = d.phase;
  // Only an end counts: a change while still idle (an old error cleared as it starts) is none.
  if (!listening || d.phase !== "idle" || was === "idle") return;
  listening = false;
  if (!view.active || view.phase !== "listening" || view.muted) return;
  const message = d.error?.purpose === "voice" ? d.error.message : null;
  endVoiceMode(message);
};

/** The utterance ended (`dictation.ts`): send it, or end when nothing was heard. */
setVoiceHandler((text, error) => {
  listening = false;
  if (!view.active || view.panelId === null || view.phase !== "listening") return;
  if (text === "") {
    endVoiceMode(error ?? VOICE_MESSAGES.nothingHeard);
    return;
  }
  sent = { text, afterTurnId: lastTurnId };
  set({ phase: "thinking", said: text });
  sendDictated(view.panelId, text);
});

/** Starts voice mode on the chat of `panelId`; a no-op where it cannot run. */
export const startVoiceMode = (panelId: string, threadId: string): void => {
  if (view.active) endVoiceMode();
  if (!voiceModeAvailable()) {
    showNotice(panelId, VOICE_MESSAGES.unavailable);
    return;
  }
  dismissVoiceNotice();
  sent = null;
  speaking = null;
  set({ ...IDLE, active: true, panelId, threadId });
  dictationPhase = getDictationView().phase;
  unsubscribeDictation = subscribeDictation(onDictation);
  window.addEventListener("blur", onBlur);
  listen();
};

/** Ends voice mode: the microphone closes and nothing more is read aloud. */
export const endVoiceMode = (notice: string | null = null): void => {
  if (!view.active) return;
  const panelId = view.panelId;
  window.removeEventListener("blur", onBlur);
  unsubscribeDictation?.();
  unsubscribeDictation = null;
  if (listening && getDictationView().purpose === "voice") cancelDictation();
  listening = false;
  sent = null;
  if (speaking !== null) speechOut()?.stop();
  speaking = null;
  set({ ...IDLE, notice: view.notice });
  if (notice !== null) showNotice(panelId, notice);
};

/** Mute: the microphone closes (what it heard so far is dropped); Unmute opens it again. */
export const toggleVoiceMute = (): void => {
  if (!view.active) return;
  const muted = !view.muted;
  set({ muted });
  if (muted) {
    if (listening) {
      listening = false;
      cancelDictation();
    }
  } else if (view.phase === "listening") {
    listen();
  }
};

/** Stops the reply being read and listens at once. */
export const interruptVoice = (): void => {
  if (!view.active || view.phase !== "speaking") return;
  speaking = null;
  speechOut()?.stop();
  listen();
};

/** Reads `text` aloud, then listens again. */
const speak = (text: string): void => {
  const api = speechOut();
  const id = newId();
  speaking = id;
  set({ phase: "speaking", reply: text });
  if (api === undefined) {
    speaking = null;
    listen();
    return;
  }
  void api
    .speak(id, text, getDictationPrefs().replyVoice)
    .catch((): SpeechOutResult => ({ ok: false, reason: "failed" }))
    .then((result) => {
      if (speaking !== id) return;
      speaking = null;
      if (!result.ok) showNotice(view.panelId, VOICE_MESSAGES.speechFailed);
      listen();
    });
};

/**
 * The chat's turns and status as its panel holds them (the overlay passes each change): the sent
 * utterance's reply is read once it ends; a turn that needs approval ends voice mode.
 */
export const observeVoiceThread = (threadId: string, turns: ReadonlyArray<TurnView>, status: ThreadStatus | undefined): void => {
  if (!view.active || view.threadId !== threadId) return;
  if (sent === null) {
    lastTurnId = turns.at(-1)?.turnId ?? null;
    if (status === "awaiting-approval") endVoiceMode(VOICE_MESSAGES.approval);
    return;
  }
  const step = voiceReplyStep(turns, status, sent);
  switch (step.kind) {
    case "wait":
      return;
    case "approval":
      endVoiceMode(VOICE_MESSAGES.approval);
      return;
    case "ended":
      endVoiceMode(VOICE_MESSAGES.failed);
      return;
    case "reply":
      sent = null;
      lastTurnId = step.turnId;
      speak(step.text);
      return;
  }
};

/** The overlay's panel went away (closed, or the chat moved): voice mode ends with it. */
const releaseVoicePanel = (panelId: string): void => {
  if (view.active && view.panelId === panelId) endVoiceMode();
};

/** How many overlays are on each panel now. */
const held = new Map<string, number>();

/**
 * The overlay is on `panelId` until the returned release (its effect's cleanup). The release waits a
 * microtask, so a StrictMode remount (cleanup, then setup) doesn't end what was just started.
 */
export const holdVoicePanel = (panelId: string): (() => void) => {
  held.set(panelId, (held.get(panelId) ?? 0) + 1);
  return () => {
    const left = (held.get(panelId) ?? 1) - 1;
    if (left > 0) held.set(panelId, left);
    else held.delete(panelId);
    queueMicrotask(() => {
      if (!held.has(panelId)) releaseVoicePanel(panelId);
    });
  };
};
