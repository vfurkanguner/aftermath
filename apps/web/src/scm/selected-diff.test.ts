import { expect, test } from "vite-plus/test";
import { diffOfSelected } from "./selected-diff";

/** Commit 1cc2883f: the panel shows and acts on a diff only while the row it was read for is selected. */

const changes = { path: "src/app.ts", side: "unstaged" } as const;
const staged = { path: "src/app.ts", side: "staged" } as const;

test("a diff read for the selected row is shown", () => {
  expect(diffOfSelected({ for: changes, result: "working-tree patch" }, { ...changes })).toBe("working-tree patch");
});

test("the working-tree diff is not shown for the same file's Staged row while its diff loads", () => {
  expect(diffOfSelected({ for: changes, result: "working-tree patch" }, staged)).toBeNull();
});

test("another file's diff is not shown", () => {
  expect(diffOfSelected({ for: changes, result: "working-tree patch" }, { path: "src/other.ts", side: "unstaged" })).toBeNull();
});

test("nothing loaded or nothing selected shows no diff", () => {
  expect(diffOfSelected(null, changes)).toBeNull();
  expect(diffOfSelected({ for: changes, result: "working-tree patch" }, null)).toBeNull();
});
