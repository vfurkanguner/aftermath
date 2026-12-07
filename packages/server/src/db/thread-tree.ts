/*
 * Pure rules for the thread tree: which thread a new thread hangs under, and which card threads
 * show in the sidebar. No Effect and no SQL, so the migration and the engine share one source.
 */

/** What the rules need to know about the thread that created another thread. */
export type CreatorFacts = {
  readonly id: string;
  readonly parentThreadId: string | null;
  /** A card thread, a review thread, or an orphaned card thread (`worktrees.origin = 'card'`). */
  readonly cardish: boolean;
};

/** The parent a thread made by `creator` gets. A parent is always a root, never a sub-chat. */
export const parentFor = (creator: CreatorFacts | null): string | null => {
  if (creator === null) return null;
  if (creator.parentThreadId !== null) return creator.parentThreadId;
  if (creator.cardish) return null;
  return creator.id;
};

export type CardThreadState = {
  readonly threadId: string;
  readonly cardId: string;
  readonly kind: "card" | "review";
  readonly column: string;
  readonly parentThreadId: string | null;
  readonly hidden: boolean;
};

/**
 * Merge or Done: the card's work is handed in (the engine ends its chats' turns on entering
 * either), so its threads leave the sidebar there (follow-ups A: not only once it lands in Done).
 */
const handedIn = (column: string): boolean => column === "merge" || column === "done";

/** Review threads are always hidden; a card thread hides in Merge or Done, or when it has no parent. */
export const desiredHidden = (
  s: Pick<CardThreadState, "kind" | "column" | "parentThreadId">,
): boolean => s.kind === "review" || handedIn(s.column) || s.parentThreadId === null;

/**
 * Rows whose `hidden` differs from the rule. `sweep` is every thread of a card that is newly
 * hidden because it is handed in (Merge or Done); a hide for a null parent never sweeps.
 */
export const visibilityChanges = (
  rows: ReadonlyArray<CardThreadState>,
): {
  readonly hide: ReadonlyArray<string>;
  readonly show: ReadonlyArray<string>;
  readonly sweep: ReadonlyArray<string>;
} => {
  const hide: string[] = [];
  const show: string[] = [];
  const doneCards = new Set<string>();
  for (const r of rows) {
    const want = desiredHidden(r);
    if (want === r.hidden) continue;
    if (want) {
      hide.push(r.threadId);
      if (r.kind === "card" && handedIn(r.column) && r.parentThreadId !== null) {
        doneCards.add(r.cardId);
      }
    } else {
      show.push(r.threadId);
    }
  }
  const sweep = rows.filter((r) => doneCards.has(r.cardId)).map((r) => r.threadId);
  return { hide, show, sweep };
};

/**
 * Backfill for existing data. `cardThreads` arrive ordered by thread creation so a creator is
 * resolved before its children.
 */
export const planBackfill = (input: {
  readonly cardThreads: ReadonlyArray<{
    readonly id: string;
    readonly createdByThreadId: string | null;
    readonly column: string;
  }>;
  readonly reviewThreads: ReadonlyArray<{
    readonly id: string;
    readonly cardThreadId: string | null;
  }>;
  readonly orphanCardThreads: ReadonlyArray<string>;
  readonly strayReviewThreads: ReadonlyArray<string>;
}): ReadonlyArray<{
  readonly id: string;
  readonly parentThreadId: string | null;
  readonly hidden: boolean;
}> => {
  const cardish = new Set<string>([
    ...input.cardThreads.map((c) => c.id),
    ...input.reviewThreads.map((r) => r.id),
    ...input.orphanCardThreads,
    ...input.strayReviewThreads,
  ]);
  const resolved = new Map<string, string | null>();
  const out: { id: string; parentThreadId: string | null; hidden: boolean }[] = [];

  for (const c of input.cardThreads) {
    const creator: CreatorFacts | null =
      c.createdByThreadId === null
        ? null
        : {
            id: c.createdByThreadId,
            parentThreadId: resolved.get(c.createdByThreadId) ?? null,
            cardish: cardish.has(c.createdByThreadId),
          };
    const parentThreadId = parentFor(creator);
    resolved.set(c.id, parentThreadId);
    out.push({
      id: c.id,
      parentThreadId,
      hidden: desiredHidden({ kind: "card", column: c.column, parentThreadId }),
    });
  }
  for (const r of input.reviewThreads) {
    const parentThreadId = r.cardThreadId === null ? null : (resolved.get(r.cardThreadId) ?? null);
    out.push({ id: r.id, parentThreadId, hidden: true });
  }
  for (const id of input.orphanCardThreads) out.push({ id, parentThreadId: null, hidden: true });
  for (const id of input.strayReviewThreads) out.push({ id, parentThreadId: null, hidden: true });
  return out;
};
