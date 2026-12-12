import type { BoardCard, CardDetail } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { cardStatusOf, STATUS_ACTIVITY_MAX, STATUS_FINDINGS_MAX } from "./card-status.js";

const card = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: "c1",
  projectId: "p1",
  column: "review",
  rank: "a0",
  title: "Fix login",
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "acc",
  threadId: "t1",
  branch: "aftermath/fix-login",
  worktree: "active",
  badge: "rounds-exhausted",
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
  rounds: 3,
  updatedAt: "2026-12-07T00:00:00.000Z",
  ...over,
});

const detail = (over: Partial<CardDetail> = {}): CardDetail => ({
  card: card(),
  description: "",
  images: [],
  worktree: null,
  runs: [],
  lastError: "Automatic rounds used up; waiting for the owner.",
  progress: "Fixed the parser; the reviewer still wants tests.",
  editedSinceLastRun: false,
  testReport: {
    passed: 12,
    failed: 1,
    durationMs: 4_000,
    failures: [{ name: "login works", message: "expected 200", screenshot: "/abs/x.png" }],
    skipped: [{ name: "webkit", reason: "no webkit" }],
    skippedOmitted: 2,
  },
  activity: Array.from({ length: 20 }, (_, i) => ({ at: `2026-12-07T00:${String(i).padStart(2, "0")}:00.000Z`, text: `line ${i}` })),
  review: {
    runId: "r3",
    state: "completed",
    threadId: "rt",
    report: {
      verdict: "changes",
      summary: "Still missing a test.",
      findings: [
        { severity: "major", file: "src/a.ts", line: 4, text: "new problem" },
        { severity: "blocker", file: "src/b.ts", text: "old problem" },
      ],
      previous: [
        { finding: 1, status: "fixed" },
        { finding: 2, status: "not-fixed", note: "still there" },
      ],
    },
    error: null,
    endedAt: "2026-12-07T01:00:00.000Z",
  },
  autoRounds: 3,
  ...over,
});

describe("board_card_status: one card's state for a chat", () => {
  test("the shape: column, attention, needs-you, rounds, review, tests, merge, activity", () => {
    const status = cardStatusOf(detail(), { attention: "rounds-exhausted", maxRounds: 3 });
    expect(status).toEqual({
      id: "c1",
      title: "Fix login",
      column: "review",
      badge: "rounds-exhausted",
      attention: "rounds-exhausted",
      attentionMessage: "Automatic rounds used up; waiting for the owner.",
      needsYou: { kind: "rounds-exhausted", reason: "Automatic rounds used up (3/3)", action: "Retry review" },
      rounds: { used: 3, max: 3 },
      review: {
        state: "completed",
        verdict: "changes",
        summary: "Still missing a test.",
        error: null,
        endedAt: "2026-12-07T01:00:00.000Z",
        findings: [
          { severity: "major", location: "src/a.ts:4", text: "new problem", round: "new" },
          { severity: "blocker", location: "src/b.ts", text: "old problem", round: "not-fixed" },
        ],
        findingsOmitted: 0,
        previous: [
          { finding: 1, status: "fixed", note: null },
          { finding: 2, status: "not-fixed", note: "still there" },
        ],
      },
      tests: { passed: 12, failed: 1, skipped: 3, durationMs: 4_000, failures: [{ name: "login works", message: "expected 200" }] },
      sandboxSkipped: 0,
      risk: null,
      priority: "medium",
      type: null,
      merge: null,
      progress: "Fixed the parser; the reviewer still wants tests.",
      recentActivity: Array.from({ length: STATUS_ACTIVITY_MAX }, (_, k) => {
        const i = 20 - STATUS_ACTIVITY_MAX + k;
        return { at: `2026-12-07T00:${String(i).padStart(2, "0")}:00.000Z`, text: `line ${i}` };
      }),
    });
    // A tool result is JSON: it must survive the round trip unchanged.
    expect(JSON.parse(JSON.stringify(status))).toEqual(status);
  });

  test("an idle card with no review or tests: nulls, and no attention message without an attention", () => {
    const status = cardStatusOf(
      detail({ card: card({ badge: null, column: "todo", rounds: undefined }), review: null, testReport: null, autoRounds: 0, activity: [] }),
      { attention: null, maxRounds: 5 },
    );
    expect(status).toMatchObject({
      badge: null,
      attention: null,
      attentionMessage: null,
      needsYou: null,
      rounds: { used: 0, max: 5 },
      review: null,
      tests: null,
      recentActivity: [],
    });
  });

  test("risk policy: the card's level and why; a raise above the policy's says so", () => {
    const risk = { level: "light" as const, computed: "light" as const, reasons: ["docs only: README.md"], raised: null, ownerApproval: false };
    expect(cardStatusOf(detail({ card: card({ risk }) }), { attention: null, maxRounds: 3 }).risk).toEqual({
      level: "light",
      reasons: ["docs only: README.md"],
      raisedByOwner: false,
    });
    expect(
      cardStatusOf(detail({ card: card({ risk: { ...risk, level: "strict", raised: "strict" } }) }), { attention: null, maxRounds: 3 }).risk
        ?.raisedByOwner,
    ).toBe(true);
  });

  test("long finding lists are capped and counted", () => {
    const findings = Array.from({ length: STATUS_FINDINGS_MAX + 5 }, (_, i) => ({ severity: "nit" as const, text: `f${i}` }));
    const d = detail();
    const status = cardStatusOf(
      { ...d, review: { ...(d.review as NonNullable<CardDetail["review"]>), report: { verdict: "changes", summary: "", findings } } },
      { attention: null, maxRounds: 3 },
    );
    expect(status.review?.findings).toHaveLength(STATUS_FINDINGS_MAX);
    expect(status.review?.findingsOmitted).toBe(5);
  });
});
