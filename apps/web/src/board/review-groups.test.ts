import type { ReviewFinding } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { bySeverity, groupBySeverity, previousRows, previousTally, reviewRound, severityTally } from "./review-groups";

/* UI 5: the drawer's Review tab groups a verdict's findings by severity. */

const f = (severity: ReviewFinding["severity"], text: string): ReviewFinding => ({ severity, text });

describe("groupBySeverity", () => {
  test("most severe first, each group in the reviewer's order, numbered as the reviewer did", () => {
    const groups = groupBySeverity([f("nit", "a"), f("blocker", "b"), f("nit", "c"), f("major", "d")], ["new", "not-fixed", "new", "new"]);
    expect(groups.map((g) => g.severity)).toEqual(["blocker", "major", "nit"]);
    expect(groups[0]!.items).toMatchObject([{ n: 2, round: "not-fixed", finding: { text: "b" } }]);
    expect(groups[2]!.items.map((x) => [x.n, x.finding.text])).toEqual([
      [1, "a"],
      [3, "c"],
    ]);
  });

  test("an empty or short rounds array reads every finding as new", () => {
    expect(groupBySeverity([f("minor", "x")], [])[0]!.items[0]!.round).toBe("new");
    expect(groupBySeverity([f("minor", "x"), f("minor", "y")], ["not-fixed"])[0]!.items.map((x) => x.round)).toEqual(["not-fixed", "new"]);
  });

  test("no findings: no groups", () => {
    expect(groupBySeverity([], [])).toEqual([]);
  });
});

describe("UI v2 Review tab", () => {
  test("bySeverity: one list, most severe first, reviewer's numbers kept", () => {
    expect(bySeverity([f("nit", "a"), f("major", "b"), f("nit", "c")], []).map((x) => [x.n, x.finding.text])).toEqual([
      [2, "b"],
      [1, "a"],
      [3, "c"],
    ]);
  });

  test("severityTally counts each severity present, most severe first", () => {
    expect(severityTally([f("nit", "a"), f("major", "b"), f("minor", "c")])).toBe("1 major · 1 minor · 1 nit");
    expect(severityTally([f("blocker", "a"), f("blocker", "b")])).toBe("2 blocker");
    expect(severityTally([])).toBe("");
  });

  test("reviewRound: a changes verdict is the round it spent, anything else the next one, within max", () => {
    expect(reviewRound("approve", 0, 3)).toBe(1);
    expect(reviewRound("changes", 1, 3)).toBe(1);
    expect(reviewRound(null, 1, 3)).toBe(2);
    expect(reviewRound("approve", 1, 3)).toBe(2);
    expect(reviewRound("changes", 3, 3)).toBe(3);
    expect(reviewRound(null, 3, 3)).toBe(3);
    expect(reviewRound("changes", 0, 3)).toBe(1);
    expect(reviewRound("changes", 5, 2)).toBe(2);
  });

  test("previousRows names each check's finding by its 1-based number, null when unknown", () => {
    const rows = previousRows(
      [
        { finding: 2, status: "fixed" },
        { finding: 3, status: "not-fixed" },
      ],
      [f("major", "one"), f("minor", "two")],
    );
    expect(rows.map((r) => r.finding?.text ?? null)).toEqual(["two", null]);
    expect(previousRows([{ finding: 1, status: "fixed" }], undefined)[0]!.finding).toBeNull();
  });

  test("previousTally", () => {
    expect(previousTally([{ finding: 1, status: "fixed" }, { finding: 2, status: "fixed" }])).toBe("2 fixed");
    expect(previousTally([{ finding: 1, status: "not-fixed" }, { finding: 2, status: "fixed" }, { finding: 3, status: "no-longer-applies" }])).toBe(
      "1 fixed · 1 not fixed · 1 no longer applies",
    );
  });
});
