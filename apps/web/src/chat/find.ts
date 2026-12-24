import type { TurnView } from "@/data/thread-view";
import { segmentParts, splitTurn } from "./segments";
import { plainText } from "./turn-rail/preview-text";

/** What a turn shows without opening anything: the message, then the agent's words. */
const shownText = (turn: TurnView): string => {
  const segments = segmentParts(turn.parts);
  const shown = turn.state === "running" ? segments : splitTurn(segments).shown;
  const words = shown.flatMap((s) => (s.kind === "part" && s.part.kind === "text" ? [plainText(s.part.text)] : []));
  return [turn.userText, ...words].join("\n");
};

/** A settled turn never changes, so its text is read once. */
const texts = new WeakMap<TurnView, string>();
const textOf = (turn: TurnView): string => {
  const known = texts.get(turn);
  if (known !== undefined) return known;
  const text = shownText(turn).toLowerCase();
  texts.set(turn, text);
  return text;
};

export interface FindHit {
  readonly turnId: string;
  /** Which of the turn's own matches it is, from 0. */
  readonly nth: number;
}

/** Every place `query` stands in the thread, oldest first; the case does not matter. */
export const findInTurns = (turns: readonly TurnView[], query: string): FindHit[] => {
  const q = query.toLowerCase().trim();
  if (q === "") return [];
  return turns.flatMap((turn) => {
    const count = textOf(turn).split(q).length - 1;
    return Array.from({ length: count }, (_, nth) => ({ turnId: turn.turnId, nth }));
  });
};
