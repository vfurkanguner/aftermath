/*
 * Card keys (owner 2026-12-15): every card has a short human key, its project's key and a number
 * that increments per project and is never reused ("AFT-1", "AFT-2"). The uuid stays the card's id
 * everywhere; the key is what people say, type and search.
 */

/** A project key: an uppercase letter, then 1 to 9 uppercase letters or digits ("AFT", "PB2"). */
export const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
export const PROJECT_KEY_MAX = 10;

/** A card key as typed: "AFT-123", "aft-123", " AFT-123 " (case-insensitive, trimmed). */
const CARD_KEY_TEXT = /^\s*([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,9})\s*$/;

export const isProjectKey = (key: string): boolean => PROJECT_KEY_PATTERN.test(key);

/** The card's key: "AFT-12". */
export const cardKeyOf = (projectKey: string, number: number): string => `${projectKey}-${number}`;

/** "AFT-123" → its project key and number; null when the text is no card key. */
export const parseCardKey = (text: string): { readonly projectKey: string; readonly number: number } | null => {
  const m = CARD_KEY_TEXT.exec(text);
  if (m === null) return null;
  const number = Number(m[2]);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { projectKey: m[1]!.toUpperCase(), number };
};

/** The words of a project name: "aftermath" → [aftermath]; "posely-backend", "PoselyBackend" → [posely, backend]. */
const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0);

/**
 * The key a new project gets from its name, as Jira does: one word → its first three letters
 * ("aftermath" → AFT); several words → their initials ("posely-backend" → PB, up to four). A name
 * with no letter gets "PRJ". When the key is taken by another project, a number is added (AFT2,
 * AFT3...).
 */
export const deriveProjectKey = (name: string, taken: ReadonlyArray<string> = []): string => {
  const words = wordsOf(name).map((w) => w.toUpperCase());
  const first = words.findIndex((w) => /^[A-Z]/.test(w));
  const usable = first === -1 ? [] : words.slice(first);
  let base: string;
  if (usable.length === 0) base = "PRJ";
  else if (usable.length === 1) base = usable[0]!.slice(0, 3);
  else base = usable.map((w) => w[0]).join("").slice(0, 4);
  if (base.length < 2) base = (usable[0] ?? "PRJ").slice(0, 3).padEnd(2, "X");
  const used = new Set(taken.map((k) => k.toUpperCase()));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, PROJECT_KEY_MAX - String(n).length)}${n}`;
    if (!used.has(candidate)) return candidate;
  }
};
