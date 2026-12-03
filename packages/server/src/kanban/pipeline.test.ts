import { REVIEW_CHANGED_WORKTREE_COPY, REVIEW_NO_VERDICT_COPY, type ReviewReport } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { REVIEW_FAILED_COPY, retryReviewAllowed, reviewDecision, startFailureAttention } from "./pipeline.js";
import { reviewPrompt } from "./prompt.js";

/** Kanban agent pipeline (Task 3): what a review run's end decides. */

const approve: ReviewReport = { verdict: "approve", summary: "fine", findings: [] };
const changes: ReviewReport = {
  verdict: "changes",
  summary: "fix",
  findings: [{ file: "a.ts", line: 2, severity: "major", text: "t" }],
};
const base = { failedMessage: null, report: null, worktreeChanged: false } as const;

test("interrupted wins over everything", () => {
  expect(reviewDecision({ outcome: "interrupted", failedMessage: "x", report: approve, worktreeChanged: true })).toEqual({
    kind: "interrupted",
  });
});

test("failed gives its message, else the generic copy", () => {
  expect(reviewDecision({ ...base, outcome: "failed", failedMessage: "boom", report: approve })).toEqual({
    kind: "error",
    message: "boom",
  });
  expect(reviewDecision({ ...base, outcome: "failed" })).toEqual({ kind: "error", message: REVIEW_FAILED_COPY });
});

test("a changed worktree discards the verdict", () => {
  const got = reviewDecision({ ...base, outcome: "completed", report: approve, worktreeChanged: true });
  expect(got).toEqual({ kind: "error", message: REVIEW_CHANGED_WORKTREE_COPY });
  expect(REVIEW_CHANGED_WORKTREE_COPY).toBe("The reviewer changed the worktree.");
});

test("completed without a report is the no-verdict error", () => {
  expect(reviewDecision({ ...base, outcome: "completed" })).toEqual({ kind: "error", message: REVIEW_NO_VERDICT_COPY });
});

test("reviewPrompt: the card first, the base diff, the verdict instruction last", () => {
  const text = reviewPrompt({ title: "pipe-approve one", description: "do it" }, "abc123");
  expect(text.startsWith("pipe-approve one\n\ndo it\n\n")).toBe(true);
  expect(text).toContain("git diff abc123");
  expect(text).toContain("git status");
  expect(text.endsWith("End by calling board_submit_review exactly once.")).toBe(true);
});

test("approve and changes pass the report through", () => {
  expect(reviewDecision({ ...base, outcome: "completed", report: approve })).toEqual({ kind: "approve", report: approve });
  expect(reviewDecision({ ...base, outcome: "completed", report: changes })).toEqual({ kind: "changes", report: changes });
});

test("a review that fails to start gives review-error, only while the card is in Review", () => {
  expect(startFailureAttention("review", "review")).toBe("review-error");
  expect(startFailureAttention("review", "todo")).toBeNull();
  expect(startFailureAttention("review", null)).toBeNull();
  expect(startFailureAttention("test", "test")).toBe("test-error");
  expect(startFailureAttention("setup", "test")).toBe("test-error");
  expect(startFailureAttention("first", "in_progress")).toBe("failed");
  expect(startFailureAttention("continue", null)).toBe("failed");
});

test("Retry review: after a review problem, or on a run card whose review never started", () => {
  const ran = { attention: null, hasThread: true } as const;
  for (const attention of ["review-error", "interrupted", "rounds-exhausted"]) {
    expect(retryReviewAllowed({ attention, hasThread: true, newest: { kind: "review", state: "failed" } })).toBe(true);
  }
  // The implement run's end landed late (no review requested), or the review's window was undone.
  expect(retryReviewAllowed({ ...ran, newest: { kind: "first", state: "completed" } })).toBe(true);
  expect(retryReviewAllowed({ ...ran, newest: { kind: "review", state: "cancelled" } })).toBe(true);
  // A review that gave its verdict, a never-run card, another attention: refused.
  expect(retryReviewAllowed({ ...ran, newest: { kind: "review", state: "completed" } })).toBe(false);
  expect(retryReviewAllowed({ attention: null, hasThread: false, newest: null })).toBe(false);
  expect(retryReviewAllowed({ ...ran, newest: null })).toBe(false);
  expect(retryReviewAllowed({ attention: "failed", hasThread: true, newest: { kind: "first", state: "failed" } })).toBe(false);
});
