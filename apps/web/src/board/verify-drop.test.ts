import { type BoardColumnDef, defaultBoardColumns } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { isOtherReviewColumn, placeInVerify, verifyIsUnified } from "./verify-drop";

const security: BoardColumnDef = { id: "security", name: "Security", countsAs: "review" };
const separateTest: BoardColumnDef = { id: "test", name: "Test", countsAs: "test" };
const withAfterVerify = (extra: BoardColumnDef): BoardColumnDef[] => {
  const cols = [...defaultBoardColumns()];
  cols.splice(cols.findIndex((c) => c.id === "review") + 1, 0, extra);
  return cols;
};

describe("placeInVerify: a drag never moves a card between review and test", () => {
  test("a card from another column enters at review, also when dropped on a test card", () => {
    expect(placeInVerify({ column: "test", index: 0 }, "in_progress", 2)).toEqual({ column: "review", index: 2 });
    expect(placeInVerify({ column: "test", index: 3 }, "todo", 0)).toEqual({ column: "review", index: 0 });
    expect(placeInVerify({ column: "review", index: 1 }, "todo", 2)).toEqual({ column: "review", index: 1 });
  });
  test("a review card stays in review, a test card in test", () => {
    expect(placeInVerify({ column: "test", index: 1 }, "review", 4)).toEqual({ column: "review", index: 4 });
    expect(placeInVerify({ column: "review", index: 2 }, "test", 4)).toEqual({ column: "test", index: 0 });
    expect(placeInVerify({ column: "test", index: 2 }, "test", 4)).toEqual({ column: "test", index: 2 });
  });
  test("other columns are left alone", () => {
    expect(placeInVerify({ column: "merge", index: 1 }, "test", 4)).toEqual({ column: "merge", index: 1 });
  });
});

test("Verify is unified without a Test column, and always when grouped by goal", () => {
  expect(verifyIsUnified(null, false)).toBe(true);
  expect(verifyIsUnified(withAfterVerify(security), false)).toBe(true);
  expect(verifyIsUnified(withAfterVerify(separateTest), false)).toBe(false);
  expect(verifyIsUnified(withAfterVerify(separateTest), true)).toBe(true);
});

test("only the Review columns after the first are other review columns", () => {
  const cols = withAfterVerify(security);
  expect(isOtherReviewColumn(cols, security)).toBe(true);
  expect(isOtherReviewColumn(cols, cols.find((c) => c.id === "review"))).toBe(false);
  expect(isOtherReviewColumn(cols, cols.find((c) => c.id === "merge"))).toBe(false);
  expect(isOtherReviewColumn(null, undefined)).toBe(false);
});
