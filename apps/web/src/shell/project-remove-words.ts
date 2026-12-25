/*
 * What "Remove from Aftermath" says it deletes and keeps (pure). A thread that belongs to the project
 * (a worktree, an automation, a card, threads under it) cannot be kept: the words say so.
 */

const count = (n: number): string => `${n} ${n === 1 ? "thread" : "threads"}`;

/** "are" or "is" deleted, for the parts there are; null when there is nothing. */
const deletedText = (threads: number, cards: number | null): string | null => {
  const parts = [threads > 0 ? count(threads) : "", cards === null ? "cards" : cards > 0 ? `${cards} ${cards === 1 ? "card" : "cards"}` : ""].filter((s) => s !== "");
  if (parts.length === 0) return null;
  return `Its ${parts.join(" and ")} ${parts.length === 1 && (cards === 1 || (cards === 0 && threads === 1)) ? "is" : "are"} deleted`;
};

export const removeProjectLines = (p: {
  /** The board's cards; null until it is read. */
  readonly cards: number | null;
  /** The project's threads the owner sees, archived ones among them. */
  readonly threads: number;
  /** Those that can move to the daily threads. */
  readonly movable: number;
  readonly keep: boolean;
}): { readonly kept: string | null; readonly deleted: string | null; readonly canKeep: boolean } => {
  const canKeep = p.movable > 0;
  if (!canKeep || !p.keep) return { kept: null, deleted: deletedText(p.threads, p.cards), canKeep };
  const rest = p.threads - p.movable;
  const gone = deletedText(rest, p.cards);
  return {
    kept: `${count(p.movable)} ${p.movable === 1 ? "moves" : "move"} to Daily threads`,
    deleted: gone !== null && rest > 0 ? `${gone}: ${rest === 1 ? "that thread belongs" : "those threads belong"} to the project` : gone,
    canKeep,
  };
};

/** The scheduled tasks that go with it; null for none (or not read yet). */
export const removedTasksLine = (tasks: number): string | null =>
  tasks === 0 ? null : `Its ${tasks === 1 ? "scheduled task is" : `${tasks} scheduled tasks are`} deleted`;
