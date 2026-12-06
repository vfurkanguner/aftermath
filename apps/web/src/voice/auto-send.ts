/*
 * Auto-send after silence: the end of what the owner says, detected the way voice assistants do
 * it, and never blind. The end of an utterance is BOTH no new text from the recogniser AND a quiet
 * microphone for `delayMs`; it only counts after real speech (some text), and anything new (text
 * or voice) starts it over. The last `COUNTDOWN_MS` are shown as a countdown the owner can stop.
 * Pure (time is passed in), so it is unit-tested; `dictation.ts` drives it.
 */

/** Settings' choices for the silence before an auto-send; `null` is Off. */
export const AUTO_SEND_CHOICES = [null, 2_000, 3_500, 5_000] as const;
export type AutoSendDelay = (typeof AUTO_SEND_CHOICES)[number];
export const DEFAULT_AUTO_SEND_MS: AutoSendDelay = 3_500;

/** The visible countdown before an auto-send. */
export const COUNTDOWN_MS = 1_500;

/**
 * Voice, not a click: the level must stay above the threshold this long. Chromium's fake
 * microphone beeps 20 ms twice a second; a cough or a keyboard clack is as short.
 */
export const VOICE_MIN_MS = 150;
/** Above the room's own noise by this much (levels are 0…1 over -60…0 dB: 0.15 ≈ 9 dB). */
const VOICE_MARGIN = 0.15;
/** Quieter than this is silence whatever the room. */
const VOICE_FLOOR = 0.3;
/** The noise floor falls to a quieter level fast and rises to a louder one slowly (a fan, a hum). */
const FLOOR_FALL_MS = 100;
const FLOOR_RISE_MS = 4_000;

export interface Endpointer {
  /** Text has come and the clock runs (silence before any speech never sends). */
  readonly heard: boolean;
  /** When the last text or voice came. */
  readonly lastActivity: number;
  /** The last text seen, to tell new text from the same one sent again. */
  readonly text: string;
  /** The room's noise level, followed over time. */
  readonly floor: number;
  /** Since when the level has been above voice, or `null`. */
  readonly loudSince: number | null;
  readonly lastLevelAt: number | null;
  /** Auto-send was stopped for this dictation (Esc during the countdown). */
  readonly stopped: boolean;
}

export const newEndpointer = (now: number): Endpointer => ({
  heard: false,
  lastActivity: now,
  text: "",
  floor: VOICE_FLOOR - VOICE_MARGIN,
  loudSince: null,
  lastLevelAt: null,
  stopped: false,
});

/** The recogniser's text now (settled and live joined): new text is activity. */
export const endpointText = (e: Endpointer, text: string, now: number): Endpointer => {
  const t = text.trim();
  if (t === e.text) return e;
  return { ...e, text: t, heard: e.heard || t !== "", lastActivity: now };
};

/** A microphone level (0…1): sustained voice above the room's noise is activity. */
export const endpointLevel = (e: Endpointer, level: number, now: number): Endpointer => {
  const dt = e.lastLevelAt === null ? 0 : Math.max(0, now - e.lastLevelAt);
  const tau = level < e.floor ? FLOOR_FALL_MS : FLOOR_RISE_MS;
  const floor = e.lastLevelAt === null ? Math.min(e.floor, level) : e.floor + (level - e.floor) * Math.min(1, dt / tau);
  const loud = level >= Math.max(VOICE_FLOOR, e.floor + VOICE_MARGIN);
  const loudSince = loud ? (e.loudSince ?? now) : null;
  const voiced = loudSince !== null && now - loudSince >= VOICE_MIN_MS;
  return { ...e, floor, loudSince, lastLevelAt: now, lastActivity: voiced ? now : e.lastActivity };
};

/** Esc during the countdown: no auto-send for the rest of this dictation. */
export const endpointStop = (e: Endpointer): Endpointer => ({ ...e, stopped: true });

export type EndpointStatus =
  | { readonly kind: "off" }
  /** Waiting for speech, or for the silence to grow. */
  | { readonly kind: "quiet" }
  /** The visible countdown: `remainingMs` until the send. */
  | { readonly kind: "countdown"; readonly remainingMs: number }
  | { readonly kind: "due" };

/** Where the auto-send stands at `now`, for a silence of `delayMs` (`null`: Off). */
export const endpointStatus = (e: Endpointer, now: number, delayMs: number | null): EndpointStatus => {
  if (delayMs === null || e.stopped) return { kind: "off" };
  if (!e.heard || e.text === "") return { kind: "quiet" };
  const remainingMs = delayMs - (now - e.lastActivity);
  if (remainingMs <= 0) return { kind: "due" };
  return remainingMs <= COUNTDOWN_MS ? { kind: "countdown", remainingMs } : { kind: "quiet" };
};

/**
 * The silence before an auto-send for a dictation, or `null` when it never auto-sends: a voice
 * command, a held key (letting go inserts, as always), or Off in Settings.
 */
export const autoSendDelay = (
  setting: number | null,
  purpose: "dictate" | "command",
  mode: "hold" | "toggle",
): number | null => (purpose !== "dictate" || mode === "hold" ? null : setting);
