import { cleanSuggestion } from "@aftermath/contracts";

/**
 * AFT-530: the suggestion to store for turn `turnId`, or null to drop it. Stored only while that
 * turn is still the thread's last word: it completed (not failed or stopped), nothing came after
 * it, no turn runs, and the owner has not turned suggestions off meanwhile.
 */
export const suggestionToStore = (input: {
  readonly raw: string;
  readonly turnId: string;
  readonly enabled: boolean;
  readonly idle: boolean;
  /** The thread's last stored event; null when it has none. */
  readonly last: { readonly turnId: string; readonly type: string } | null;
}): string | null => {
  if (!input.enabled || !input.idle) return null;
  if (input.last === null || input.last.turnId !== input.turnId || input.last.type !== "turn-completed") return null;
  return cleanSuggestion(input.raw);
};
