import { parsePatch } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  checksSummary,
  checksText,
  conflictCardText,
  conflictCount,
  hasMarkers,
  linesOfRange,
  parseConflicts,
  prStateText,
  refChips,
  resolveSegments,
  segmentPaths,
} from "./scm-part2-view";

/** Git panel part 2: the panel's pure helpers. */

const PATCH = "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";

describe("linesOfRange", () => {
  it("maps a pierre range to the changed lines inside it", () => {
    const p = parsePatch(PATCH)!;
    expect(linesOfRange(p, { start: 1, side: "deletions", end: 3, endSide: "additions" })).toEqual({ old: [2], new: [2] });
    expect(linesOfRange(p, { start: 2, side: "additions", end: 2 })).toEqual({ old: [], new: [2] });
    expect(linesOfRange(p, { start: 2, end: 2 })).toEqual({ old: [], new: [2] });
  });
});

const CONFLICT = "top\n<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature\nmid\n<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> feature\nend\n";

describe("conflict regions", () => {
  it("parses regions (diff3 too) and resolves each as chosen", () => {
    const s = parseConflicts(CONFLICT);
    expect(conflictCount(s)).toBe(2);
    expect(resolveSegments(s, ["ours", "theirs"])).toBe("top\nours 1\nours 2\nmid\nc\nend\n");
    expect(resolveSegments(s, ["both", "ours"])).toBe("top\nours 1\nours 2\ntheirs\nmid\na\nend\n");
    // Unchosen keeps its markers, so nothing is lost.
    const kept = resolveSegments(s, [null, "theirs"]);
    expect(kept).toContain("<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature");
    expect(hasMarkers(kept)).toBe(true);
    expect(hasMarkers(resolveSegments(s, ["ours", "ours"]))).toBe(false);
  });

  it("leaves an unclosed marker as text", () => {
    const s = parseConflicts("<<<<<<< x\nno end\n");
    expect(conflictCount(s)).toBe(0);
    expect(resolveSegments(s, [])).toBe("<<<<<<< x\nno end\n");
  });

  it("writes the agent's card", () => {
    const c = conflictCardText({ operation: "merge", otherSha: "abcdef1234", otherLabel: "Merge branch 'feature'", branch: "main", files: [{ path: "a.ts" }] });
    expect(c.title).toBe("Resolve conflicts: Merge branch 'feature' into main");
    expect(c.description).toContain("- `a.ts`");
    expect(c.description).toContain("git merge abcdef1234");
  });
});

describe("PR copy", () => {
  const pr = {
    state: "pr" as const,
    branch: "f",
    number: 1,
    url: "u",
    title: "t",
    prState: "OPEN",
    isDraft: false,
    reviewDecision: "",
    mergeable: "",
    mergeStateStatus: "",
    headRefOid: "",
    baseRefName: "main",
    checks: [
      { name: "a", bucket: "pass", link: "", workflow: "" },
      { name: "b", bucket: "pending", link: "", workflow: "" },
    ],
  };
  it("summarises state and checks", () => {
    expect(prStateText(pr)).toBe("Open");
    expect(prStateText({ ...pr, prState: "MERGED" })).toBe("Merged");
    expect(prStateText({ ...pr, isDraft: true })).toBe("Draft");
    expect(checksText(checksSummary(pr))).toBe("1 running");
    expect(checksText(checksSummary({ ...pr, checks: [{ name: "x", bucket: "fail", link: "", workflow: "" }] }))).toBe("1 failing");
    expect(checksText(checksSummary({ ...pr, checks: [] }))).toBe("No checks");
  });
});

describe("graph rows", () => {
  it("draws straight and curved segments", () => {
    const paths = segmentPaths([{ from: 0, to: 0, color: 0 }], [{ from: 0, to: 1, color: 1 }]);
    expect(paths[0]?.d).toBe("M6 0V13");
    expect(paths[1]?.d).toMatch(/^M6 13C/);
  });
  it("turns %D into chips", () => {
    expect(refChips("HEAD -> main, origin/main, origin/HEAD, tag: v1")).toEqual([
      { name: "main", head: true, tag: false, remote: false },
      { name: "origin/main", head: false, tag: false, remote: true },
      { name: "v1", head: false, tag: true, remote: false },
    ]);
  });
});
