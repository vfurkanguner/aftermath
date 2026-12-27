import { type BoardColumn, type BoardColumnDef, isVerifyStage } from "@aftermath/contracts";

/*
 * Drops on the unified Verify column. It shows the cards of two engine stages, `review` first and
 * `test` under them, and a move from one to the other starts a review or a test run. A drag never
 * makes that move: which card happens to be under the pointer must not decide it. A card from
 * another column enters at review; a card already in Verify keeps its stage. The card's menu has
 * the two explicit actions.
 */

/** Whether Verify stands for both stages: always when grouped by goal, else with no Test column. */
export const verifyIsUnified = (lanes: ReadonlyArray<BoardColumnDef> | null, byGoal: boolean): boolean =>
  byGoal || lanes === null || !lanes.some((c) => c.countsAs === "test");

/** The stage a card coming from `from` has inside Verify. */
export const verifyStageOf = (from: BoardColumn | undefined): "review" | "test" => (from === "test" ? "test" : "review");

/**
 * A place counted in the stage of the card under the pointer, as the place in the dragged card's
 * own stage nearest to it: below every review card, or above every test card. `reviewCount`: the
 * review cards without the dragged one.
 */
export const placeInVerify = <P extends { readonly column: BoardColumn; readonly index: number }>(
  at: P,
  from: BoardColumn | undefined,
  reviewCount: number,
): P => {
  if (!isVerifyStage(at.column)) return at;
  const stage = verifyStageOf(from);
  if (stage === at.column) return at;
  return { ...at, column: stage, index: stage === "review" ? reviewCount : 0 };
};

/** A board may have more Review columns after Verify: a drop on one of those is a move to review. */
export const isOtherReviewColumn = (lanes: ReadonlyArray<BoardColumnDef> | null, column: BoardColumnDef | undefined): boolean =>
  column !== undefined && column.countsAs === "review" && lanes?.find((c) => c.countsAs === "review")?.id !== column.id;
