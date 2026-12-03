import { REVIEW_NO_VERDICT_COPY, ROUNDS_EXHAUSTED_COPY } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { activityShown, runsError } from "./drawer-errors";

type Review = Parameters<typeof runsError>[0]["review"];
const review: Review = {
  runId: "r1",
  state: "completed",
  threadId: "t1",
  report: { verdict: "changes", summary: "fix it", findings: [] },
  error: null,
  endedAt: null,
} as unknown as Review;
const lines = [
  { at: "1", text: "Review requested changes → fix run 3/3" },
  { at: "2", text: ROUNDS_EXHAUSTED_COPY },
];

// The Review section says "rounds used up": the runs list and Activity do not say it again.
test("with a review, the rounds-used-up copy is said once (in the Review section)", () => {
  expect(runsError({ lastError: ROUNDS_EXHAUSTED_COPY, review })).toBeNull();
  expect(activityShown({ activity: lines, review }, "rounds-exhausted").map((l) => l.text)).toEqual([lines[0]!.text]);
});

// The owner moved the card straight to Test: no review, no Review section. The badge still needs
// its explanation, so the runs list and Activity keep the copy.
test("without a review, the rounds-used-up copy stays in Runs and Activity", () => {
  expect(runsError({ lastError: ROUNDS_EXHAUSTED_COPY, review: null })).toBe(ROUNDS_EXHAUSTED_COPY);
  expect(activityShown({ activity: lines, review: null }, "rounds-exhausted")).toEqual(lines);
});

test("a review's own error is shown by the Review section only; any other error by Runs", () => {
  const failed = { ...review, report: null, error: null } as Review;
  expect(runsError({ lastError: REVIEW_NO_VERDICT_COPY, review: failed })).toBeNull();
  expect(runsError({ lastError: REVIEW_NO_VERDICT_COPY, review: null })).toBe(REVIEW_NO_VERDICT_COPY);
  expect(runsError({ lastError: "Boom", review })).toBe("Boom");
  expect(runsError({ lastError: null, review })).toBeNull();
  // Not in the rounds-used-up state: Activity is untouched.
  expect(activityShown({ activity: lines, review }, null)).toEqual(lines);
});
