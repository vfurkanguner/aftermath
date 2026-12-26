import { ARTIFACT_NOTE_MAX, type TurnToolResult } from "@aftermath/contracts";

/* What the artifact tools read from an agent's arguments: some agents send every value as text. */

export const ok = (text: string): TurnToolResult => ({ text, isError: false });
export const refused = (text: string): TurnToolResult => ({ text, isError: true });

/** A string argument that says something; blank is as absent. */
export const textOf = (input: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const v = input[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
};
/** A whole number of at least `min`, given as a number or its text. */
export const wholeOf = (input: Readonly<Record<string, unknown>>, key: string, min: number): number | undefined => {
  const v = input[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n >= min ? n : undefined;
};

/** A text argument exactly as given (its spaces count). */
export const rawOf = (input: Readonly<Record<string, unknown>>, key: string): string => {
  const v = input[key];
  return typeof v === "string" ? v : "";
};
/** Names given one per line, or as a list (some agents send one, or its JSON). */
export const namesOf = (v: unknown): string[] => {
  const strings = (list: ReadonlyArray<unknown>): string[] => list.filter((n) => typeof n === "string");
  if (Array.isArray(v)) return strings(v);
  if (typeof v !== "string") return [];
  if (v.trim().startsWith("[")) {
    try {
      const list: unknown = JSON.parse(v);
      if (Array.isArray(list)) return strings(list);
    } catch {
      // Not JSON: names, as they stand.
    }
  }
  return v.split("\n");
};
/** A yes or no, as a boolean or its text; undefined when it is neither. */
export const flagOf = (input: Readonly<Record<string, unknown>>, key: string): boolean | undefined => {
  const v = input[key];
  return v === true || v === "true" ? true : v === false || v === "false" ? false : undefined;
};
/** The text arguments given, by name. */
export const textsOf = <K extends string>(input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<K>): Partial<Record<K, string>> => {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const v = input[key];
    const text = typeof v === "number" || typeof v === "boolean" ? String(v) : textOf(input, key);
    if (text !== undefined) out[key] = text;
  }
  return out;
};
/** Decimal numbers given; one that is not a number is passed on as NaN. */
export const decimalsOf = <K extends string>(input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<K>): Partial<Record<K, number>> => {
  const out: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const v = input[key];
    if (v !== undefined && v !== null && v !== "") out[key] = Number(v);
  }
  return out;
};
/** The number arguments given; one that is not a whole number is passed on as NaN, which a size refuses. */
export const numbersOf = <K extends string>(input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<K>): Partial<Record<K, number>> => {
  const out: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const v = input[key];
    if (v === undefined || v === null || v === "") continue;
    out[key] = wholeOf(input, key, -100_000) ?? Number.NaN;
  }
  return out;
};
export const NOTE_PARAM = { name: "note", description: `What this turn changes, in a few words (at most ${ARTIFACT_NOTE_MAX} characters). The first change of a turn names the version.`, required: false } as const;
