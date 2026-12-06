/*
 * Voice commands: a small, fixed grammar (English and Turkish), matched against the WHOLE
 * utterance with a little tolerance for recognition slips. Nothing is guessed: an utterance that
 * matches no phrase closely, or two commands equally, is no command (the caller falls back to
 * dictation). Pure, so it is unit-tested; what each command does is `command-runner.ts`.
 */

export type CommandId =
  | "send"
  | "stop"
  | "approve"
  | "deny"
  | "clear"
  | "new-chat"
  | "open-board"
  | "open-settings"
  | "open-terminal"
  | "open-usage"
  | "next-tab"
  | "previous-tab"
  | "toggle-sidebar"
  | "confirm"
  | "cancel";

/** Each command's phrases, as people say them; normalised (`normalize`) before matching. */
export const COMMAND_PHRASES: Readonly<Record<CommandId, readonly string[]>> = {
  send: [
    "send",
    "send it",
    "send now",
    "send message",
    "send the message",
    "submit",
    "gönder",
    "şimdi gönder",
    "yolla",
    "mesajı gönder",
    "gönder bunu",
  ],
  stop: ["stop", "stop it", "stop the turn", "stop the agent", "interrupt", "halt", "dur", "durdur", "kes", "ajanı durdur"],
  approve: ["approve", "approve it", "allow", "allow it", "accept", "onayla", "izin ver", "kabul et"],
  deny: ["deny", "deny it", "reject", "decline", "reddet", "izin verme", "reddet bunu"],
  clear: ["clear", "clear message", "clear the message", "clear composer", "temizle", "mesajı temizle", "metni temizle"],
  "new-chat": ["new chat", "new thread", "new tab", "start a new chat", "yeni sohbet", "yeni chat", "yeni sekme"],
  "open-board": ["board", "open board", "open the board", "show board", "show the board", "kanban", "panoyu aç", "board'u aç", "board aç"],
  "open-settings": ["settings", "open settings", "show settings", "ayarlar", "ayarları aç"],
  "open-terminal": ["terminal", "open terminal", "open the terminal", "terminali aç", "terminal aç"],
  "open-usage": ["usage", "show usage", "open usage", "kullanım", "kullanımı göster"],
  "next-tab": ["next tab", "next", "sonraki sekme", "sonraki"],
  "previous-tab": ["previous tab", "previous", "last tab", "önceki sekme", "önceki"],
  "toggle-sidebar": ["sidebar", "toggle sidebar", "toggle the sidebar", "kenar çubuğu", "yan menü"],
  confirm: ["yes", "confirm", "yes confirm", "do it", "evet", "tamam", "onaylıyorum"],
  cancel: [
    "cancel",
    "never mind",
    "nevermind",
    "no",
    "undo",
    "wait",
    "hold on",
    "iptal",
    "vazgeç",
    "boş ver",
    "hayır",
    "geri al",
    "bekle",
  ],
};

/** Words around a command that carry nothing ("please send", "hey Aftermath, stop"). */
const FILLERS = new Set([
  "please",
  "pls",
  "hey",
  "ok",
  "okay",
  "now",
  "aftermath",
  "lutfen",
  "simdi",
  "hadi",
  "tamamdir",
]);
/** Longer than this (after fillers) is a sentence, not a command. */
export const MAX_COMMAND_WORDS = 5;

/**
 * Lowercased, accents folded (Turkish ı/İ/ç/ğ/ö/ş/ü onto ASCII, so a recogniser's spelling
 * either way matches), apostrophes dropped ("board'u" → "boardu"), other punctuation a space.
 */
export const normalize = (text: string): string =>
  text
    .replace(/[İI]/g, "i")
    .replace(/ı/g, "i")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");

const stripFillers = (words: string[]): string[] => {
  let start = 0;
  let end = words.length;
  while (start < end && FILLERS.has(words[start] ?? "")) start++;
  while (end > start && FILLERS.has(words[end - 1] ?? "")) end--;
  return words.slice(start, end);
};

/** Edit distance (insert, delete, substitute), for recognition slips like "sen" for "send". */
export const editDistance = (a: string, b: string): number => {
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
};

/** How many slips a phrase of `length` characters forgives: none under 5, one per 6 after. */
const tolerance = (length: number): number => (length < 5 ? 0 : Math.floor(length / 6));

const PHRASES: ReadonlyArray<{ readonly id: CommandId; readonly phrase: string }> = (
  Object.entries(COMMAND_PHRASES) as Array<[CommandId, readonly string[]]>
).flatMap(([id, phrases]) => phrases.map((p) => ({ id, phrase: normalize(p) })));

export interface CommandMatch {
  readonly id: CommandId;
  /** The phrase it matched (normalised). */
  readonly phrase: string;
}

/** The command `utterance` is, or `null` when it is none (or could be two). */
export const matchCommand = (utterance: string): CommandMatch | null => {
  const words = stripFillers(normalize(utterance).split(" ").filter((w) => w !== ""));
  if (words.length === 0 || words.length > MAX_COMMAND_WORDS) return null;
  const said = words.join(" ");
  let best: { id: CommandId; phrase: string; distance: number } | null = null;
  let tied = false;
  for (const { id, phrase } of PHRASES) {
    const distance = editDistance(said, phrase);
    if (distance > tolerance(phrase.length)) continue;
    if (best === null || distance < best.distance) {
      best = { id, phrase, distance };
      tied = false;
    } else if (distance === best.distance && id !== best.id) {
      tied = true;
    }
  }
  return best === null || tied ? null : { id: best.id, phrase: best.phrase };
};

/*
 * A send phrase at the very END of a dictation ("fix the parser, gönder"): the dictated text goes
 * in and the composer sends it. Only the last words count, matched exactly (a dictation is free
 * text: "önder" is a name, not a slip of "gönder"); "I'll send it tomorrow" is just text.
 */

/** The send phrases, as normalised word lists, longest first (so "mesajı gönder" wins over "gönder"). */
const SEND_PHRASES: ReadonlyArray<readonly string[]> = COMMAND_PHRASES.send
  .map((p) => normalize(p).split(" "))
  .sort((a, b) => b.length - a.length);

/** Words of the original text with where they start, so the body keeps its own spelling. */
const WORD = /[\p{L}\p{N}'’`]+/gu;

/** What a trailing send phrase leaves to insert: the body may be "" (the phrase was all there was). */
export interface TrailingSend {
  readonly body: string;
  /** The phrase as it was said (with what followed it: "gönder." / "send it please"). */
  readonly phrase: string;
}

/** Cut after the body: separators a speaker's pause leaves before the phrase (a full stop stays). */
const TRAILING_SEPARATORS = /[\s,;:\-–—]+$/u;

/** `text` without a send phrase it ENDS with (fillers and punctuation after it too), or `null`. */
export const splitTrailingSend = (text: string): TrailingSend | null => {
  const words = [...text.matchAll(WORD)].map((m) => ({ at: m.index, norm: normalize(m[0]) })).filter((w) => w.norm !== "");
  let end = words.length;
  // "send it please." / "gönder lütfen": what follows the phrase carries nothing.
  while (end > 0 && FILLERS.has(words[end - 1]?.norm ?? "")) end--;
  for (const phrase of SEND_PHRASES) {
    const start = end - phrase.length;
    if (start < 0) continue;
    if (!phrase.every((w, i) => words[start + i]?.norm === w)) continue;
    const at = words[start]?.at ?? 0;
    return { body: text.slice(0, at).replace(TRAILING_SEPARATORS, "").trim(), phrase: text.slice(at).trim() };
  }
  return null;
};
