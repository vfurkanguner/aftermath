import { describe, expect, it } from "vite-plus/test";
import {
  failedWhileAsleep,
  RESUME_LOOP_MS,
  restartKind,
  resumeOnBoot,
  retriesToWake,
  WAKE_GRACE_MS,
  wakeRetryNotBefore,
} from "./resume.js";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");

describe("resumeOnBoot", () => {
  it("requeues runs a restart interrupted", () => {
    expect(
      resumeOnBoot(
        [
          { id: "a", kind: "first", resumedAfterRestartAtMs: null },
          { id: "b", kind: "review", resumedAfterRestartAtMs: null },
          { id: "c", kind: "test", resumedAfterRestartAtMs: null },
        ],
        NOW,
        true,
      ),
    ).toEqual({ requeue: ["a", "b", "c"], interrupted: [] });
  });

  it("a run resumed after a restart less than 10 min ago stays interrupted (crash loop)", () => {
    expect(RESUME_LOOP_MS).toBe(600_000);
    expect(
      resumeOnBoot(
        [
          { id: "recent", kind: "continue", resumedAfterRestartAtMs: NOW - 9 * 60_000 },
          { id: "old", kind: "continue", resumedAfterRestartAtMs: NOW - 10 * 60_000 },
        ],
        NOW,
        true,
      ),
    ).toEqual({ requeue: ["old"], interrupted: ["recent"] });
  });

  it("a resume stamped in the future (clock moved back) counts as recent", () => {
    expect(
      resumeOnBoot([{ id: "x", kind: "continue", resumedAfterRestartAtMs: NOW + 60_000 }], NOW, true),
    ).toEqual({ requeue: [], interrupted: ["x"] });
  });

  it("an owner reply and an e2e set-up are never resumed", () => {
    expect(
      resumeOnBoot(
        [
          { id: "r", kind: "reply", resumedAfterRestartAtMs: null },
          { id: "s", kind: "setup", resumedAfterRestartAtMs: null },
        ],
        NOW,
        true,
      ),
    ).toEqual({ requeue: [], interrupted: ["r", "s"] });
  });

  it("setting off: nothing is resumed", () => {
    expect(resumeOnBoot([{ id: "a", kind: "first", resumedAfterRestartAtMs: null }], NOW, false)).toEqual({
      requeue: [],
      interrupted: ["a"],
    });
  });
});

describe("restartKind", () => {
  it("implement runs continue on their thread; a fix (its source died with the process) continues too", () => {
    expect(restartKind("first")).toBe("continue");
    expect(restartKind("continue")).toBe("continue");
    expect(restartKind("resume")).toBe("continue");
    expect(restartKind("fix")).toBe("continue");
    expect(restartKind("review")).toBe("review");
    expect(restartKind("test")).toBe("test");
    expect(restartKind("reply")).toBeNull();
    expect(restartKind("setup")).toBeNull();
  });
});

describe("failedWhileAsleep", () => {
  const suspendAtMs = NOW - 3_600_000;
  const resumeAtMs = NOW - 10_000;

  it("a failure between suspend and resume (plus a grace after the wake) is in the window", () => {
    expect(WAKE_GRACE_MS).toBe(60_000);
    expect(failedWhileAsleep(suspendAtMs + 1, { suspendAtMs, resumeAtMs })).toBe(true);
    expect(failedWhileAsleep(resumeAtMs + WAKE_GRACE_MS, { suspendAtMs, resumeAtMs })).toBe(true);
  });

  it("a failure before the suspend or well after the wake is not", () => {
    expect(failedWhileAsleep(suspendAtMs - 1, { suspendAtMs, resumeAtMs })).toBe(false);
    expect(failedWhileAsleep(resumeAtMs + WAKE_GRACE_MS + 1, { suspendAtMs, resumeAtMs })).toBe(false);
  });

  it("still asleep: a failure after the suspend is in the window; no suspend seen: never", () => {
    expect(failedWhileAsleep(suspendAtMs + 5, { suspendAtMs, resumeAtMs: null })).toBe(true);
    expect(failedWhileAsleep(NOW, { suspendAtMs: null, resumeAtMs: null })).toBe(false);
  });
});

describe("wakeRetryNotBefore (a retry made after a wake)", () => {
  const suspendAtMs = NOW - 3_600_000;
  const resumeAtMs = NOW - 10_000;
  const awake = { suspendAtMs, resumeAtMs };
  const base = { notBefore: NOW + 30_000, failedAtMs: NOW, failedRunNotBeforeMs: null, power: awake };

  it("a transient failure in the window starts at once", () => {
    expect(wakeRetryNotBefore({ ...base, cls: "transient" })).toBe(NOW);
  });

  it("overloaded and rate-limit keep their wait (the API is still overloaded / limited)", () => {
    expect(wakeRetryNotBefore({ ...base, cls: "overloaded", notBefore: NOW + 120_000 })).toBe(NOW + 120_000);
    expect(wakeRetryNotBefore({ ...base, cls: "rate-limit" })).toBe(NOW + 30_000);
  });

  it("once per chain and wake: a retry already let go after the wake that fails again backs off", () => {
    expect(wakeRetryNotBefore({ ...base, cls: "transient", failedRunNotBeforeMs: resumeAtMs })).toBe(NOW + 30_000);
    expect(wakeRetryNotBefore({ ...base, cls: "transient", failedRunNotBeforeMs: resumeAtMs + 5 })).toBe(NOW + 30_000);
    // A retry from before the sleep (its wait set before the wake) still gets the shortcut.
    expect(wakeRetryNotBefore({ ...base, cls: "transient", failedRunNotBeforeMs: suspendAtMs - 1 })).toBe(NOW);
  });

  it("still asleep, or a failure past the grace: unchanged", () => {
    expect(wakeRetryNotBefore({ ...base, cls: "transient", power: { suspendAtMs, resumeAtMs: null } })).toBe(NOW + 30_000);
    expect(
      wakeRetryNotBefore({ ...base, cls: "transient", failedAtMs: resumeAtMs + WAKE_GRACE_MS + 1, notBefore: NOW + 600_000 }),
    ).toBe(NOW + 600_000);
  });
});

describe("retriesToWake (onPower resume)", () => {
  const power = { suspendAtMs: NOW - 3_600_000, resumeAtMs: NOW };
  const asleep = NOW - 60_000;

  it("wakes waiting transient retries whose failure fell in the suspend window, by their failure time", () => {
    expect(
      retriesToWake(
        [
          { id: "slept", notBeforeMs: NOW + 600_000, failedAtMs: asleep, cls: "transient" },
          { id: "before", notBeforeMs: NOW + 600_000, failedAtMs: NOW - 7_200_000, cls: "transient" },
          { id: "overloaded", notBeforeMs: NOW + 120_000, failedAtMs: asleep, cls: "overloaded" },
          { id: "ratelimit", notBeforeMs: NOW + 1_800_000, failedAtMs: asleep, cls: "rate-limit" },
          { id: "due", notBeforeMs: NOW, failedAtMs: asleep, cls: "transient" },
          { id: "fresh", notBeforeMs: null, failedAtMs: null, cls: null },
          { id: "resumed", notBeforeMs: NOW + 600_000, failedAtMs: null, cls: null },
        ],
        power,
        NOW,
      ),
    ).toEqual(["slept"]);
  });

  it("no suspend seen (a server started after it): wakes nothing", () => {
    expect(
      retriesToWake([{ id: "x", notBeforeMs: NOW + 600_000, failedAtMs: asleep, cls: "transient" }], { suspendAtMs: null, resumeAtMs: NOW }, NOW),
    ).toEqual([]);
  });
});
