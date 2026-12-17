import { describe, expect, test } from "vite-plus/test";
import type { BoardCard, CardMerge } from "./board.js";
import {
  archivedHeading,
  findingRounds,
  followUpsGroupHeading,
  isArchived,
  isFollowUpInBacklog,
  harnessCardTitleOf,
  NEEDS_YOU_KINDS,
  needsYouCards,
  needsYouHeading,
  needsYouKey,
  needsYouOf,
  TEST_QUEUED_KIND,
  TEST_QUEUED_LONG_MS,
  testQueuedLong,
} from "./needs-you.js";

const boardCard = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: "c1",
  projectId: "p1",
  column: "in_progress",
  rank: "a0",
  title: "Fix login",
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "acc",
  threadId: "t1",
  branch: null,
  worktree: "active",
  badge: null,
  failureReason: null,
  waitingFor: null,
  retryAt: null,
  queuePosition: null,
  undoRunId: null,
  undoRemainingMs: null,
  imageCount: 0,
  testsPassed: null,
  liveKind: null,
  createdBy: null,
  dependsOn: [],
  todoWaiting: null,
  merge: null,
  baseBehind: null,
  updatedAt: "2026-12-07T00:00:00.000Z",
  ...over,
});

const merge = (over: Partial<CardMerge>): CardMerge => ({
  state: "queued",
  reason: null,
  queuedBy: "pipeline",
  mergedSha: null,
  position: null,
  ...over,
});

describe("needsYouOf: the strip's row per attention kind", () => {
  // [badge, column, kind, reason, action, button]
  const rows: ReadonlyArray<[NonNullable<BoardCard["badge"]>, BoardCard["column"], string, string, string, string]> = [
    ["rounds-exhausted", "review", "rounds-exhausted", "Automatic rounds used up (3/3)", "resume", "Retry review"],
    ["rounds-exhausted", "in_progress", "rounds-exhausted", "Automatic rounds used up (3/3)", "resume", "Restart with the findings"],
    ["rule-file", "review", "rule-file", "Changes rule files: needs your go-ahead", "resume", "Let through & review"],
    ["review-error", "review", "review-error", "The review ended without a verdict", "resume", "Retry review"],
    ["harness-error", "in_progress", "harness-error", "Harness error (not the card's code)", "resume", "Resume"],
    ["harness-error", "review", "harness-error", "Harness error (not the card's code)", "resume", "Retry review"],
    ["secret-found", "in_progress", "secret-found", "Its change adds a secret", "resume", "Resume to remove it"],
    ["tests-failed", "in_progress", "tests-failed", "Tests failed", "resume", "Restart with the findings"],
    ["test-error", "test", "test-error", "The tests could not run", "resume", "Run tests again"],
    ["failed", "in_progress", "failed", "The run failed", "resume", "Resume"],
    ["interrupted", "test", "interrupted", "The run was interrupted", "resume", "Run tests again"],
    ["harness-error", "test", "harness-error", "Harness error (not the card's code)", "resume", "Run tests again"],
    ["main-conflict", "review", "main-conflict", "Merging main conflicts", "move-to-in-progress", "Move to In progress"],
    ["main-conflict", "test", "main-conflict", "Merging main conflicts", "move-to-in-progress", "Move to In progress"],
    ["needs-decision", "in_progress", "needs-decision", "Waits for your decision", "open", "Answer"],
  ];
  test.each(rows)("%s in %s", (badge, column, kind, reason, action, label) => {
    const needs = needsYouOf(boardCard({ badge, column }), 3);
    expect(needs).toEqual({ kind, reason, action, actionLabel: label });
  });

  test("AFT-565: a card waiting for the owner's decision shows the agent's question, and opens the card", () => {
    const question = "Should the export keep the old CSV columns, or switch to the new schema?";
    expect(needsYouOf(boardCard({ badge: "needs-decision", column: "in_progress", attentionNote: question }))).toEqual({
      kind: "needs-decision",
      reason: question,
      action: "open",
      actionLabel: "Answer",
    });
    expect(needsYouKey(boardCard({ badge: "needs-decision", column: "in_progress", attentionNote: question }))).toBe(
      "needs-decision@in_progress",
    );
  });

  test("rounds read the card's own count against the board's limit", () => {
    expect(needsYouOf(boardCard({ badge: "rounds-exhausted", column: "review", rounds: 5 }), 5)?.reason).toBe(
      "Automatic rounds used up (5/5)",
    );
  });

  test("a stopped harness error opens the harness card its message names", () => {
    const note = "test: the check timed out (not the card's code; no automatic round spent). x Stopped after 3 identical failures: see the Todo card “Harness: test — the check timed out”.";
    expect(needsYouOf(boardCard({ badge: "harness-error", attentionNote: note }))).toEqual({
      kind: "harness-error",
      reason: "Harness error (not the card's code)",
      action: "open-card",
      actionLabel: "Open the harness card",
      targetTitle: "Harness: test — the check timed out",
    });
    // A long message is cut in `attentionNote`; the server sends the title apart (`harnessCard`).
    expect(
      needsYouOf(boardCard({ badge: "harness-error", attentionNote: "x".repeat(300), harnessCard: "Harness: merge — y" })),
    ).toMatchObject({ action: "open-card", targetTitle: "Harness: merge — y" });
    expect(harnessCardTitleOf(undefined)).toBeNull();
    expect(harnessCardTitleOf("nothing here")).toBeNull();
  });

  test("an attention in a column with no retry of its own opens the card", () => {
    expect(needsYouOf(boardCard({ badge: "secret-found", column: "review" }))).toMatchObject({ action: "open", actionLabel: "Open" });
  });

  test("a cancelled (archived) card asks nothing of the owner: no row, no notification key", () => {
    // Seen 2026-12-07: 17 cancelled cards filled the strip with "Move to Todo" rows.
    for (const column of ["backlog", "todo", "review"] as const) {
      expect(needsYouOf(boardCard({ badge: "cancelled", column }))).toBeNull();
      expect(needsYouKey(boardCard({ badge: "cancelled", column }))).toBeNull();
    }
    expect(NEEDS_YOU_KINDS).not.toContain("cancelled");
  });

  test("a card that is live, idle or only waiting on approval does not need you", () => {
    for (const badge of ["running", "queued", "starting", "reviewing", "needs-approval", null] as const) {
      expect(needsYouOf(boardCard({ badge }))).toBeNull();
    }
  });

  test("a refused merge in Merge needs you; one in the queue or merged does not", () => {
    expect(needsYouOf(boardCard({ column: "merge", merge: merge({ state: "conflict" }) }))).toEqual({
      kind: "merge",
      reason: "Merge conflict",
      action: "merge",
      actionLabel: "Merge again",
    });
    expect(needsYouOf(boardCard({ column: "merge", merge: merge({ state: "failed", reason: "typecheck failed" }) }))?.reason).toBe(
      "Not merged: typecheck failed",
    );
    expect(needsYouOf(boardCard({ column: "merge", merge: merge({ state: "queued" }) }))).toBeNull();
    expect(needsYouOf(boardCard({ column: "done", merge: merge({ state: "merged", mergedSha: "abc" }) }))).toBeNull();
    // Sent back to work: the fix run is the pipeline's; a running card is not stuck.
    expect(needsYouOf(boardCard({ column: "merge", badge: "running", merge: merge({ state: "conflict" }) }))).toBeNull();
  });

  test("risk policy: a strict change held in Merge needs your approval; an unheld or queued one does not", () => {
    const risk = { level: "strict" as const, computed: "strict" as const, reasons: [], raised: null, ownerApproval: true };
    expect(needsYouOf(boardCard({ column: "merge", merge: null, risk }))).toEqual({
      kind: "merge",
      reason: "Strict change: needs your approval to merge",
      action: "merge",
      actionLabel: "Approve & merge",
    });
    expect(needsYouOf(boardCard({ column: "merge", merge: null, risk: { ...risk, ownerApproval: false } }))).toBeNull();
    expect(needsYouOf(boardCard({ column: "merge", merge: merge({ state: "queued" }), risk }))).toBeNull();
    expect(needsYouOf(boardCard({ column: "test", merge: null, risk }))).toBeNull();
  });

  test("every kind is reachable", () => {
    const seen = new Set(rows.map((r) => r[2]));
    seen.add("merge");
    expect([...seen].sort()).toEqual([...NEEDS_YOU_KINDS].sort());
  });
});

describe("needsYouKey and the strip's list", () => {
  test("the key is the kind and the column; null when nothing waits", () => {
    expect(needsYouKey(boardCard({ badge: "review-error", column: "review" }))).toBe("review-error@review");
    expect(needsYouKey(boardCard({ badge: "running" }))).toBeNull();
  });

  test("needsYouCards keeps board order and leaves the rest out", () => {
    const cards = [
      boardCard({ id: "a", badge: "running" }),
      boardCard({ id: "b", badge: "rule-file", column: "review" }),
      boardCard({ id: "c", badge: null }),
      boardCard({ id: "d", badge: "cancelled", column: "backlog" }),
      boardCard({ id: "e", badge: "harness-error", column: "test" }),
    ];
    // The strip's count leaves the cancelled card out.
    expect(needsYouCards(cards).map((r) => r.card.id)).toEqual(["b", "e"]);
    expect(needsYouHeading(needsYouCards(cards).length)).toBe("Needs you (2)");
  });
});

describe("isArchived: the Backlog's archived group", () => {
  test("a cancelled card in Backlog is archived; anything else is not", () => {
    expect(isArchived(boardCard({ badge: "cancelled", column: "backlog" }))).toBe(true);
    expect(isArchived(boardCard({ badge: null, column: "backlog" }))).toBe(false);
    expect(isArchived(boardCard({ badge: "interrupted", column: "backlog" }))).toBe(false);
    expect(isArchived(boardCard({ badge: "cancelled", column: "todo" }))).toBe(false);
    expect(archivedHeading(3)).toBe("Archived (3)");
  });
});

describe("isFollowUpInBacklog: the Backlog's follow-ups group (2026-12-08)", () => {
  test("a Backlog follow-up card, not archived, is in the group; the weekly card and others are not", () => {
    expect(isFollowUpInBacklog(boardCard({ column: "backlog", kind: "follow-up", badge: null }))).toBe(true);
    expect(isFollowUpInBacklog(boardCard({ column: "backlog", kind: "follow-up", badge: "cancelled" }))).toBe(false);
    expect(isFollowUpInBacklog(boardCard({ column: "todo", kind: "follow-up", badge: null }))).toBe(false);
    expect(isFollowUpInBacklog(boardCard({ column: "backlog", kind: "follow-up-batch", badge: null }))).toBe(false);
    expect(isFollowUpInBacklog(boardCard({ column: "backlog", badge: null }))).toBe(false);
    expect(followUpsGroupHeading(4)).toBe("Follow-ups (4)");
  });
});

describe("findingRounds: a finding's state across rounds", () => {
  const finding = (text: string) => ({ severity: "major" as const, text });
  test("a first review's findings are all new", () => {
    expect(findingRounds({ findings: [finding("a"), finding("b")] })).toEqual(["new", "new"]);
  });
  test("an anchored re-review lists its new findings, then the previous ones still not fixed", () => {
    const report = {
      findings: [finding("new one"), finding("old 1"), finding("old 3")],
      previous: [
        { finding: 1, status: "not-fixed" as const },
        { finding: 2, status: "fixed" as const },
        { finding: 3, status: "not-fixed" as const },
      ],
    };
    expect(findingRounds(report)).toEqual(["new", "not-fixed", "not-fixed"]);
  });
});

describe("card fields: Urgent cards sit at the top of Needs you", () => {
  test("urgent rows first, the rest in board order", () => {
    const cards = [
      boardCard({ id: "a", badge: "failed" }),
      boardCard({ id: "b", badge: "failed", priority: "urgent" }),
      boardCard({ id: "c", badge: "interrupted" }),
      boardCard({ id: "d", badge: "interrupted", priority: "urgent" }),
    ];
    expect(needsYouCards(cards).map((r) => r.card.id)).toEqual(["b", "d", "a", "c"]);
  });
});

describe("a test run queued too long (harness 2026-12-13)", () => {
  const queued = (ms: number | undefined, over: Partial<BoardCard> = {}) =>
    boardCard({ column: "test", badge: "queued", waitingFor: "agent-slot", ...(ms === undefined ? {} : { testQueuedMs: ms }), ...over });
  test("from 20 min a queued test run is in Needs you, with how long it waited", () => {
    const n = needsYouOf(queued(TEST_QUEUED_LONG_MS));
    expect(n).toEqual({ kind: TEST_QUEUED_KIND, reason: "Test run queued for 20 min", action: "open", actionLabel: "Open" });
    expect(needsYouOf(queued(34 * 60_000))?.reason).toBe("Test run queued for 34 min");
    expect(needsYouKey(queued(34 * 60_000))).toBe("test-queued@test");
  });
  test("not before 20 min, not without its wait, not outside Test or once it runs", () => {
    expect(needsYouOf(queued(TEST_QUEUED_LONG_MS - 60_000))).toBeNull();
    expect(needsYouOf(queued(undefined))).toBeNull();
    expect(needsYouOf(queued(TEST_QUEUED_LONG_MS, { column: "in_progress" }))).toBeNull();
    expect(needsYouOf(queued(TEST_QUEUED_LONG_MS, { badge: "running" }))).toBeNull();
  });
  test("testQueuedLong reads the request time", () => {
    const at = "2026-12-13T03:00:00.000Z";
    expect(testQueuedLong(at, Date.parse(at) + TEST_QUEUED_LONG_MS - 1)).toBe(false);
    expect(testQueuedLong(at, Date.parse(at) + TEST_QUEUED_LONG_MS)).toBe(true);
    expect(testQueuedLong("not a date", Date.now())).toBe(false);
  });
});
