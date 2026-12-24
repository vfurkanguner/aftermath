import { expect, test } from "vite-plus/test";
import { changedLinesOf } from "./changed-lines";

const patch = (hunks: string) => `diff --git a/f b/f\n--- a/f\n+++ b/f\n${hunks}`;

test("a rewritten line is modified, the lines after it that are new are added", () => {
  expect(changedLinesOf(patch("@@ -1,3 +1,4 @@\n a\n-b\n+B\n+new\n c\n"))).toEqual([
    { line: 2, change: "modified" },
    { line: 3, change: "added" },
  ]);
});

test("a removal alone marks the line that took its place, also at the start and in an emptied file", () => {
  expect(changedLinesOf(patch("@@ -4,3 +4,2 @@\n a\n-b\n c\n"))).toEqual([{ line: 5, change: "deleted" }]);
  expect(changedLinesOf(patch("@@ -1,2 +0,0 @@\n-a\n-b\n"))).toEqual([{ line: 1, change: "deleted" }]);
});

test("every hunk counts, and lines that look like headers inside one are text", () => {
  expect(changedLinesOf(patch("@@ -1 +1 @@\n--- old\n+++ new\n\\ No newline at end of file\n@@ -9,0 +10,1 @@\n+x\n"))).toEqual([
    { line: 1, change: "modified" },
    { line: 10, change: "added" },
  ]);
  expect(changedLinesOf("")).toEqual([]);
});

