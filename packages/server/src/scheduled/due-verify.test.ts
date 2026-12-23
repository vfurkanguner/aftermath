import { SCHEDULE_MAX_LATENESS_MS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { type DueTask, planDue } from "./due.js";

const HOUR = 3_600_000;
const slot = Date.UTC(2026, 11, 22, 0, 0, 0); // 03:00 in Istanbul
const task = (extra: Partial<DueTask> = {}): DueTask => ({
  trigger: "cron",
  cron: "0 3 * * *",
  runAt: null,
  timezone: "Europe/Istanbul",
  enabled: true,
  nextRunAt: slot,
  dailyCap: 1,
  ...extra,
});

describe("the nightly on main always catches up (harness 2026-12-23)", () => {
  // 12-22: the Mac was off from 03:00 until 15:46; the slot was over 12 h late and only recorded as missed.
  const wokeAt = slot + SCHEDULE_MAX_LATENESS_MS + HOUR;

  it("an ordinary task's slot later than the limit is missed", () => {
    const plan = planDue(task(), wokeAt, { active: false, startedLastDay: 0 });
    expect(plan?.rows.at(-1)?.status).toBe("missed");
  });

  it("the verification task's newest slot runs as a catch-up however late", () => {
    const plan = planDue(task({ alwaysCatchUp: true }), wokeAt, { active: false, startedLastDay: 0 });
    expect(plan?.rows.at(-1)).toEqual({ scheduledFor: slot, trigger: "catch-up", status: "claimed" });
  });

  it("the daily cap never skips it, but a run still going does", () => {
    const capped = planDue(task({ alwaysCatchUp: true }), slot + 60_000, { active: false, startedLastDay: 5 });
    expect(capped?.rows.at(-1)?.status).toBe("claimed");
    expect(planDue(task(), slot + 60_000, { active: false, startedLastDay: 5 })?.rows.at(-1)?.status).toBe("skipped-cap");
    const busy = planDue(task({ alwaysCatchUp: true }), slot + 60_000, { active: true, startedLastDay: 0 });
    expect(busy?.rows.at(-1)?.status).toBe("skipped-overlap");
  });
});
