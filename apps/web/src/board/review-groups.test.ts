import type { ReviewFinding } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { groupBySeverity } from "./review-groups";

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
