import { describe, expect, it } from "vite-plus/test";
import {
  failedWhileAsleep,
  RESUME_LOOP_MS,
  restartKind,
  resumeOnBoot,
  WAKE_GRACE_MS,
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
