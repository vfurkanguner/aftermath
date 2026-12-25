import type { DictationEvent } from "./ipc.js";

/*
 * Dictation's two wires, checked: what a renderer may send the main, and what the speech helper
 * (`aftermath-device-helper --speech`, Speech.swift) may send back. Pure, so it is unit-tested.
 */

/** A dictation's id: the renderer's own random token. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** A BCP-47 tag (`en-US`, `tr-TR`, `zh-Hans-CN`), or "" for the system's language. */
const LOCALE_PATTERN = /^(?:[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3})?$/;
/** Contextual strings: a short list of short names (the helper caps it again). */
export const MAX_WORDS = 200;
export const MAX_WORD_LENGTH = 64;
/** One chunk of audio: ~100 ms is 3,200 bytes; anything far past that is not a chunk. */
export const MAX_AUDIO_BYTES = 64 * 1024;

export interface StartRequest {
  readonly id: string;
  readonly locale: string;
  readonly words: readonly string[];
  /** The recogniser asked for; anything but "whisper" is Apple's. */
  readonly engine: "apple" | "whisper";
}

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const idOf = (v: unknown): string | null => (typeof v === "string" && ID_PATTERN.test(v) ? v : null);

export const parseStart = (payload: unknown): StartRequest | null => {
  const o = record(payload);
  const id = idOf(o?.id);
  if (o === null || id === null) return null;
  const locale = o.locale ?? "";
  if (typeof locale !== "string" || !LOCALE_PATTERN.test(locale)) return null;
  const rawWords = o.words ?? [];
  if (!Array.isArray(rawWords)) return null;
  const words = rawWords
    .filter((w): w is string => typeof w === "string")
    .map((w) => w.trim())
    .filter((w) => w !== "" && w.length <= MAX_WORD_LENGTH)
    .slice(0, MAX_WORDS);
  return { id, locale, words, engine: o.engine === "whisper" ? "whisper" : "apple" };
};

/** `{ id }` (stop, cancel). */
export const parseId = (payload: unknown): string | null => idOf(record(payload)?.id);

export const parseAudio = (payload: unknown): { readonly id: string; readonly pcm: Uint8Array } | null => {
  const o = record(payload);
  const id = idOf(o?.id);
  const pcm = o?.pcm;
  if (id === null || !(pcm instanceof Uint8Array)) return null;
  // Whole Int16 samples only.
  if (pcm.byteLength === 0 || pcm.byteLength > MAX_AUDIO_BYTES || pcm.byteLength % 2 !== 0) return null;
  return { id, pcm };
};

export type HelperReady =
  | { readonly available: true; readonly locales: readonly string[]; readonly installed: readonly string[] }
  | { readonly available: false; readonly reason: "macos" | "unavailable" };

export type HelperMessage =
  | { readonly kind: "ready"; readonly ready: HelperReady }
  | { readonly kind: "event"; readonly event: DictationEvent };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
const STATES = new Set(["preparing", "downloading", "listening"]);

/** One line of the helper's stdout, or `null` for anything it does not say. */
export const parseHelperLine = (line: string): HelperMessage | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const o = record(parsed);
  if (o === null) return null;
  if (o.type === "ready") {
    if (o.available === true) {
      return { kind: "ready", ready: { available: true, locales: strings(o.locales), installed: strings(o.installed) } };
    }
    return { kind: "ready", ready: { available: false, reason: o.reason === "macos" ? "macos" : "unavailable" } };
  }
  const id = idOf(o.id);
  if (id === null) return null;
  switch (o.type) {
    case "state":
      return typeof o.state === "string" && STATES.has(o.state)
        ? { kind: "event", event: { type: "state", id, state: o.state as "preparing" | "downloading" | "listening" } }
        : null;
    case "text":
      return typeof o.final === "string" && typeof o.volatile === "string"
        ? { kind: "event", event: { type: "text", id, final: o.final, volatile: o.volatile } }
        : null;
    case "error":
      return {
        kind: "event",
        event: {
          type: "error",
          id,
          reason: typeof o.reason === "string" ? o.reason : "analyzer",
          detail: typeof o.detail === "string" ? o.detail : "",
        },
      };
    case "done":
      return typeof o.text === "string"
        ? { kind: "event", event: { type: "done", id, text: o.text, cancelled: o.cancelled === true } }
        : null;
    default:
      return null;
  }
};

/** The helper's command lines. `whisper`: the folder of the Whisper model that reads the dictation. */
export const startLine = (r: StartRequest, whisper: string | null = null): string =>
  `${JSON.stringify({ type: "start", id: r.id, locale: r.locale, words: r.words, ...(whisper === null ? {} : { whisper }) })}\n`;
export const audioLine = (id: string, pcm: Uint8Array): string =>
  `${JSON.stringify({ type: "audio", id, pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64") })}\n`;
export const stopLine = (id: string): string => `${JSON.stringify({ type: "stop", id })}\n`;
export const cancelLine = (id: string): string => `${JSON.stringify({ type: "cancel", id })}\n`;
