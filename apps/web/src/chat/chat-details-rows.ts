import { withoutNoteMarker } from "@aftermath/contracts";
import type { TurnView } from "@/data/thread-view";

/* The chat details' usage list (UI v3 P8d), pure. */

/** The usage list shows the newest turns, this many at most. */
const USAGE_TURNS_SHOWN = 20;
const PROMPT_LABEL_MAX = 48;

/** A turn's label in the usage list: its message's first words. */
export const turnLabel = (turn: Pick<TurnView, "userText">, index: number): string => {
  const words = withoutNoteMarker(turn.userText).replace(/\s+/g, " ").trim();
  if (words === "") return `Turn ${index + 1}`;
  return words.length > PROMPT_LABEL_MAX ? `${words.slice(0, PROMPT_LABEL_MAX - 1)}…` : words;
};

/** The turns with usage, newest first, at most `max`. */
export const usageRows = (turns: ReadonlyArray<TurnView>, max = USAGE_TURNS_SHOWN) =>
  turns
    .map((turn, index) => ({ turn, index }))
    .filter(({ turn }) => turn.usage !== null)
    .reverse()
    .slice(0, max);

