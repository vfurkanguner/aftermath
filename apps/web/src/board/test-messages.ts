/*
 * The Tests tab's text (UI 5): failure messages folded to six lines, a test's name split into its
 * spec and title, and the line under a list the report cut. Pure, so it is unit tested.
 */

/** A failure message longer than this (or than `MESSAGE_SHOWN_LINES`) shows its first part until "Show all". */
const MESSAGE_SHOWN_MAX = 600;
const MESSAGE_SHOWN_LINES = 6;
/** How a test's name is joined (`spec.ts › describe › test`). */
export const NAME_SEPARATOR = " › ";

/** Whether a message is folded: more than six lines or 600 characters. */
export const messageIsLong = (text: string): boolean =>
  text.length > MESSAGE_SHOWN_MAX || text.split("\n").length > MESSAGE_SHOWN_LINES;

/** A long message's first six lines, at most 600 characters, then `…`. */
export const clippedMessage = (text: string): string => {
  if (!messageIsLong(text)) return text;
  const lines = text.split("\n").slice(0, MESSAGE_SHOWN_LINES).join("\n");
  return `${lines.slice(0, MESSAGE_SHOWN_MAX)}…`;
};

/** `spec.ts › describe › test`: the spec file (quiet), and the test's own title. */
export const splitTestName = (name: string): { readonly spec: string | null; readonly test: string } => {
  const parts = name.split(NAME_SEPARATOR);
  return parts.length < 2 ? { spec: null, test: name } : { spec: parts[0]!, test: parts.slice(1).join(NAME_SEPARATOR) };
};

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
/** The line under a list the report cut: skips are not named; failures and flakes are in the report. */
export const moreNotNamedText = (n: number): string => `And ${n} more not named.`;
export const moreFailingText = (n: number): string => `And ${n} more failing ${plural(n, "test", "tests")} in the report.`;
export const moreFlakyText = (n: number): string => `And ${n} more flaky ${plural(n, "test", "tests")} in the report.`;
