import type { BoardColumn, CardKind, GoalChildCounts, GoalProgress } from "@aftermath/contracts";

/*
 * Goals (owner decision 2026-12-11): a two-level Goal → Cards structure on the board. These are
 * the pure rules; `BoardService` and `KanbanEngine` apply them under the project lock and the
 * board tools (`agent-tools.ts`) return their texts.
 *
 * - A goal (`kind: "goal"`) has no code: no worktree, runs, review, test or merge. It is stored in
 *   Backlog for life, so nothing that walks the run columns (the dispatcher included) ever sees it;
 *   the column the board shows is derived from its children (`goalStatusOf`), never set by hand.
 * - Exactly two levels: a goal has no parent; a child's parent is a goal; a child is no goal (so it
 *   never has children). At most `board.goalChildrenMax` children per goal.
 * - Siblings order themselves with `dependsOn` (the dispatcher is unchanged): a child may depend
 *   only on cards of its own goal or on cards with no goal; nothing depends on a goal, and a goal
 *   depends on nothing.
 * - Who may make or edit a goal's cards: the owner (UI, their own chat) and the goal's planning
 *   run (its own turn). A card turn never may.
 */

/** The fields of a card the goal rules read. */
export interface GoalCard {
  readonly id: string;
  readonly title: string;
  readonly column: BoardColumn;
  readonly attention: string | null;
  readonly kind: CardKind | null;
  readonly parentId: string | null;
}

export const isGoal = (card: { readonly kind?: CardKind | null | undefined }): boolean => card.kind === "goal";

/** An archived card: in Backlog with the `cancelled` attention (`isArchivedCard`). */
const archived = (c: { readonly column: BoardColumn; readonly attention: string | null }): boolean =>
  c.column === "backlog" && c.attention === "cancelled";

/** Resolved: Done, or archived (an archived or cancelled child no longer holds its goal open). */
export const isResolved = (c: { readonly column: BoardColumn; readonly attention: string | null }): boolean =>
  c.column === "done" || archived(c);

/** The goal's children (in the order given). */
export const childrenOf = <C extends { readonly parentId: string | null }>(cards: ReadonlyArray<C>, goalId: string): C[] =>
  cards.filter((c) => c.parentId === goalId);

/**
 * A goal's derived status. Its column: Backlog when it has no children or all of them sit in
 * Backlog (archived ones included); Done when every child is resolved (Done or archived) and at
 * least one is Done; In progress otherwise (any child in To do … Merge, or some Done and some
 * still in Backlog). `needsYou` tells which children need the owner (`needsYouOf` on the board).
 */
export const goalStatusOf = <
  C extends { readonly column: BoardColumn; readonly attention: string | null; readonly mergeState?: string | null | undefined },
>(
  children: ReadonlyArray<C>,
  needsYou: (child: C) => boolean = () => false,
): { readonly column: BoardColumn; readonly progress: GoalProgress; readonly childCounts: GoalChildCounts } => {
  const counts = { backlog: 0, todo: 0, in_progress: 0, review: 0, test: 0, merge: 0, done: 0, archived: 0, needsYou: 0 };
  /** AFT-564: children whose code is on the base branch: Done, or merged while the card is still open (in Merge). */
  let merged = 0;
  for (const c of children) {
    if (archived(c)) counts.archived += 1;
    else counts[c.column] += 1;
    if (needsYou(c)) counts.needsYou += 1;
    if (!archived(c) && (c.column === "done" || c.mergeState === "merged")) merged += 1;
  }
  const resolved = counts.done + counts.archived;
  const total = children.length;
  const column: BoardColumn =
    total === 0
      ? "backlog"
      : resolved === total && counts.done > 0
        ? "done"
        : counts.backlog + counts.archived === total
          ? "backlog"
          : "in_progress";
  return { column, progress: { done: resolved, total, merged }, childCounts: counts };
};

/** The column the board shows for a card: a goal's is derived (archived: Backlog), any other's its own. */
export const shownColumnOf = <C extends GoalCard>(card: C, cards: ReadonlyArray<C>): BoardColumn =>
  isGoal(card) && !archived(card) ? goalStatusOf(childrenOf(cards, card.id)).column : card.column;

/**
 * Whether a move of `card` to `toColumn` is refused because it is a goal: its column follows its
 * cards, so any move to another column is (a reorder within its stored Backlog is not). Archive and
 * restore are not moves (`KanbanEngine.archive`).
 */
export const goalMoveRefused = (card: { readonly kind: CardKind | null; readonly column: BoardColumn }, toColumn: BoardColumn): boolean =>
  isGoal(card) && toColumn !== card.column;

/* Refusal texts (returned to agents as they are; the owner's UI maps the `CardInvalid` reasons). */
export const GOAL_MOVE_REFUSED =
  "A goal's column follows its cards: it cannot be moved (only archived or restored). Move its cards instead. Nothing was changed.";
export const GOAL_HAS_PARENT = "A goal cannot belong to another goal: goals are one level only.";
export const PARENT_NOT_GOAL = "parentId must name a goal of this board: a card belongs to a goal, never to an ordinary card.";
export const goalFullText = (max: number): string =>
  `The goal already has ${max} cards (the most a goal holds). Split it into another goal, or archive a card it no longer needs.`;
export const GOAL_OWNER_ONLY =
  "Only the owner (the board or their own chat) and the goal's planning run make or edit goals and their cards. Ask the owner.";
export const goalOpenChildrenText = (titles: ReadonlyArray<string>): string =>
  `The goal still has ${titles.length} open card${titles.length === 1 ? "" : "s"} (${titles.map((t) => `“${t}”`).join(", ")}): archive them with it?`;
export const GOAL_DEPENDS_ON_NOTHING = "A goal waits on nothing: give its cards the dependencies.";
export const dependsOnGoalText = (title: string): string =>
  `A card cannot depend on a goal (“${title}”): depend on the goal's cards.`;
export const outsideGoalText = (title: string): string =>
  `A goal's card may depend only on cards of the same goal or on cards with no goal: “${title}” belongs to another goal.`;

/**
 * Whether a card of `kind` may sit under `parent` (null: no parent), given `children` (the goal's
 * cards now) and the cap. Null when it may; else the refusal and its `CardInvalid` reason.
 */
export const placementRefusal = (p: {
  readonly kind: CardKind | null;
  readonly parent: Pick<GoalCard, "kind" | "parentId"> | null;
  readonly childCount: number;
  readonly max: number;
}): { readonly reason: "goal-level" | "goal-full"; readonly text: string } | null => {
  if (p.parent === null) return null;
  if (p.kind === "goal") return { reason: "goal-level", text: GOAL_HAS_PARENT };
  if (p.parent.kind !== "goal" || p.parent.parentId !== null) return { reason: "goal-level", text: PARENT_NOT_GOAL };
  if (p.childCount >= p.max) return { reason: "goal-full", text: goalFullText(p.max) };
  return null;
};

/**
 * The goal rules of a dependency list (`checkDependsOn` adds them): a goal depends on nothing;
 * nothing depends on a goal; a goal's card depends only on its siblings or on cards with no goal.
 * Null when the list keeps them.
 */
export const goalDependsRefusal = (p: {
  readonly self: { readonly kind: CardKind | null; readonly parentId: string | null };
  readonly ids: ReadonlyArray<string>;
  readonly byId: ReadonlyMap<string, { readonly title: string; readonly kind?: CardKind | null; readonly parentId?: string | null }>;
}): string | null => {
  if (p.ids.length === 0) return null;
  if (p.self.kind === "goal") return GOAL_DEPENDS_ON_NOTHING;
  for (const id of p.ids) {
    const dep = p.byId.get(id);
    if (dep === undefined) continue;
    if (dep.kind === "goal") return dependsOnGoalText(dep.title);
    const depParent = dep.parentId ?? null;
    if (p.self.parentId !== null && depParent !== null && depParent !== p.self.parentId) return outsideGoalText(dep.title);
  }
  return null;
};

/**
 * Who may make or edit a goal or a goal's cards: the owner (their own chat; the UI goes through
 * the owner's RPCs) and the goal's planning run, the turn of the goal itself (Goals 3). A card
 * turn never may, whatever goal it names.
 */
export const mayManageGoal = (p: { readonly ownerChat: boolean; readonly callerCardId: string | null; readonly goalId: string | null }): boolean =>
  p.ownerChat || (p.goalId !== null && p.callerCardId === p.goalId);

/** A goal's open children: neither Done nor archived (what archiving the goal asks about). */
export const openChildrenOf = <C extends GoalCard>(cards: ReadonlyArray<C>, goalId: string): C[] =>
  childrenOf(cards, goalId).filter((c) => !isResolved(c));
