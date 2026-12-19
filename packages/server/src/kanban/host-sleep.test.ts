import type { TestReport } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { HARNESS_REASON_COPY } from "./harness-failures.js";
import { HOST_SLEEP_MIN_MS, hostSleepCopy, sleptMs, withHostSleep } from "./host-sleep.js";
import { suiteSettleColumn } from "./pipeline.js";
import { type SuiteOutcome, suiteStopOf } from "./test-run.js";

/*
 * AFT-605 (broworks BRO-21): the Mac suspended during a Test run; on wake its tests timed out and
 * the card got "Tests failed" and a fix round. A run that did not pass while the host slept is the
 * harness's `host-sleep` stop: the card stays in Test (no round) and is tested again.
 */

const report = { passed: 3, failed: 1, failures: [{ name: "spec › timed out", message: "Timeout 30000ms exceeded" }] } as unknown as TestReport;
const failed: SuiteOutcome = { kind: "failed", report };

describe("sleptMs: wall time the monotonic clock did not count", () => {
  test("a run the host slept through", () => {
    // 40 min on the wall clock, 10 min awake.
    expect(sleptMs({ wall: 0, mono: 0 }, { wall: 40 * 60_000, mono: 10 * 60_000 })).toBe(30 * 60_000);
  });
  test("an awake run (and a clock stepped back) is no sleep", () => {
    expect(sleptMs({ wall: 0, mono: 0 }, { wall: 600_000, mono: 600_000 })).toBe(0);
    expect(sleptMs({ wall: 0, mono: 0 }, { wall: 500_000, mono: 600_000 })).toBe(0);
  });
});

describe("withHostSleep", () => {
  test("a failed run the host slept through is the harness's host-sleep stop, never Tests failed", () => {
    const out = withHostSleep(failed, 30 * 60_000);
    expect(out.kind).toBe("incomplete");
    expect(suiteStopOf(out)).toBe("host-sleep");
    // Its report is kept, marked; the card stays in Test (no fix round).
    expect(out.kind === "incomplete" ? out.report.incomplete : null).toBe("host-sleep");
    expect(out.kind === "incomplete" ? out.message : "").toBe(hostSleepCopy(30 * 60_000));
    expect(suiteSettleColumn({ outcome: out.kind, gateStop: false, productFinding: null })).toBe("test");
  });

  test("an errored run the host slept through is the host-sleep stop too", () => {
    const out = withHostSleep({ kind: "error", message: "exit 1" }, HOST_SLEEP_MIN_MS);
    expect(out).toEqual({ kind: "error", message: hostSleepCopy(HOST_SLEEP_MIN_MS), stop: "host-sleep" });
  });

  test("a pass stands, and a short nap changes nothing", () => {
    const passed: SuiteOutcome = { kind: "passed", report };
    expect(withHostSleep(passed, 30 * 60_000)).toBe(passed);
    expect(withHostSleep(failed, HOST_SLEEP_MIN_MS - 1)).toBe(failed);
  });

  test("the harness reason reads as the host's", () => {
    expect(HARNESS_REASON_COPY["host-sleep"]).toBe("the computer slept during the test run");
    expect(hostSleepCopy(30 * 60_000)).toBe("The computer slept for 30 min during the test run, so its result does not count: it runs again.");
  });
});
