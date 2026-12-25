import type { TurnToolResult } from "@aftermath/contracts";

/** Reading an agent's tool arguments: every value may come as text, whatever its type. */

type Input = Readonly<Record<string, unknown>>;

export const ok = (text: string): TurnToolResult => ({ text, isError: false });
export const refused = (text: string): TurnToolResult => ({ text, isError: true });

/** A string argument as given; absent (or not a string) is undefined. */
export const rawText = (input: Input, key: string): string | undefined => {
  const v = input[key];
  return typeof v === "string" ? v : undefined;
};
/** A string argument that says something, trimmed; blank is as absent. */
export const word = (input: Input, key: string): string | undefined => {
  const v = rawText(input, key)?.trim();
  return v === "" ? undefined : v;
};
/** A whole number of at least `min`, given as a number or its text. */
export const whole = (input: Input, key: string, min: number): number | undefined => {
  const v = input[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n >= min ? n : undefined;
};
/** True or false, as a boolean or its text; anything else is undefined. */
export const flag = (input: Input, key: string): boolean | undefined => {
  const v = input[key];
  if (v === true || v === "true") return true;
  return v === false || v === "false" ? false : undefined;
};
