import { describe, expect, it } from "vite-plus/test";
import { REVIEW_NO_VERDICT_COPY } from "@aftermath/contracts";
import {
  giveUpMessage,
  NO_VERDICT_RETRY_MS,
  noVerdictRetryDecision,
  OVERLOADED_RETRY_MS,
  RATE_LIMIT_FALLBACK_MS,
  RATE_LIMIT_GRACE_MS,
  RATE_LIMIT_MAX_REQUEUES,
  rateLimitDecision,
  rateLimitNotBefore,
  RETRY_SCHEDULE_MS,
  retryAllowed,
  retryDecision,
  retryKind,
  retryWaiting,
  runColumn,
} from "./retry.js";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

describe("board steward: a review that ended without a verdict", () => {
  it("is retried once on its own", () => {
    expect(noVerdictRetryDecision({ retryCount: 0, nowMs: NOW, error: REVIEW_NO_VERDICT_COPY })).toEqual({
      kind: "retry",
      notBefore: NOW + NO_VERDICT_RETRY_MS,
    });
  });
  it("a second one in the chain asks the owner", () => {
    expect(noVerdictRetryDecision({ retryCount: 1, nowMs: NOW, error: REVIEW_NO_VERDICT_COPY })).toEqual({
      kind: "give-up",
      message: giveUpMessage(1, REVIEW_NO_VERDICT_COPY),
    });
  });
});

describe("retryDecision", () => {
  it("transient: 30 s, 2 min, 10 min, then gives up", () => {
    expect(RETRY_SCHEDULE_MS).toEqual([30_000, 120_000, 600_000]);
    expect(retryDecision({ cls: "transient", retryCount: 0, nowMs: NOW, error: "x" })).toEqual({
      kind: "retry",
      notBefore: NOW + 30_000,
    });
    expect(retryDecision({ cls: "transient", retryCount: 1, nowMs: NOW, error: "x" })).toEqual({
      kind: "retry",
      notBefore: NOW + 120_000,
    });
    expect(retryDecision({ cls: "transient", retryCount: 2, nowMs: NOW, error: "x" })).toEqual({
      kind: "retry",
      notBefore: NOW + 600_000,
    });
    expect(
      retryDecision({ cls: "transient", retryCount: 3, nowMs: NOW, error: "API Error: Connection lost" }),
    ).toEqual({ kind: "give-up", message: "Gave up after 3 retries: API Error: Connection lost" });
  });

  it("overloaded: one retry after 2 min, then gives up", () => {
    expect(OVERLOADED_RETRY_MS).toBe(120_000);
    expect(retryDecision({ cls: "overloaded", retryCount: 0, nowMs: NOW, error: "x" })).toEqual({
      kind: "retry",
      notBefore: NOW + 120_000,
    });
    expect(retryDecision({ cls: "overloaded", retryCount: 1, nowMs: NOW, error: "API Error: 529" })).toEqual({
      kind: "give-up",
      message: "Gave up after 1 retry: API Error: 529",
    });
  });

  it("a chain's count is shared across classes", () => {
    // Two transient retries spent, then an overload: no overload retry left.
    expect(retryDecision({ cls: "overloaded", retryCount: 2, nowMs: NOW, error: "e" })).toEqual({
      kind: "give-up",
      message: "Gave up after 2 retries: e",
    });
  });

  it("permanent, login and rate-limit: nothing here", () => {
    for (const cls of ["permanent", "login", "rate-limit"] as const) {
      expect(retryDecision({ cls, retryCount: 0, nowMs: NOW, error: "e" })).toEqual({ kind: "none" });
    }
  });

  it("an unknown class (null) is never retried", () => {
    expect(retryDecision({ cls: null, retryCount: 0, nowMs: NOW, error: "e" })).toEqual({ kind: "none" });
  });
});

describe("rateLimitNotBefore", () => {
  it("a future reset: 60 s after it", () => {
    expect(RATE_LIMIT_GRACE_MS).toBe(60_000);
    expect(rateLimitNotBefore(NOW + 3_600_000, NOW)).toBe(NOW + 3_600_000 + 60_000);
    expect(rateLimitNotBefore(new Date(NOW + 60_000).toISOString(), NOW)).toBe(NOW + 120_000);
  });

  it("a past, missing or unparsable reset: 30 min from now", () => {
    expect(RATE_LIMIT_FALLBACK_MS).toBe(30 * 60_000);
    expect(rateLimitNotBefore(NOW - 1, NOW)).toBe(NOW + 30 * 60_000);
    expect(rateLimitNotBefore(NOW, NOW)).toBe(NOW + 30 * 60_000);
    expect(rateLimitNotBefore(null, NOW)).toBe(NOW + 30 * 60_000);
    expect(rateLimitNotBefore("soon", NOW)).toBe(NOW + 30 * 60_000);
    expect(rateLimitNotBefore(Number.NaN, NOW)).toBe(NOW + 30 * 60_000);
  });
});

describe("rateLimitDecision", () => {
  it("requeues until the reset, 12 times per chain", () => {
    expect(RATE_LIMIT_MAX_REQUEUES).toBe(12);
    for (const streak of [0, 1, 11]) {
      expect(rateLimitDecision({ streak, resetsAt: NOW + 600_000, nowMs: NOW, error: "e" })).toEqual({
        kind: "retry",
        notBefore: NOW + 660_000,
        rateLimit: true,
      });
    }
  });

  it("an unknown reset: 30 min", () => {
    expect(rateLimitDecision({ streak: 0, resetsAt: null, nowMs: NOW, error: "e" })).toEqual({
      kind: "retry",
      notBefore: NOW + 30 * 60_000,
      rateLimit: true,
    });
  });

  it("the 13th consecutive rate limit gives up", () => {
    expect(rateLimitDecision({ streak: 12, resetsAt: NOW + 600_000, nowMs: NOW, error: "You've hit your limit" })).toEqual({
      kind: "give-up",
      message: "Gave up after 12 retries: You've hit your limit",
    });
  });
});

describe("giveUpMessage", () => {
  it("is the spec's copy", () => {
    expect(giveUpMessage(3, "boom")).toBe("Gave up after 3 retries: boom");
    expect(giveUpMessage(1, "boom")).toBe("Gave up after 1 retry: boom");
  });
});

describe("retryKind", () => {
  it("implement kinds continue; fix, review and test keep theirs", () => {
    expect(retryKind("first")).toBe("continue");
    expect(retryKind("continue")).toBe("continue");
    expect(retryKind("resume")).toBe("continue");
    expect(retryKind("fix")).toBe("fix");
    expect(retryKind("review")).toBe("review");
    expect(retryKind("test")).toBe("test");
  });

  it("an owner reply and an e2e set-up are never retried", () => {
    expect(retryKind("reply")).toBeNull();
    expect(retryKind("setup")).toBeNull();
  });
});

describe("runColumn", () => {
  it("the column a run belongs to", () => {
    expect(runColumn("first")).toBe("in_progress");
    expect(runColumn("continue")).toBe("in_progress");
    expect(runColumn("resume")).toBe("in_progress");
    expect(runColumn("fix")).toBe("in_progress");
    expect(runColumn("review")).toBe("review");
    expect(runColumn("test")).toBe("test");
    expect(runColumn("setup")).toBe("test");
  });
});

describe("retryAllowed", () => {
  it("only while the card is still in the run's column with no other live run", () => {
    expect(retryAllowed({ column: "in_progress" }, "in_progress", false)).toBe(true);
    expect(retryAllowed({ column: "review" }, "in_progress", false)).toBe(false);
    expect(retryAllowed({ column: "in_progress" }, "in_progress", true)).toBe(false);
    expect(retryAllowed(null, "in_progress", false)).toBe(false);
  });
});

describe("retryWaiting", () => {
  it("a queued run waits while its not_before is ahead", () => {
    expect(retryWaiting(null, NOW)).toBe(false);
    expect(retryWaiting(NOW + 1, NOW)).toBe(true);
    expect(retryWaiting(NOW, NOW)).toBe(false);
    expect(retryWaiting(NOW - 1, NOW)).toBe(false);
  });
});
