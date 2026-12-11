import type { ScmEntry } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { badgeLabel, badgeText, baseText, DISCARD_CONFIRM_TEXT, emptyText, firstChangedLine, inStatus, writesOf } from "./changes-view";

const patch = (hunk: string) => `diff --git a/f b/f\n--- a/f\n+++ b/f\n${hunk}`;

test("firstChangedLine: the first added line, after context", () => {
  expect(firstChangedLine(patch("@@ -1,3 +1,4 @@\n a\n b\n+x\n c\n"))).toBe(3);
});

test("firstChangedLine: a removal goes where the removed lines were", () => {
  expect(firstChangedLine(patch("@@ -4,3 +4,2 @@\n a\n-b\n c\n"))).toBe(5);
  expect(firstChangedLine(patch("@@ -1,2 +0,0 @@\n-a\n-b\n"))).toBe(1);
});

test("firstChangedLine: a modification goes to its new line", () => {
  expect(firstChangedLine(patch("@@ -10,1 +10,1 @@\n-old\n+new\n"))).toBe(10);
});

test("firstChangedLine: no patch or no hunk is null", () => {
  expect(firstChangedLine(null)).toBeNull();
  expect(firstChangedLine("diff --git a/f b/f\nold mode 100644\nnew mode 100755\n")).toBeNull();
});

const entry = (over: Partial<ScmEntry>): ScmEntry => ({ path: "a.ts", x: ".", y: "M", kind: "ordinary", submodule: false, ...over });

test("writesOf: unstaged and untracked changes can be staged and discarded", () => {
  expect(writesOf([entry({})], "a.ts")).toEqual({ stage: true, discard: true });
  expect(writesOf([entry({ kind: "untracked", x: "?", y: "?" })], "a.ts")).toEqual({ stage: true, discard: true });
});

test("writesOf: staged-only, committed-only, conflicted and submodule files get neither", () => {
  expect(writesOf([entry({ x: "M", y: "." })], "a.ts")).toEqual({ stage: false, discard: false });
  expect(writesOf([], "a.ts")).toEqual({ stage: false, discard: false });
  expect(writesOf([entry({ kind: "unmerged", x: "U", y: "U" })], "a.ts")).toEqual({ stage: false, discard: false });
  expect(writesOf([entry({ submodule: true })], "a.ts")).toEqual({ stage: false, discard: false });
});

test("baseText and emptyText", () => {
  expect(baseText({ kind: "head", sha: "0123456789abcdef" })).toBe("vs HEAD @0123456");
  expect(baseText({ kind: "head", sha: null })).toBe("no commits yet");
  expect(baseText({ kind: "branch-point", branch: "b", baseRef: "main", sha: "fedcba9876543210" })).toBe("vs main @fedcba9");
  expect(baseText({ kind: "branch-point", branch: "b", baseRef: null, sha: "fedcba9876543210" })).toBe("vs fedcba9");
  expect(emptyText("head", true)).toMatch(/uncommitted/);
  expect(emptyText("default", false)).toMatch(/uncommitted/);
  expect(emptyText("default", true)).toMatch(/branch/);
});

test("badgeText", () => {
  expect(badgeText(0)).toBeNull();
  expect(badgeText(7)).toBe("7");
  expect(badgeText(250)).toBe("99+");
});

test("badgeLabel says which base the badge counts", () => {
  expect(badgeLabel(3, true, false)).toBe("3 files changed on this branch");
  expect(badgeLabel(1, false, false)).toBe("1 file uncommitted");
  expect(badgeLabel(2, false, true)).toBe("2 files uncommitted (out of date)");
});

test("inStatus: Source Control lists only uncommitted paths", () => {
  const entries = [{ path: "src/a.ts" }] as unknown as ScmEntry[];
  expect(inStatus(entries, "src/a.ts")).toBe(true);
  expect(inStatus(entries, "src/committed.ts")).toBe(false);
});

test("the Discard confirm points at Source Control for the undo", () => {
  expect(DISCARD_CONFIRM_TEXT).toContain("Source Control");
});
