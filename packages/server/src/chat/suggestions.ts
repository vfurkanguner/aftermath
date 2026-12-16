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
  /** The thread's last turn (`lastTurnOf`); null when it has none. */
  readonly last: { readonly turnId: string; readonly completed: boolean; readonly suggested: boolean } | null;
}): string | null => {
  if (!input.enabled || !input.idle) return null;
  if (input.last === null || input.last.turnId !== input.turnId || !input.last.completed || input.last.suggested) return null;
  return cleanSuggestion(input.raw);
};
