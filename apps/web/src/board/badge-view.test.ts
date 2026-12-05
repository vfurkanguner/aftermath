import { CardBadge } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { BADGE_LAMP, badgeText, failedTone, resumable, toBadge } from "./badge-view";

const text = (badge: Parameters<typeof badgeText>[0]["badge"], over: Partial<Parameters<typeof badgeText>[0]> = {}) =>
  badgeText({ badge, queuePosition: null, liveKind: null, testing: false, ...over });

describe("badge-view: one mapping for the board card and the sidebar row", () => {
  // [badge, lamp, text]
  const rows: ReadonlyArray<[CardBadge, string, string]> = [
    ["starting", "queued", "Starting…"],
    ["queued", "queued", "Queued"],
    ["running", "running", "Running"],
    ["needs-approval", "needs-you", "Needs approval"],
    ["interrupted", "needs-you", "Interrupted"],
    ["failed", "failed", "Failed"],
    ["tests-failed", "failed", "Tests failed"],
    ["test-error", "failed", "Test error"],
    ["reviewing", "running", "Reviewing"],
    ["review-error", "failed", "Review error"],
    ["rounds-exhausted", "needs-you", "Rounds used up"],
    ["rule-file", "needs-you", "Rule files changed"],
    ["secret-found", "failed", "Secret found"],
  ];
  test("every badge has a row", () => {
    expect(rows.map((r) => r[0]).sort()).toEqual([...CardBadge.literals].sort());
  });
  test.each(rows)("%s", (badge, lamp, words) => {
    expect(BADGE_LAMP[badge]).toBe(lamp);
    expect(text(badge)).toBe(words);
  });
  test("variants", () => {
    expect(text("queued", { queuePosition: 2 })).toBe("Queued #2");
    expect(text("starting", { liveKind: "review" })).toBe("Reviewing…");
    expect(text("starting", { liveKind: "setup", testing: true })).toBe("Setting up e2e…");
    expect(text("starting", { liveKind: "test", testing: true })).toBe("Testing…");
    // Only a start has variants.
    expect(text("running", { liveKind: "review", testing: true })).toBe("Running");
  });
  test("failed tone", () => {
    expect(rows.filter(([b]) => failedTone(b)).map(([b]) => b)).toEqual([
      "failed",
      "tests-failed",
      "test-error",
      "review-error",
      "secret-found",
    ]);
    expect(failedTone(null)).toBe(false);
  });
  test("the board's actions", () => {
    expect(resumable("in_progress", "interrupted")).toBe(true);
    expect(resumable("in_progress", "running")).toBe(false);
    expect(resumable("test", "test-error")).toBe(true);
    expect(resumable("test", null)).toBe(true);
    expect(resumable("review", "review-error")).toBe(false);
    // C0 §3: a secret's card resumes in In progress; a rule file waits in Review for the owner.
    expect(resumable("in_progress", "secret-found")).toBe(true);
    expect(resumable("review", "rule-file")).toBe(false);
  });
  test("toBadge", () => {
    expect(toBadge("reviewing")).toBe("reviewing");
    expect(toBadge("nope")).toBeNull();
    expect(toBadge(null)).toBeNull();
    expect(toBadge(undefined)).toBeNull();
  });
});
