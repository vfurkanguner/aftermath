import type { ScmEntry } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { badgeLabel, badgeText, baseText, canDiscard, discardConfirmText, emptyText, firstChangedLine, inStatus } from "./changes-view";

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

test("canDiscard: any change but a conflict and a submodule", () => {
  expect(canDiscard(entry({}))).toBe(true);
  expect(canDiscard(entry({ x: "M", y: "." }))).toBe(true);
  expect(canDiscard(entry({ kind: "untracked", x: "?", y: "?" }))).toBe(true);
  expect(canDiscard(entry({ kind: "unmerged", x: "U", y: "U" }))).toBe(false);
  expect(canDiscard(entry({ submodule: true }))).toBe(false);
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

test("the Discard confirm says how many files, and that the Git page undoes it", () => {
  expect(discardConfirmText(1)).toBe("Discard the changes to this file? You can undo this from the Git page's “…” menu.");
  expect(discardConfirmText(3)).toContain("these 3 files");
});
