import { describe, expect, test } from "vite-plus/test";
import {
  checkDependsOn,
  cycleMessage,
  DEPENDS_ON_MAX,
  findCycle,
  parseDependsOn,
  sameIds,
} from "./dependencies.js";

describe("sameIds", () => {
  test("the same ids in another order are the same list", () => {
    expect(sameIds(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameIds([], [])).toBe(true);
  });

  test("a different, longer or shorter list is not", () => {
    expect(sameIds(["a"], ["b"])).toBe(false);
    expect(sameIds(["a"], ["a", "b"])).toBe(false);
    expect(sameIds(["a", "b"], [])).toBe(false);
  });
});

describe("parseDependsOn", () => {
  test("splits on commas and spaces, trims and drops repeats", () => {
    expect(parseDependsOn("a, b")).toEqual(["a", "b"]);
    expect(parseDependsOn(" a ,b  c,a ")).toEqual(["a", "b", "c"]);
  });

  test("an empty string clears the list", () => {
    expect(parseDependsOn("")).toEqual([]);
    expect(parseDependsOn("  , ")).toEqual([]);
  });

  test("more than the maximum is an error string", () => {
    const ids = Array.from({ length: DEPENDS_ON_MAX + 1 }, (_, i) => `c${i}`).join(",");
    expect(DEPENDS_ON_MAX).toBe(10);
    expect(typeof parseDependsOn(ids)).toBe("string");
    expect(
      parseDependsOn(Array.from({ length: DEPENDS_ON_MAX }, (_, i) => `c${i}`).join(",")),
    ).toHaveLength(10);
  });
});

describe("findCycle", () => {
  test("A → B → A", () => {
    const graph = new Map([["B", ["A"]]]);
    expect(findCycle(graph, "A", ["B"])).toEqual(["A", "B", "A"]);
  });

  test("A → B → C → A", () => {
    const graph = new Map([
      ["B", ["C"]],
      ["C", ["A"]],
    ]);
    expect(findCycle(graph, "A", ["B"])).toEqual(["A", "B", "C", "A"]);
  });

  test("a DAG has no cycle", () => {
    const graph = new Map([
      ["B", ["D"]],
      ["C", ["D"]],
      ["D", []],
    ]);
    expect(findCycle(graph, "A", ["B", "C"])).toBeNull();
  });

  test("the card's own old dependencies are replaced by `next`", () => {
    const graph = new Map([
      ["A", ["B"]],
      ["B", []],
    ]);
    // B depending on A is fine once A no longer depends on B.
    expect(findCycle(new Map([...graph, ["B", ["A"]]]), "A", [])).toBeNull();
  });

  test("a card depending on itself is refused", () => {
    expect(findCycle(new Map(), "A", ["A"])).toEqual(["A", "A"]);
  });

  test("an existing loop elsewhere does not hang it", () => {
    const graph = new Map([
      ["X", ["Y"]],
      ["Y", ["X"]],
    ]);
    expect(findCycle(graph, "A", ["X"])).toBeNull();
  });
});

describe("checkDependsOn", () => {
  const cards = [
    { id: "A", title: "Alpha", dependsOn: [] },
    { id: "B", title: "Beta", dependsOn: ["A"] },
    { id: "C", title: "Gamma", dependsOn: [] },
  ];

  test("ids on the same board, no loop: null", () => {
    expect(checkDependsOn({ cardId: "C", ids: ["A", "B"], cards })).toBeNull();
  });

  test("an id not on the board is refused", () => {
    expect(checkDependsOn({ cardId: "C", ids: ["nope"], cards })).toMatch(/nope/);
  });

  test("a loop names the cards by title", () => {
    expect(checkDependsOn({ cardId: "A", ids: ["B"], cards })).toBe(
      cycleMessage(["Alpha", "Beta", "Alpha"]),
    );
    expect(cycleMessage(["Alpha", "Beta", "Alpha"])).toBe(
      "that would make a dependency loop: Alpha → Beta → Alpha",
    );
  });

  test("self is refused", () => {
    expect(checkDependsOn({ cardId: "A", ids: ["A"], cards })).toBe(
      cycleMessage(["Alpha", "Alpha"]),
    );
  });

  test("a new card (not on the board yet) can depend on any card", () => {
    expect(checkDependsOn({ cardId: null, ids: ["A", "B"], cards })).toBeNull();
  });
});
