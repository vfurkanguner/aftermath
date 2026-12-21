import { describe, expect, it } from "vite-plus/test";
import { decodeDockPanelParams, type OutsideSession, type ScheduledRun, type ScheduledTask } from "@aftermath/contracts";
import { outsideCount, type ProjectList, runStatusTone, runStatusWord, scheduledCount, whenLine } from "./global-list-words";

/* UI 1: the sidebar's Scheduled / From terminal counts and the Scheduled panel's row words. */

const task = (over: Partial<ScheduledTask>): ScheduledTask => ({ id: "t", words: "Every day at 09:00", nextRunAt: null, enabled: true, ...over }) as ScheduledTask;
const run = (status: ScheduledRun["status"]): ScheduledRun => ({ status, waitingFor: null }) as ScheduledRun;
const lists = <T>(entries: Array<[string, ProjectList<T>]>) => new Map(entries);

describe("sidebar counts", () => {
  it("Scheduled counts every project's tasks that have a next run", () => {
    expect(
      scheduledCount(
        lists([
          ["p1", { items: [task({ nextRunAt: 1 }), task({ nextRunAt: null }), task({ nextRunAt: 2 })], error: null }],
          ["p2", { items: [task({ nextRunAt: 3 })], error: null }],
          ["p3", { items: null, error: null }],
          ["p4", { items: null, error: "Could not load scheduled tasks." }],
        ]),
      ),
    ).toBe(3);
  });
  it("From terminal counts every project's sessions found", () => {
    const s = {} as OutsideSession;
    expect(outsideCount(lists([["p1", { items: [s, s], error: null }], ["p2", { items: [s], error: null }], ["p3", { items: null, error: "x" }]]))).toBe(3);
    expect(outsideCount(new Map())).toBe(0);
  });
});

describe("Scheduled panel rows", () => {
  it("badges the last result in one word and a status tone", () => {
    expect([runStatusWord(run("done")), runStatusTone(run("done"))]).toEqual(["Done", "success"]);
    expect([runStatusWord(run("failed")), runStatusTone(run("failed"))]).toEqual(["Failed", "danger"]);
    expect([runStatusWord(run("running")), runStatusTone(run("running"))]).toEqual(["Running", "running"]);
    expect([runStatusWord(run("waiting")), runStatusTone(run("waiting"))]).toEqual(["Waiting", "warning"]);
    expect([runStatusWord(run("skipped-cap")), runStatusTone(run("skipped-cap"))]).toEqual(["Skipped", "neutral"]);
    expect([runStatusWord(run("missed")), runStatusTone(run("missed"))]).toEqual(["Missed", "neutral"]);
  });
  it("says the schedule in words, then the next run", () => {
    const now = 1_000_000;
    expect(whenLine(task({ nextRunAt: now + 5 * 60_000 }), now)).toBe("Every day at 09:00 · next in 5 min");
    expect(whenLine(task({ enabled: false }), now)).toBe("Every day at 09:00 · off");
    expect(
      whenLine(
        task({
          words: "Manual",
          nextRunAt: now + 10 * 60_000,
          loop: { threadId: "t1", mode: "self-paced", expiresAt: now + 86_400_000, runs: 3, reason: null, endedReason: null },
        }),
        now,
      ),
    ).toBe("Self-paced · 3 runs · next in 10 min");
    expect(
      whenLine(
        task({
          words: "Every 10 minutes",
          enabled: false,
          nextRunAt: null,
          loop: { threadId: "t1", mode: "interval", expiresAt: now + 86_400_000, runs: 1, reason: null, endedReason: "done" },
        }),
        now,
      ),
    ).toBe("Every 10 minutes · 1 run · ended (done)");
  });
});

describe("dock params", () => {
  it("decodes the Scheduled and From terminal singletons", () => {
    expect(decodeDockPanelParams({ kind: "scheduled" })).toEqual({ kind: "scheduled" });
    expect(decodeDockPanelParams({ kind: "from-terminal" })).toEqual({ kind: "from-terminal" });
  });
});
