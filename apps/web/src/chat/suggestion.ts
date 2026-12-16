import type { ThreadView } from "@/data/thread-view";

/**
 * AFT-530: the suggested next message the composer shows as ghost text, or null. Shown only when
 * the owner wants them (Settings › Chat), no turn runs, and the thread's last turn completed with a
 * suggestion and waits on nothing: an approval or a question still open keeps its own card, and
 * the composer its placeholder. An empty new chat has no turn, so none.
 */
export const composerSuggestion = (
  view: ThreadView,
  opts: { readonly enabled: boolean; readonly running: boolean },
): string | null => {
  if (!opts.enabled || opts.running) return null;
  const last = view.turns.at(-1);
  if (last === undefined || last.state !== "completed" || last.suggestion === null) return null;
  for (const turn of view.turns) {
    for (const part of turn.parts) if (part.kind === "approval" && part.decision === null) return null;
  }
  return last.suggestion;
};

/** What a key does to a shown suggestion in an empty composer. */
export type SuggestionKey = "accept" | "dismiss" | null;

/**
 * Tab, or → with the caret at the end, accepts (fills the input; never sends); Esc dismisses. Any
 * other key (and any key with a modifier) is the composer's own.
 */
export const suggestionKey = (e: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
}): SuggestionKey => {
  if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return null;
  if (e.key === "Tab" || e.key === "ArrowRight") return "accept";
  if (e.key === "Escape") return "dismiss";
  return null;
};
