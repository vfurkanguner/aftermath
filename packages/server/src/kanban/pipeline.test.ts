import { REVIEW_NO_VERDICT_COPY, type ReviewReport } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { REVIEW_FAILED_COPY, reviewDecision } from "./pipeline.js";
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
  expect(got.kind).toBe("error");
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
