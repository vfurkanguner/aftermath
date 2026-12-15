import { FLAKY_REPEAT_DEFAULT, FLAKY_REPEAT_MAX, FLAKY_REPEAT_MIN } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { parseFlakyRepeat } from "./e2e-config.js";
import { suiteInstructions } from "./test-run.js";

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
});
