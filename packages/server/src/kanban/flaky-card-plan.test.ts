import { FLAKY_REPEAT_DEFAULT, FLAKY_REPEAT_MAX, FLAKY_REPEAT_MIN } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { parseFlakyRepeat } from "./e2e-config.js";
import { reportRepeated, suiteInstructions } from "./test-run.js";

/*
 * Harness 2026-12-15: a "Flaky: <spec › test>" card's Test stage planned thousands of tests (the
 * review's "repeat 5×" applied to its whole run) and always ran out of its time budget. Now its
 * own test is repeated alone, N times (the project's setting, default 20), with no retry, and the
 * specs its change affects run once: the review's repeat never multiplies the selection there.
 */

const FLAKY = "phase-13-goals-ui.spec.ts › goals-ui-new-goal-add-card-and-drawer";

describe("a flaky test's card: what the suite is told", () => {
  test("its test repeated N times alone; the review's repeat never multiplies the selection", () => {
    const review = [{ spec: "e2e/phase-13-goals-ui.spec.ts", repeat: 5, note: "run it 5 times" }];
    expect(suiteInstructions(review, { tests: [FLAKY], each: 20 })).toEqual({
      specs: ["e2e/phase-13-goals-ui.spec.ts"],
      repeatEach: 1,
      repeatTests: [FLAKY],
      repeatTestsEach: 20,
    });
    // No review instruction at all: still told its test and the repeat.
    expect(suiteInstructions([], { tests: [FLAKY, FLAKY], each: 20 })).toEqual({ specs: [], repeatEach: 1, repeatTests: [FLAKY], repeatTestsEach: 20 });
  });

  test("any other card: as before (the review's specs and repeat)", () => {
    const review = [{ spec: "e2e/a.spec.ts", repeat: 3 }];
    expect(suiteInstructions(review)).toEqual({ specs: ["e2e/a.spec.ts"], repeatEach: 3 });
    expect(suiteInstructions(review, { tests: [], each: 20 })).toEqual({ specs: ["e2e/a.spec.ts"], repeatEach: 3 });
    expect(suiteInstructions([])).toBeNull();
  });

  test("the repeat count is the project's setting, 20 by default, clamped", () => {
    expect(FLAKY_REPEAT_DEFAULT).toBe(20);
    expect(parseFlakyRepeat("")).toBe(20);
    expect(parseFlakyRepeat("nope")).toBe(20);
    expect(parseFlakyRepeat("50")).toBe(50);
    expect(parseFlakyRepeat("1")).toBe(FLAKY_REPEAT_MIN);
    expect(parseFlakyRepeat("100000")).toBe(FLAKY_REPEAT_MAX);
  });

  test("the report counts the flaky test's own runs and first-attempt passes, never the run's other tests", () => {
    const result = (file: string, title: string, status: "passed" | "failed" | "flaky", attempts = 1) => ({
      file,
      titlePath: ["describe", title],
      status,
      attempts: Array.from({ length: attempts }, () => ({})),
    });
    const doc = {
      schemaVersion: "report-1",
      run: {
        durationMs: 1,
        summary: { selected: 30, passed: 28, failed: 1, flaky: 1 },
        results: [
          ...Array.from({ length: 25 }, (_, i) => result("e2e/other.spec.ts", `other ${i}`, "passed")),
          ...Array.from({ length: 3 }, () => result("e2e/phase-13-goals-ui.spec.ts", "goals-ui-new-goal-add-card-and-drawer", "passed")),
          result("phase-13-goals-ui.spec.ts", "goals-ui-new-goal-add-card-and-drawer", "failed"),
          result("phase-13-goals-ui.spec.ts", "goals-ui-new-goal-add-card-and-drawer", "flaky", 2),
        ],
      },
    } as unknown as Parameters<typeof reportRepeated>[0];
    expect(reportRepeated(doc, [FLAKY, "phase-9-cli.spec.ts › renamed"])).toEqual([
      { name: FLAKY, runs: 5, passed: 3 },
      { name: "phase-9-cli.spec.ts › renamed", runs: 0, passed: 0 },
    ]);
  });
});
