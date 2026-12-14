import type { ScmPrListItem } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { agoShort, checksLine, openSummary, reviewLine, troubleText, unavailableLines } from "./pull-requests-view";

const pr = (over: Partial<ScmPrListItem> = {}): ScmPrListItem => ({
  projectId: "p",
  projectName: "aftermath",
  number: 1,
  url: "https://github.com/o/r/pull/1",
  title: "T",
  head: "aftermath/x",
  base: "main",
  prState: "OPEN",
  isDraft: false,
  reviewDecision: "REVIEW_REQUIRED",
  mergeable: "MERGEABLE",
  checks: "passing",
  failing: 0,
  additions: 1,
  deletions: 0,
  updatedAt: "2026-12-13T10:00:00Z",
  byAgent: true,
  ...over,
});

describe("Pull requests rows", () => {
  it("says the checks, a merge conflict first", () => {
    expect(checksLine(pr({ checks: "failing", failing: 1 }))).toEqual({ text: "1 check failing", tone: "danger", loud: true });
    expect(checksLine(pr({ checks: "failing", failing: 3 })).text).toBe("3 checks failing");
    expect(checksLine(pr({ checks: "failing", failing: 1, mergeable: "CONFLICTING" }))).toEqual({ text: "Merge conflict", tone: "waiting", loud: true });
    expect(checksLine(pr({ checks: "pending" }))).toEqual({ text: "Checks running", tone: "running", loud: false });
    expect(checksLine(pr()).text).toBe("Checks passing");
    expect(checksLine(pr({ checks: "none" })).tone).toBeNull();
    // A merged branch's conflict no longer matters.
    expect(checksLine(pr({ prState: "MERGED", mergeable: "CONFLICTING" })).text).toBe("Checks passing");
  });

  it("says the review", () => {
    expect(reviewLine(pr())).toEqual({ text: "Needs your review", loud: true });
    expect(reviewLine(pr({ reviewDecision: "" })).text).toBe("Needs your review");
    expect(reviewLine(pr({ isDraft: true })).text).toBe("Draft");
    expect(reviewLine(pr({ reviewDecision: "APPROVED" })).text).toBe("Approved");
    expect(reviewLine(pr({ reviewDecision: "CHANGES_REQUESTED" })).text).toBe("Changes requested");
    expect(reviewLine(pr({ prState: "MERGED", reviewDecision: "APPROVED" })).text).toBe("Merged");
    expect(reviewLine(pr({ prState: "CLOSED" })).text).toBe("Closed");
  });

  it("sums up what the open list asks of the owner", () => {
    const s = openSummary([
      pr({ checks: "failing", failing: 1 }),
      pr({ reviewDecision: "APPROVED" }),
      pr({ mergeable: "CONFLICTING", reviewDecision: "CHANGES_REQUESTED" }),
      pr({ isDraft: true }),
    ]);
    expect(s).toEqual({ needReview: 1, failing: 1, conflicts: 1 });
    expect(troubleText(s)).toBe("1 has failing checks · 1 has a merge conflict");
    expect(troubleText({ failing: 2, conflicts: 0 })).toBe("2 have failing checks");
    expect(troubleText({ failing: 0, conflicts: 0 })).toBe("");
  });

  it("says when, shortly", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    expect(agoShort("2026-12-13T11:59:40Z", now)).toBe("just now");
    expect(agoShort("2026-12-13T11:48:00Z", now)).toBe("12m ago");
    expect(agoShort("2026-12-13T10:00:00Z", now)).toBe("2h ago");
    expect(agoShort("2026-12-10T12:00:00Z", now)).toBe("3d ago");
    expect(agoShort("", now)).toBe("");
  });

  it("says each reason a project has no list once", () => {
    const rows = [
      { projectName: "a", hint: "Install gh" },
      { projectName: "b", hint: "Install gh" },
    ];
    expect(unavailableLines(rows, 2)).toEqual(["Install gh"]);
    expect(unavailableLines(rows, 3)).toEqual(["a, b: Install gh"]);
    expect(unavailableLines([{ projectName: "a", hint: "Install gh" }], 1)).toEqual(["a: Install gh"]);
  });
});
