/*
 * The voices on this Mac, for Settings › Dictation's "Reply voice": their order and their
 * names. Pure, so it is unit-tested; `use-reply-voices.ts` asks the desktop for them.
 */

/** The owner's languages first (in their order), then the rest; the better voices first in each. */
export const sortVoices = (voices: readonly SpeechVoice[], preferred: readonly string[]): SpeechVoice[] => {
  const base = (tag: string): string => tag.split("-")[0]?.toLowerCase() ?? tag;
  const order = [...new Set(preferred.map(base))];
  const rank = (v: SpeechVoice): number => {
    const at = order.indexOf(base(v.language));
    return at < 0 ? order.length : at;
  };
  return [...voices].sort(
    (a, b) => rank(a) - rank(b) || a.language.localeCompare(b.language) || b.quality - a.quality || a.name.localeCompare(b.name),
  );
};

/** "Yelda · Türkçe", "Zoe (Premium) · English". macOS already puts the quality in some names. */
export const voiceLabel = (voice: SpeechVoice, language: string): string => {
  const quality = voice.quality >= 3 ? "Premium" : voice.quality === 2 ? "Enhanced" : null;
  const name = quality === null || voice.name.includes("(") ? voice.name : `${voice.name} (${quality})`;
  return `${name} · ${language}`;
};
