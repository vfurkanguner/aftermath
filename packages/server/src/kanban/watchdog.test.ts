import { describe, expect, it } from "vite-plus/test";
import { Option } from "effect";
import { WATCHDOG_DEFAULTS } from "@aftermath/contracts";
import {
  earlierWatchdogHit,
  limitsMs,
  parseWatchdogLimits,
  stuckMessage,
  totalMs,
  watchdogDue,
  watchdogInvalid,
  watchdogMessage,
  TEST_RUN_GRACE_MS,
  TEST_RUN_STOP_GRACE_MS,
  testRunOverdue,
  testRunStoppedMessage,
} from "./watchdog.js";

const MIN = 60_000;
const limits = limitsMs(WATCHDOG_DEFAULTS);
const base = { kind: "continue" as const, phase: "running", startedAtMs: 0, toolRunning: false, limits };

describe("watchdogDue", () => {
  it("is idle after 20 min with no activity", () => {
    expect(watchdogDue({ ...base, lastActivityAtMs: 0, nowMs: 20 * MIN })).toBe("idle");
    expect(watchdogDue({ ...base, lastActivityAtMs: 0, nowMs: 20 * MIN - 1 })).toBeNull();
    expect(watchdogDue({ ...base, lastActivityAtMs: 10 * MIN, nowMs: 29 * MIN })).toBeNull();
  });

  it("is never idle while a tool call runs (only the total bounds it)", () => {
    expect(watchdogDue({ ...base, toolRunning: true, lastActivityAtMs: 0, nowMs: 80 * MIN })).toBeNull();
    expect(watchdogDue({ ...base, toolRunning: true, lastActivityAtMs: 0, nowMs: 90 * MIN })).toBe("total");
  });

  it("has a total per kind", () => {
    const busy = { ...base, toolRunning: true, lastActivityAtMs: 0 };
    for (const kind of ["first", "continue", "resume", "fix"] as const) {
      expect(watchdogDue({ ...busy, kind, nowMs: 90 * MIN - 1 })).toBeNull();
      expect(watchdogDue({ ...busy, kind, nowMs: 90 * MIN })).toBe("total");
    }
    expect(watchdogDue({ ...busy, kind: "review", nowMs: 30 * MIN - 1 })).toBeNull();
    expect(watchdogDue({ ...busy, kind: "review", nowMs: 30 * MIN })).toBe("total");
    expect(watchdogDue({ ...busy, kind: "test", nowMs: 45 * MIN - 1 })).toBeNull();
    expect(watchdogDue({ ...busy, kind: "test", nowMs: 45 * MIN })).toBe("total");
    expect(watchdogDue({ ...busy, kind: "setup", nowMs: 45 * MIN })).toBe("total");
  });

  it("the total wins over idle", () => {
    expect(watchdogDue({ ...base, lastActivityAtMs: 0, nowMs: 95 * MIN })).toBe("total");
  });

  it("never watches the suite phase or any phase but a running turn", () => {
    for (const phase of ["suite", "queued", "starting", "window"]) {
      expect(watchdogDue({ ...base, phase, lastActivityAtMs: 0, nowMs: 1000 * MIN })).toBeNull();
    }
  });

  it("never watches an owner's reply", () => {
    expect(watchdogDue({ ...base, kind: "reply", lastActivityAtMs: 0, nowMs: 1000 * MIN })).toBeNull();
  });
});

describe("messages", () => {
  it("names the limit that was hit", () => {
    expect(watchdogMessage("watchdog-idle", { ...limits }, "continue")).toBe(
      "Watchdog: no progress for 20 min; the turn was stopped.",
    );
    expect(watchdogMessage("watchdog-total", { ...limits }, "review")).toBe(
      "Watchdog: the turn ran past its 30 min limit and was stopped.",
    );
  });

  it("gives up with the stuck copy", () => {
    expect(stuckMessage("watchdog-idle", limits, "continue")).toBe("Stuck: no progress for 20 min (twice)");
    expect(stuckMessage("watchdog-total", limits, "fix")).toBe("Stuck: ran past the 90 min limit (twice)");
  });
});

describe("earlierWatchdogHit (a second hit in the chain gives up)", () => {
  const hit = watchdogMessage("watchdog-idle", limits, "continue");
  it("finds a watchdog failure earlier in the same retry chain", () => {
    const runs = [
      { id: "r3", retryCount: 1, error: null },
      { id: "r2", retryCount: 0, error: hit },
      { id: "r1", retryCount: 0, error: hit },
    ];
    expect(earlierWatchdogHit(runs, "r3", 1)).toBe(true);
  });

  it("a fresh run (no chain) has no earlier hit", () => {
    const runs = [
      { id: "r2", retryCount: 0, error: null },
      { id: "r1", retryCount: 0, error: hit },
    ];
    expect(earlierWatchdogHit(runs, "r2", 0)).toBe(false);
  });

  it("a chain started by another failure has no earlier hit", () => {
    const runs = [
      { id: "r3", retryCount: 2, error: null },
      { id: "r2", retryCount: 1, error: "API Error: Connection lost" },
      { id: "r1", retryCount: 0, error: "API Error: 503" },
    ];
    expect(earlierWatchdogHit(runs, "r3", 2)).toBe(false);
  });

  it("stops at a run outside the chain", () => {
    const runs = [
      { id: "r3", retryCount: 1, error: null },
      { id: "r2", retryCount: 0, error: "API Error: 503" },
      { id: "r1", retryCount: 0, error: hit },
    ];
    expect(earlierWatchdogHit(runs, "r3", 1)).toBe(false);
  });
});

describe("settings", () => {
  it("reads the stored JSON, else the defaults", () => {
    expect(parseWatchdogLimits(Option.none())).toEqual(WATCHDOG_DEFAULTS);
    expect(parseWatchdogLimits(Option.some("garbage"))).toEqual(WATCHDOG_DEFAULTS);
    expect(
      parseWatchdogLimits(Option.some(JSON.stringify({ idleMin: 5, implementMin: 60, reviewMin: 10, testMin: 20 }))),
    ).toEqual({ idleMin: 5, implementMin: 60, reviewMin: 10, testMin: 20, suiteIdleMin: 10 });
    // A field out of range falls back to its default; the others are kept.
    expect(parseWatchdogLimits(Option.some(JSON.stringify({ idleMin: 0, implementMin: 60 })))).toEqual({
      ...WATCHDOG_DEFAULTS,
      implementMin: 60,
    });
  });

  it("harness 2026-12-13: the suite runner's silence limit defaults to 10 min and can be set", () => {
    expect(WATCHDOG_DEFAULTS.suiteIdleMin).toBe(10);
    expect(limitsMs(WATCHDOG_DEFAULTS).suiteIdleMs).toBe(10 * 60_000);
    expect(parseWatchdogLimits(Option.some(JSON.stringify({ ...WATCHDOG_DEFAULTS, suiteIdleMin: 3 }))).suiteIdleMin).toBe(3);
    expect(parseWatchdogLimits(Option.some(JSON.stringify({ ...WATCHDOG_DEFAULTS, suiteIdleMin: 0 }))).suiteIdleMin).toBe(10);
    expect(watchdogInvalid({ ...WATCHDOG_DEFAULTS, suiteIdleMin: 0 })).toBe(true);
  });

  it("refuses limits out of range", () => {
    expect(watchdogInvalid(undefined)).toBe(false);
    expect(watchdogInvalid(WATCHDOG_DEFAULTS)).toBe(false);
    expect(watchdogInvalid({ ...WATCHDOG_DEFAULTS, idleMin: 0 })).toBe(true);
    expect(watchdogInvalid({ ...WATCHDOG_DEFAULTS, testMin: 1441 })).toBe(true);
    expect(watchdogInvalid({ ...WATCHDOG_DEFAULTS, reviewMin: 2.5 })).toBe(true);
  });
});

describe("totalMs (the limit a board run's turn sees as it works)", () => {
  it("is the kind's limit; an owner's reply on the card has none", () => {
    expect(totalMs("first", limits)).toBe(limits.implementMs);
    expect(totalMs("fix", limits)).toBe(limits.implementMs);
    expect(totalMs("review", limits)).toBe(limits.reviewMs);
    expect(totalMs("test", limits)).toBe(limits.testMs);
    expect(totalMs("reply", limits)).toBeNull();
  });
});

describe("testRunOverdue (harness 2026-12-13: a test run never holds its test slot past its time)", () => {
  const limits = limitsMs(WATCHDOG_DEFAULTS); // test 45 min
  const budget = limits.testMs + TEST_RUN_GRACE_MS;
  const base = {
    kind: "test" as const,
    phase: "running",
    claimedAtMs: 0,
    turnLive: true,
    interruptedAtMs: null,
    nowMs: 0,
    limits,
  };
  it("is not due within the test limit plus the grace, from its claim", () => {
    expect(testRunOverdue({ ...base, nowMs: budget - 1 })).toBeNull();
  });
  it("past it: a live turn is interrupted (its end fails the run as a watchdog stop)", () => {
    expect(testRunOverdue({ ...base, nowMs: budget })).toBe("interrupt");
  });
  it("past it with no live turn (stuck before its turn, or its turn no longer tracked): stopped outright", () => {
    expect(testRunOverdue({ ...base, phase: "starting", turnLive: false, nowMs: budget })).toBe("stop");
    expect(testRunOverdue({ ...base, turnLive: false, nowMs: 106 * MIN })).toBe("stop");
  });
  it("an interrupted turn that never ends is stopped after the stop grace", () => {
    const at = budget;
    expect(testRunOverdue({ ...base, interruptedAtMs: at, nowMs: at + TEST_RUN_STOP_GRACE_MS - 1 })).toBeNull();
    expect(testRunOverdue({ ...base, interruptedAtMs: at, nowMs: at + TEST_RUN_STOP_GRACE_MS })).toBe("stop");
  });
  it("never the suite phase, a waiting run, or another kind", () => {
    expect(testRunOverdue({ ...base, phase: "suite", nowMs: 10 * budget })).toBeNull();
    expect(testRunOverdue({ ...base, phase: "queued", nowMs: 10 * budget })).toBeNull();
    expect(testRunOverdue({ ...base, kind: "review", nowMs: 10 * budget })).toBeNull();
    expect(testRunOverdue({ ...base, kind: "setup", nowMs: 10 * budget })).toBeNull();
  });
  it("its stop message names the limit and keeps the watchdog prefix", () => {
    expect(testRunStoppedMessage(limits)).toMatch(/^Watchdog: the test run ran past its 55 min limit/);
  });
});
