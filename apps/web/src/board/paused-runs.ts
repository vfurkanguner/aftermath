import type { BoardCard } from "@aftermath/contracts";

/** Runs of one account paused on a retry's backoff or a rate limit's reset ("Resume all paused"). */
export interface PausedGroup {
  readonly accountId: string;
  readonly count: number;
}

/** A card's queued run waits on a retry's backoff or its account's rate limit ("Resume now"). */
export const isPaused = (card: Pick<BoardCard, "badge" | "waitingFor">): boolean =>
  card.badge === "queued" && (card.waitingFor === "retry" || card.waitingFor === "rate-limit");

/** The account with the most paused runs, when at least two are (ties: the first in board order). */
export const pausedGroup = (
  cards: ReadonlyArray<Pick<BoardCard, "badge" | "waitingFor" | "accountId">>,
): PausedGroup | null => {
  const counts = new Map<string, number>();
  for (const card of cards) if (isPaused(card)) counts.set(card.accountId, (counts.get(card.accountId) ?? 0) + 1);
  let best: PausedGroup | null = null;
  for (const [accountId, count] of counts) if (count >= 2 && (best === null || count > best.count)) best = { accountId, count };
  return best;
};
