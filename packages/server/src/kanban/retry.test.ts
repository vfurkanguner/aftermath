import { describe, expect, it } from "vite-plus/test";
import {
  giveUpMessage,
  OVERLOADED_RETRY_MS,
  RETRY_SCHEDULE_MS,
  retryAllowed,
  retryDecision,
  retryKind,
  retryWaiting,
  runColumn,
} from "./retry.js";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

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
