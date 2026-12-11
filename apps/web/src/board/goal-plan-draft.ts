import type { GoalPlanCard, GoalPlanSize } from "@aftermath/contracts";

/*
 * Goals 3: the owner's edits of a goal's draft plan in the goal drawer (edit, delete, reorder,
 * add). Pure: the drawer keeps the list, the server checks it again on save and Approve.
 */

export type DraftCard = GoalPlanCard;

/** A new card's key: the lowest free number, as the planner's keys are. */
export const nextKey = (cards: ReadonlyArray<DraftCard>): string => {
  const used = new Set(cards.map((c) => c.key));
  let n = cards.length + 1;
  while (used.has(String(n))) n += 1;
  return String(n);
};

export const addCard = (cards: ReadonlyArray<DraftCard>, title = "New card"): DraftCard[] => [
  ...cards,
  { key: nextKey(cards), title, description: "", size: "M", dependsOn: [] },
];

/** Deletes a card; the cards that waited on it no longer do. */
export const removeCard = (cards: ReadonlyArray<DraftCard>, key: string): DraftCard[] =>
  cards.filter((c) => c.key !== key).map((c) => (c.dependsOn.includes(key) ? { ...c, dependsOn: c.dependsOn.filter((d) => d !== key) } : c));

/** Moves a card up (-1) or down (+1); at an end it stays. */
export const moveCard = (cards: ReadonlyArray<DraftCard>, key: string, delta: -1 | 1): DraftCard[] => {
  const from = cards.findIndex((c) => c.key === key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= cards.length) return [...cards];
  const next = [...cards];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
};

export const editCard = (
  cards: ReadonlyArray<DraftCard>,
  key: string,
  patch: Partial<Pick<DraftCard, "title" | "description" | "size">>,
): DraftCard[] => cards.map((c) => (c.key === key ? { ...c, ...patch } : c));

/** Turns "waits on `dep`" on or off for the card `key` (never on itself). */
export const toggleDep = (cards: ReadonlyArray<DraftCard>, key: string, dep: string): DraftCard[] =>
  key === dep
    ? [...cards]
    : cards.map((c) =>
        c.key !== key ? c : { ...c, dependsOn: c.dependsOn.includes(dep) ? c.dependsOn.filter((d) => d !== dep) : [...c.dependsOn, dep] },
      );

export const SIZE_LABELS: Readonly<Record<GoalPlanSize, string>> = { S: "Small", M: "Medium", L: "Large" };

/** What a dependency id or key reads as: the plan card's title, a goal card's title, else the raw id. */
export const depLabel = (dep: string, cards: ReadonlyArray<DraftCard>, titleOf: (id: string) => string | undefined): string =>
  cards.find((c) => c.key === dep)?.title ?? titleOf(dep) ?? dep;

/** Whether the draft differs from what was stored (the drawer saves only then). */
export const draftChanged = (a: ReadonlyArray<DraftCard>, b: ReadonlyArray<DraftCard>): boolean => JSON.stringify(a) !== JSON.stringify(b);
