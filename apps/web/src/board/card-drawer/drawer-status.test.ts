import type { CardRunSummary } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  defaultTab,
  drawerStatus,
  elapsedText,
  openingTab,
  primaryAction,
  reviewCountTone,
  testsCount,
  RUN_STATE_LABEL,
  secondaryActions,
  specsFailedText,
  type DrawerActionSet,
} from "./drawer-status";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const run = (state: CardRunSummary["state"], startedAt: string | null): CardRunSummary => ({
  id: `r-${state}`,
  seq: 1,
  kind: "first",
  state,
  turnId: null,
  error: null,
  requestedAt: "2026-12-10T11:00:00.000Z",
  startedAt,
  endedAt: null,
});
const card = (over: Partial<Parameters<typeof drawerStatus>[0]> = {}): Parameters<typeof drawerStatus>[0] => ({
  column: "todo",
  badge: null,
  queuePosition: null,
  liveKind: null,
  ...over,
});
const rounds = { used: 0, max: 3 };

describe("drawer-status: the header's one status line", () => {
  test("a card at rest is its column and Idle; Done reads as success", () => {
    expect(drawerStatus(card(), [], rounds, NOW)).toMatchObject({ column: "To do", state: "Idle", tone: "neutral", extra: null });
    expect(drawerStatus(card({ column: "done" }), [], rounds, NOW).tone).toBe("success");
  });

  test("a running card says how long its live run has run", () => {
    const s = drawerStatus(card({ column: "test", badge: "running" }), [run("running", "2026-12-10T11:48:00.000Z")], rounds, NOW);
    expect(s).toMatchObject({ column: "Test (e2e)", tone: "running", extra: "12 m" });
  });

  test("a card stuck on its rounds is the owner's turn, with the rounds used", () => {
    const s = drawerStatus(card({ column: "in_progress", badge: "rounds-exhausted" }), [], { used: 3, max: 3 }, NOW);
    expect(s).toMatchObject({ state: "Rounds used up", tone: "warning", extra: "rounds 3/3" });
  });

  test("a failed run is danger", () => {
    expect(drawerStatus(card({ column: "in_progress", badge: "tests-failed" }), [], rounds, NOW).tone).toBe("danger");
  });

  test("failed tests say how many of the specs failed", () => {
    const report = { passed: 6, failed: 1, durationMs: 1, failures: [] };
    const s = drawerStatus(card({ column: "test", badge: "tests-failed" }), [], rounds, NOW, report);
    expect(s).toMatchObject({ state: "1 of 7 specs failed", tone: "danger" });
    expect(specsFailedText({ passed: 0, failed: 1 })).toBe("1 of 1 spec failed");
    // Without a report the badge's own words stay.
    expect(drawerStatus(card({ column: "test", badge: "tests-failed" }), [], rounds, NOW).state).not.toMatch(/of/);
  });

  test("elapsed time reads in minutes, then hours", () => {
    expect(elapsedText(20_000)).toBe("just started");
    expect(elapsedText(5 * 60_000)).toBe("5 m");
    expect(elapsedText(60 * 60_000)).toBe("1 h");
    expect(elapsedText(65 * 60_000)).toBe("1 h 5 m");
  });
});

describe("drawer-status: the tab the drawer opens on", () => {
  const review = { review: { runId: "r", state: "completed", threadId: null, report: null, error: null, endedAt: null }, testReport: null } as const;
  test("failed tests open Tests, a stuck review opens Review, else Overview", () => {
    expect(defaultTab({ column: "in_progress", badge: "tests-failed" }, null)).toBe("tests");
    expect(defaultTab({ column: "test", badge: "test-error" }, null)).toBe("tests");
    expect(defaultTab({ column: "test", badge: "running" }, null)).toBe("tests");
    expect(defaultTab({ column: "in_progress", badge: "rounds-exhausted" }, review)).toBe("review");
    expect(defaultTab({ column: "review", badge: null }, review)).toBe("review");
    expect(defaultTab({ column: "review", badge: null }, { review: null, testReport: null })).toBe("overview");
    expect(defaultTab({ column: "todo", badge: null }, null)).toBe("overview");
  });
});

describe("drawer-status: one primary action, the rest in the menu", () => {
  const none: DrawerActionSet = {
    canResumeNow: false,
    canResume: false,
    canRetryReview: false,
    canRunTests: false,
    canMerge: false,
    canStop: false,
    canRemoveWorktree: false,
  };
  test("a paused retry: Resume now first, Stop in the menu", () => {
    const set = { ...none, canResumeNow: true, canStop: true };
    expect(primaryAction(set)).toBe("resume-now");
    expect(secondaryActions(set)).toEqual(["stop"]);
  });
  test("a Done card that can merge: Merge now first, Remove worktree in the menu", () => {
    const set = { ...none, canMerge: true, canRemoveWorktree: true };
    expect(primaryAction(set)).toBe("merge");
    expect(secondaryActions(set)).toEqual(["remove-worktree"]);
  });
  test("nothing to do: no primary action", () => {
    expect(primaryAction(none)).toBeNull();
    expect(secondaryActions(none)).toEqual([]);
  });
});

describe("drawer-status: UI 5 follow-ups", () => {
  test("the opening tab is picked once the card and its detail are read, then fixed", () => {
    const todo = { column: "todo" as const, badge: null };
    expect(openingTab(undefined, null, true)).toBeNull();
    expect(openingTab(todo, null, false)).toBeNull();
    expect(openingTab(todo, null, true)).toBe("overview");
    // A read that failed still settles it.
    expect(openingTab({ column: "test", badge: null }, null, true)).toBe("tests");
  });

  test("the Review tab's count warns only for a changes verdict", () => {
    expect(reviewCountTone("changes")).toBe("warning");
    expect(reviewCountTone("approve")).toBe("neutral");
    expect(reviewCountTone(null)).toBe("neutral");
    expect(reviewCountTone(undefined)).toBe("neutral");
  });

  test("the Tests tab counts the failures it lists: none while the card is in test-error", () => {
    const report = { failed: 3 } as Parameters<typeof testsCount>[1];
    expect(testsCount(null, report)).toBe(3);
    expect(testsCount("test-error", report)).toBe(0);
    expect(testsCount(null, null)).toBe(0);
  });

  test("every run state reads in words, capitalised", () => {
    for (const [state, label] of Object.entries(RUN_STATE_LABEL)) {
      expect(label, state).toMatch(/^[A-Z][a-z]+$/);
      expect(label.toLowerCase(), state).toBe(state);
    }
  });
});
