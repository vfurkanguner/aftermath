/*
 * Voice mode's speech out (UI v3 P8d), the renderer's request, checked. Pure, so it is unit-tested.
 */

/** An utterance's id: the renderer's own random token. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** A voice's identifier as macOS gives it ("com.apple.voice.compact.tr-TR.Yelda"). */
const VOICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** More than this is cut: a reply read aloud is a summary, the chat holds the rest. */
export const MAX_SPEECH_CHARS = 4_000;

export interface SpeakRequest {
  readonly id: string;
  readonly text: string;
  /** The voice the owner chose, or "" for one of the text's own language. */
  readonly voice: string;
}

/** `{ id, text, voice? }` with text left after trimming, cut to `MAX_SPEECH_CHARS`; `null` otherwise. */
export const parseSpeak = (payload: unknown): SpeakRequest | null => {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const o = payload as Record<string, unknown>;
  if (typeof o.id !== "string" || !ID_PATTERN.test(o.id) || typeof o.text !== "string") return null;
  // Control characters (other than line breaks and tabs) never reach `say`.
  // oxlint-disable-next-line no-control-regex -- control characters are what it drops.
  const text = o.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, MAX_SPEECH_CHARS);
  const voice = typeof o.voice === "string" && VOICE_PATTERN.test(o.voice) ? o.voice : "";
  return text === "" ? null : { id: o.id, text, voice };
};

export interface SpeechVoice {
  readonly id: string;
  readonly name: string;
  /** BCP-47 ("tr-TR"). */
  readonly language: string;
  /** 1 default, 2 enhanced, 3 premium. */
  readonly quality: number;
}

/** The helper's `--voices` output, checked; anything it does not say is left out. */
export const parseVoices = (output: string): SpeechVoice[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((v: unknown): SpeechVoice[] => {
    if (typeof v !== "object" || v === null) return [];
    const o = v as Record<string, unknown>;
    if (typeof o.id !== "string" || !VOICE_PATTERN.test(o.id) || typeof o.name !== "string" || typeof o.language !== "string") return [];
    return [{ id: o.id, name: o.name, language: o.language, quality: typeof o.quality === "number" ? o.quality : 1 }];
  });
};
