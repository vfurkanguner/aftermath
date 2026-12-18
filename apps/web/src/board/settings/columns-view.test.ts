import { BOARD_COLUMN_ACTIONS } from "@aftermath/contracts";
import { describe, expect, it, test } from "vite-plus/test";
import { ACTION_COPY, COLUMNS_INVALID_COPY, moveColumn, newColumnId, reorderRange } from "./columns-view";

describe("newColumnId", () => {
  it("slugs the name", () => {
    expect(newColumnId("Security review", [])).toBe("security-review");
    expect(newColumnId("  Ünïcode — QA!  ", [])).toBe("unicode-qa");
  });
  it("never takes a used or built-in id", () => {
    expect(newColumnId("Security review", ["security-review"])).toBe("security-review-2");
    expect(newColumnId("Review", [])).toBe("review-2");
    expect(newColumnId("!!!", [])).toBe("column");
  });
});

describe("copy", () => {
  it("names every action", () => {
    for (const a of BOARD_COLUMN_ACTIONS) expect(ACTION_COPY[a].label).not.toBe("");
  });
  it("explains every refusal of boardColumnsInvalid", () => {
    for (const reason of ["count", "id", "duplicate-id", "name", "order", "builtin-id", "action", "wip", "prompt", "agent", "missing-stage", "next-step"]) {
      expect(COLUMNS_INVALID_COPY[reason], reason).toBeTruthy();
    }
  });
});

describe("P8a column reorder", () => {
  const cols = [
    { id: "backlog", countsAs: "backlog" },
    { id: "todo", countsAs: "todo" },
    { id: "in_progress", countsAs: "in_progress" },
    { id: "review", countsAs: "review" },
    { id: "security", countsAs: "review" },
    { id: "qa", countsAs: "review" },
    { id: "test", countsAs: "test" },
  ];
  test("a column moves only among its own stage's columns", () => {
    expect(reorderRange(cols, 4)).toEqual([3, 5]);
    expect(reorderRange(cols, 1)).toEqual([1, 1]);
    expect(moveColumn(cols, 5, 3)?.map((c) => c.id)).toEqual(["backlog", "todo", "in_progress", "qa", "review", "security", "test"]);
    expect(moveColumn(cols, 3, 5)?.map((c) => c.id).slice(3, 6)).toEqual(["security", "qa", "review"]);
  });
  test("out of its stage, or onto itself, is no move", () => {
    expect(moveColumn(cols, 4, 2)).toBeNull();
    expect(moveColumn(cols, 4, 6)).toBeNull();
    expect(moveColumn(cols, 4, 4)).toBeNull();
  });
});
