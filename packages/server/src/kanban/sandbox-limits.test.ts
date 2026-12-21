import { expect, test } from "vite-plus/test";
import { DEFAULT_PRESETS } from "./presets.js";
import { PROBLEM_POLICY } from "./prompt.js";

/*
 * AFT-542 (Harness, 2026-12-16): two cards reported the sandbox's by-design limits as problems. A
 * review run tried the iPhone app's simulator build (CoreSimulator is out of the sandbox's reach),
 * and a card looked for the server log and the board's database in the app's data dir (read
 * denied: it holds credentials). Both runs must be told these are by design, and where to go.
 */

/** The review run's fixed instructions carry it (a review gets no owner-editable sandbox text). */
const review = PROBLEM_POLICY;

test("a review run is told the sandbox's by-design limits, the simulator build included", () => {
  expect(review).toContain("/bin/ps");
  expect(review).toContain("Simulator");
  expect(review).toContain("xcodebuild");
  expect(review).toContain("the Test stage");
});

test("an implement run is told the simulator build is by design and goes through board_run_e2e", () => {
  expect(DEFAULT_PRESETS.implement).toContain("Simulator");
  expect(DEFAULT_PRESETS.implement).toContain("xcodebuild");
  expect(DEFAULT_PRESETS.implement).toContain("board_run_e2e");
});

test("both runs are told the data dir is unreadable by design and where the server log is", () => {
  for (const text of [review, DEFAULT_PRESETS.implement]) {
    expect(text).toContain("~/Library/Application Support/Aftermath");
    expect(text).toContain("~/Library/Logs/Aftermath/server.log");
  }
  // AFT-543: implement runs may have board_slots/board_card_status when enabled; review runs do not.
  expect(DEFAULT_PRESETS.implement).toContain("board_slots");
  expect(DEFAULT_PRESETS.implement).toContain("when available");
  expect(review).not.toContain("board_slots");
  expect(review).not.toContain("board_card_status");
  expect(review).toContain("board's state is not available to a review");
});

/*
 * AFT-597: a card could not reach Docker (docker.sock) and reported it as a sandbox problem. Both
 * runs are told it is by design and that Docker work runs in the Test stage.
 */
test("both runs are told docker.sock stays outside the sandbox and runs in the Test stage", () => {
  for (const text of [review, DEFAULT_PRESETS.implement]) {
    expect(text).toContain("docker.sock");
    expect(text).toMatch(/containerised tests run in the Test stage/);
  }
});
