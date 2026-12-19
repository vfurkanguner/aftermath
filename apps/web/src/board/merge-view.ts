import type { BoardCard, CardMerge, MergeState } from "@aftermath/contracts";
import type { RunLampState } from "@/components/run-lamp";

/*
 * C3 §4: a card's place in the merge queue in words (spec copy), and which merge buttons it gets.
 * Pure; `card-badges.tsx` renders the badge, `board-card.tsx` the buttons.
 */

export const MERGE = "Merge";
export const MERGING_BUTTON = "Merging…";
export const REVERT = "Revert";
export const REVERT_NEEDS_CARD = "Revert needs a card";
export const PAUSE_MERGE_QUEUE = "Pause merge queue";
export const RESUME_MERGE_QUEUE = "Resume merge queue";
export const MERGE_QUEUE_PAUSED = "Merge queue paused";
/** UI 7: the queue chip's "merge the next card that waits for the owner". */
export const MERGE_NOW = "Merge now";
/** 2026-12-07: the Merge column's header with auto merge off: cards go straight to Done. */
export const MERGE_PASSED_THROUGH = "Auto merge off: passed through";
export const REVERT_TITLE = "Revert this merge?";
export const REVERT_CONFIRM = "Revert";
export const REVERT_REASON_LABEL = "Why (goes on the fix card)";

/** The Revert confirmation: what happens to the branch and the fix card. */
export const revertText = (sha: string | null): string =>
  `Adds a commit that undoes ${sha === null ? "this merge" : sha.slice(0, 7)} on the branch it was merged into, then opens a "Fix: …" card in Todo.`;

/** The states in the queue (the header's count). */
const IN_QUEUE: ReadonlySet<MergeState> = new Set(["queued", "merging", "waiting"]);
export const inMergeQueue = (merge: CardMerge | null): boolean => merge !== null && IN_QUEUE.has(merge.state);

/** The header's `merge queue 2`, or null when nothing waits. */
export const mergeQueueText = (n: number): string | null => (n > 0 ? `merge queue ${n}` : null);

/** 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st. */
export const ordinal = (n: number): string => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
};

/**
 * The merge badge's words. `failed` on a card sent back to work is a failed check (its reason is
 * the check); still in Merge (2026-12-07; Done before the column), the queue refused it (its
 * reason says why).
 */
export const mergeBadgeText = (merge: CardMerge, column: BoardCard["column"]): string => {
  switch (merge.state) {
    case "queued":
      return merge.position === null ? "Queued for merge" : `Queued for merge (${ordinal(merge.position)})`;
    case "merging":
      return merge.reason === null ? "Merging" : `Merging — ${merge.reason}`;
    case "waiting":
      return merge.reason === null ? "Waiting" : `Waiting: ${merge.reason}`;
    case "merged":
      if (merge.reason === REVERT_NEEDS_CARD) return REVERT_NEEDS_CARD;
      return merge.mergedSha === null ? "Merged" : `Merged as ${merge.mergedSha.slice(0, 7)}`;
    case "conflict":
      return "Conflict — back to work";
    case "failed":
      if (column === "merge" || column === "done") return merge.reason === null ? "Not merged" : `Not merged: ${merge.reason}`;
      return merge.reason === null ? "Check failed" : `Check failed: ${merge.reason}`;
    case "reverted":
      return "Reverted";
  }
};

/** The badge's lamp. */
export const MERGE_LAMP: Readonly<Record<MergeState, RunLampState>> = {
  queued: "queued",
  merging: "running",
  waiting: "needs-you",
  merged: "idle",
  conflict: "needs-you",
  failed: "failed",
  reverted: "idle",
};

/** The merge badges set in the danger tone (`failed`), or warn (`waiting`, `conflict`, revert by hand). */
export const mergeTone = (merge: CardMerge): "danger" | "warn" | null =>
  merge.state === "failed"
    ? "danger"
    : merge.state === "waiting" || merge.state === "conflict" || (merge.state === "merged" && merge.reason === REVERT_NEEDS_CARD)
      ? "warn"
      : null;

/**
 * Merge ("Merge now", owner): a card in Merge the queue does not hold (refused: `failed`, or never
 * queued), or one in Done that passed Merge while auto merge was off (`auto` false; unknown counts
 * as on), never merged or reverted. The server's `mergeButtonRefusal` allows the same and more (a
 * card from before C3); a Done card goes back into Merge to be queued.
 */
export const canMerge = (column: BoardCard["column"], merge: CardMerge | null, auto: boolean | null): boolean =>
  column === "merge"
    ? merge === null || merge.state === "failed" || merge.state === "conflict"
    : column === "done" && merge === null && auto === false;

/**
 * The toolbar's "Merge now": the first card of the Merge column the owner can merge, else null.
 * Read through `useBoardSelect`, so a card's merge state changing re-reads it.
 */
export const nextMergeableId = (
  mergeIds: readonly string[],
  card: (id: string) => Pick<BoardCard, "column" | "merge"> | undefined,
  auto: boolean | null,
): string | null =>
  mergeIds.find((id) => {
    const c = card(id);
    return c !== undefined && canMerge(c.column, c.merge, auto);
  }) ?? null;

/** Revert (owner): a merged card whose revert has not already fallen to a fix card. */
/** AFT-561: a card in Merge the owner can take out of the queue (to Code Review). */
export const REMOVE_FROM_MERGE_QUEUE = "Remove from merge queue";
/** AFT-561: a card in Merge whose branch is already on its base, closed as merged (to Done). */
export const MARK_MERGED_AND_CLOSE = "Mark merged and close";

/**
 * AFT-561: whether a card in Merge gets "Remove from merge queue" and "Mark merged and close":
 * anything in Merge but a card being merged right now (or already merged, on its way to Done).
 */
export const canLeaveMergeQueue = (column: BoardCard["column"], merge: CardMerge | null): boolean =>
  column === "merge" && (merge === null || (merge.state !== "merging" && merge.state !== "merged"));

/**
 * AFT-581: the card's menu offers "Mark merged and close" in Code Review and Test (a card whose
 * work is already in its base can lock there: no review approves an empty diff). The server
 * closes it only when its work is in the base, else the toast says why. In Merge the card's own
 * buttons offer it (`canLeaveMergeQueue`). AFT-605: in In progress too (a card merged by hand while
 * its agent's work waited there).
 */
export const canMarkMergedFromMenu = (column: BoardCard["column"]): boolean =>
  column === "in_progress" || column === "review" || column === "test";

export const canRevert = (merge: CardMerge | null): boolean =>
  merge !== null && merge.state === "merged" && merge.reason !== REVERT_NEEDS_CARD;
