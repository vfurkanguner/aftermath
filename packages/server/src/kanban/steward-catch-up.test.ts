import { describe, expect, test } from "vite-plus/test";
import { savedUncommittedLine } from "../git/card-sync.js";
import { deriveCardMetrics, type MetricsInput } from "./metrics.js";
import {
  ROUNDS_CATCH_UP_RETRY_LINE,
  roundsWentOnMain,
  stewardStallOf,
  TEST_CATCH_UP_TRIES,
  testCatchUpLine,
  testCatchUpStep,
  testCatchUpTries,
} from "./pipeline.js";

/**
 * 2026-12-12 (card "Steward: main conflicts and catching up with main never cost a round or stop
 * a card"): the pure rules of catching up with main.
 */

const behind = { main: "main", mainSha: "d".repeat(40) };

describe("a Test run that failed on an old main", () => {
  test("its branch lacks main's newest commit: tested again on main, no round", () => {
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: true, behind, tried: false, tries: 0 })).toBe(true);
  });
  test("its branch has main: the failure is the card's (a fix round)", () => {
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: true, behind: null, tried: false, tries: 0 })).toBe(false);
  });
  test("once per main commit: a second failure on the same main is the card's", () => {
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: true, behind, tried: true, tries: 0 })).toBe(false);
  });
  test("the pipeline off, or no update from main before a run: as before", () => {
    expect(testCatchUpStep({ autoPipeline: false, updateFromMain: true, behind, tried: false, tries: 0 })).toBe(false);
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: false, behind, tried: false, tries: 0 })).toBe(false);
  });
  test("at most TEST_CATCH_UP_TRIES catch-ups in a row: main moving on every run never hides the card's bug", () => {
    const catchUp = (sha: string) => ({ text: testCatchUpLine("main", sha.repeat(40)) });
    const two = [catchUp("1"), catchUp("2")];
    expect(testCatchUpTries(two)).toBe(TEST_CATCH_UP_TRIES);
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: true, behind, tried: false, tries: testCatchUpTries(two) })).toBe(false);
    // A fix round in between, or the owner acting, starts a fresh count.
    expect(testCatchUpTries([...two, { text: "Tests failed → fix run 1/3" }])).toBe(0);
    expect(testCatchUpTries([...two, { text: "Moved to Test by the owner" }, catchUp("3")])).toBe(1);
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: true, behind, tried: false, tries: 1 })).toBe(true);
  });
  test("the line names main's commit (the once-per-commit marker)", () => {
    expect(testCatchUpLine("main", behind.mainSha)).toBe(
      "Tests failed on an old main; main is now ddddddd → updating from main and testing again, no round spent",
    );
  });
});

describe("rounds that went only on catching up with main", () => {
  const conflicts = [1, 2, 3].map((r) => ({ text: `Merge conflict → fix run ${r}/3` }));
  test("all main conflicts: given back once", () => {
    expect(roundsWentOnMain(conflicts, 3)).toBe(true);
    expect(roundsWentOnMain([...conflicts, { text: ROUNDS_CATCH_UP_RETRY_LINE }], 3)).toBe(false);
  });
  test("one of the card's own failures among the last rounds: no", () => {
    expect(roundsWentOnMain([...conflicts.slice(0, 2), { text: "Tests failed → fix run 3/3" }], 3)).toBe(false);
    expect(roundsWentOnMain([{ text: "Merge check failed → fix run 1/1" }], 1)).toBe(false);
  });
  test("only the rounds since the owner last acted count, and the retry is fresh after the owner acts", () => {
    const before = [{ text: "Tests failed → fix run 1/3" }, { text: ROUNDS_CATCH_UP_RETRY_LINE }];
    const owner = { text: "Moved to In progress by Claude for the owner (thread “x”); automatic rounds reset" };
    expect(roundsWentOnMain([...before, owner, ...conflicts], 3)).toBe(true);
  });
  test("no round lines at all: no", () => {
    expect(roundsWentOnMain([{ text: "Review started" }], 3)).toBe(false);
  });
});

describe("Metrics: each automatic action is a stall the owner never acted on", () => {
  test("the lines name their reasons", () => {
    expect(stewardStallOf(testCatchUpLine("main", behind.mainSha))).toBe("main-catch-up");
    expect(stewardStallOf(ROUNDS_CATCH_UP_RETRY_LINE)).toBe("rounds-catch-up");
    expect(stewardStallOf(savedUncommittedLine("e".repeat(40), 3))).toBe("uncommitted-saved");
    expect(stewardStallOf("Review started")).toBeNull();
  });

  test("deriveCardMetrics lists them, cleared, owner acted: no", () => {
    const at = "2026-12-12T10:00:00.000Z";
    const input: MetricsInput = {
      card: { id: "c", title: "t", column: "test", createdAt: "2026-12-12T09:00:00.000Z", mergeState: null },
      transitions: [],
      runs: [],
      ownerLines: [],
      stewardLines: [
        { at, text: savedUncommittedLine("e".repeat(40), 1) },
        { at: "2026-12-12T10:05:00.000Z", text: testCatchUpLine("main", behind.mainSha) },
        { at: "2026-12-12T10:06:00.000Z", text: "not a steward line" },
      ],
    };
    const stalls = deriveCardMetrics(input, Date.parse("2026-12-12T11:00:00.000Z")).stalls;
    expect(stalls.map((s) => s.reason)).toEqual(["uncommitted-saved", "main-catch-up"]);
    for (const s of stalls) expect(s).toMatchObject({ clearedAt: s.startedAt, durationMs: 0, ownerActed: false });
  });
});
