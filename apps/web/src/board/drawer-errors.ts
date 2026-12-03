import { type CardDetail, REVIEW_NO_VERDICT_COPY, ROUNDS_EXHAUSTED_COPY } from "@aftermath/contracts";

/*
 * What the card drawer's Runs and Activity sections leave to its Review section. That section
 * shows only when the card has a review (`detail.review !== null`); without one (the owner moved
 * the card straight to Test), nothing is left to it, so a `rounds-exhausted` badge is still
 * explained.
 */

/**
 * The runs list's error line: null when the Review section already shows it (a review's own
 * error, or the used-up rounds line).
 */
export const runsError = (detail: Pick<CardDetail, "lastError" | "review">): string | null =>
  detail.lastError === null ||
  (detail.review !== null &&
    (detail.lastError === ROUNDS_EXHAUSTED_COPY ||
      (detail.lastError === (detail.review.error ?? REVIEW_NO_VERDICT_COPY) && detail.review.report === null)))
    ? null
    : detail.lastError;

/** Activity without the used-up rounds line while the card is in that state and the Review section says it. */
export const activityShown = (
  detail: Pick<CardDetail, "activity" | "review">,
  badge: string | null | undefined,
): CardDetail["activity"] =>
  badge === "rounds-exhausted" && detail.review !== null
    ? detail.activity.filter((line) => line.text !== ROUNDS_EXHAUSTED_COPY)
    : detail.activity;
