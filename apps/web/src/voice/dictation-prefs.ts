import { useSyncExternalStore } from "react";
import { AUTO_SEND_CHOICES, type AutoSendDelay, DEFAULT_AUTO_SEND_MS } from "./auto-send";
import { DEFAULT_COMMAND_HOTKEY, DEFAULT_HOTKEY, type Hotkey, parseHotkey, serializeHotkey } from "./hotkey";

/*
 * Settings → Dictation: the key, the language, the words to expect and how a dictation sends. Per profile in
 * localStorage, like the theme: they are this Mac's microphone habits, not shared settings.
 */

export interface DictationPrefs {
  /** The dictation key as text ("Alt+Space"); `null` turns the key off (the mic button still works). */
  readonly hotkey: string | null;
  /** The voice command key ("Alt+Shift+Space"); `null` turns voice commands off. Never the dictation key. */
  readonly commandHotkey: string | null;
  /** A BCP-47 tag, or "" for the system's language. */
  readonly locale: string;
  /** Names the recogniser should expect (project names, identifiers), one per entry. */
  readonly words: readonly string[];
  /** Silence (ms) after speech before a dictation sends itself; `null` is Off. */
  readonly autoSendMs: AutoSendDelay;
  /** The microphone's name as macOS gives it, or "" for the system's. */
  readonly microphone: string;
  /** The recogniser: Apple's, or Whisper once its model is downloaded (Apple's until then). */
  readonly engine: "apple" | "whisper";
  /** The voice that reads voice mode's replies (macOS's identifier), or "" for one of each reply's language. */
  readonly replyVoice: string;
}

export const DEFAULT_PREFS: DictationPrefs = {
  hotkey: DEFAULT_HOTKEY,
  commandHotkey: DEFAULT_COMMAND_HOTKEY,
  locale: "",
  words: [],
  autoSendMs: DEFAULT_AUTO_SEND_MS,
  microphone: "",
  engine: "apple",
  replyVoice: "",
};
const STORAGE_KEY = "aftermath.dictation";
const MAX_WORDS = 200;
const MAX_MICROPHONE_NAME = 200;
const MAX_WORD_LENGTH = 64;
const LOCALE_PATTERN = /^(?:[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3})?$/;
const VOICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** The list as typed in Settings (commas or new lines), cleaned: trimmed, no repeats, capped. */
export const parseWords = (text: string): string[] => {
  const seen = new Set<string>();
  for (const raw of text.split(/[\n,]/)) {
    const w = raw.trim();
    if (w !== "" && w.length <= MAX_WORD_LENGTH) seen.add(w);
    if (seen.size >= MAX_WORDS) break;
  }
  return [...seen];
};

/** A stored key, normalised; `null` stays off; missing or broken falls back to `fallback`. */
const keyOf = (v: unknown, fallback: string): string | null => {
  if (v === null) return null;
  const parsed = typeof v === "string" ? parseHotkey(v) : null;
  return parsed === null ? fallback : serializeHotkey(parsed);
};

export const sanitizePrefs = (v: unknown): DictationPrefs => {
  if (typeof v !== "object" || v === null) return DEFAULT_PREFS;
  const o = v as Record<string, unknown>;
  const hotkey = keyOf(o.hotkey, DEFAULT_HOTKEY);
  const command = keyOf("commandHotkey" in o ? o.commandHotkey : DEFAULT_COMMAND_HOTKEY, DEFAULT_COMMAND_HOTKEY);
  // One key, one job: a command key equal to the dictation key is off.
  const commandHotkey = command !== null && command === hotkey ? null : command;
  const locale = typeof o.locale === "string" && LOCALE_PATTERN.test(o.locale) ? o.locale : "";
  const words = Array.isArray(o.words) ? parseWords(o.words.filter((w) => typeof w === "string").join("\n")) : [];
  const autoSendMs = (AUTO_SEND_CHOICES as readonly unknown[]).includes(o.autoSendMs)
    ? (o.autoSendMs as AutoSendDelay)
    : DEFAULT_AUTO_SEND_MS;
  const microphone = typeof o.microphone === "string" && o.microphone.length <= MAX_MICROPHONE_NAME ? o.microphone : "";
  const replyVoice = typeof o.replyVoice === "string" && VOICE_PATTERN.test(o.replyVoice) ? o.replyVoice : "";
  return { hotkey, commandHotkey, locale, words, autoSendMs, microphone, engine: o.engine === "whisper" ? "whisper" : "apple", replyVoice };
};
const sanitize = sanitizePrefs;

const read = (): DictationPrefs => {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === null ? DEFAULT_PREFS : sanitize(JSON.parse(raw));
  } catch {
    return DEFAULT_PREFS;
  }
};

let current: DictationPrefs | null = null;
const listeners = new Set<() => void>();
let watching = false;

export const getDictationPrefs = (): DictationPrefs => {
  if (current === null) current = read();
  if (!watching && typeof window !== "undefined") {
    watching = true;
    // Another window of the same profile changed them: follow.
    window.addEventListener("storage", (e) => {
      if (e.key !== STORAGE_KEY) return;
      current = read();
      for (const l of listeners) l();
    });
  }
  return current;
};

/** Whether two stored keys name the same combination. */
export const sameKey = (a: string | null, b: string | null): boolean => {
  const pa = a === null ? null : parseHotkey(a);
  const pb = b === null ? null : parseHotkey(b);
  return pa !== null && pb !== null && serializeHotkey(pa) === serializeHotkey(pb);
};

/**
 * Saves `patch`. A change that would give both voice keys the same combination is refused
 * (`false`): the other key is never switched off behind the owner's back.
 */
export const setDictationPrefs = (patch: Partial<DictationPrefs>): boolean => {
  const merged = { ...getDictationPrefs(), ...patch };
  if (sameKey(merged.hotkey, merged.commandHotkey)) return false;
  const next = sanitize(merged);
  current = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the choice holds for this session only.
  }
  for (const l of listeners) l();
  return true;
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useDictationPrefs = (): DictationPrefs => useSyncExternalStore(subscribe, getDictationPrefs);

/** The dictation key now, or `null` when it is off. */
export const currentHotkey = (): Hotkey | null => {
  const text = getDictationPrefs().hotkey;
  return text === null ? null : parseHotkey(text);
};

/** The voice command key now, or `null` when it is off. */
export const currentCommandHotkey = (): Hotkey | null => {
  const text = getDictationPrefs().commandHotkey;
  return text === null ? null : parseHotkey(text);
};
