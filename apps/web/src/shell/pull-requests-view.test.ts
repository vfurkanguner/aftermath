import type { ScmPrListItem } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  activeFilterCount,
  agoShort,
  checksLine,
  DEFAULT_PR_VIEW,
  isDefaultPrView,
  matchesPrFilter,
  NO_PR_FILTER,
  openSummary,
  type PrFilter,
  type PrSort,
  parsePrView,
  reviewLine,
  reviewOf,
  sortPrs,
  troubleText,
  unavailableLines,
  updatedAgo,
} from "./pull-requests-view";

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
    // Git page: asked of others only, it does not ask the owner; asked of the owner, it does.
    expect(reviewLine(pr({ reviewRequested: false }))).toEqual({ text: "Review requested", loud: false });
    expect(reviewLine(pr({ reviewRequested: true }))).toEqual({ text: "Needs your review", loud: true });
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

  it("says when the list was last read", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    expect(updatedAgo(now - 20_000, now)).toBe("Updated just now");
    expect(updatedAgo(now - 2 * 60_000, now)).toBe("Updated 2 min ago");
    expect(updatedAgo(now - 3 * 3_600_000, now)).toBe("Updated 3 h ago");
  });

  it("filters by review, checks and who opened it", () => {
    const needs = pr({ number: 1 });
    const approved = pr({ number: 2, reviewDecision: "APPROVED", checks: "failing", failing: 1, byAgent: false });
    const changes = pr({ number: 3, reviewDecision: "CHANGES_REQUESTED", checks: "pending" });
    const draft = pr({ number: 4, isDraft: true, reviewDecision: "APPROVED", checks: "none" });
    const all = [needs, approved, changes, draft];
    const keep = (f: Partial<PrFilter>) => all.filter((p) => matchesPrFilter(p, { ...NO_PR_FILTER, ...f })).map((p) => p.number);
    expect(keep({})).toEqual([1, 2, 3, 4]);
    expect(keep({ review: ["needs", "draft"] })).toEqual([1, 4]);
    expect(keep({ checks: ["failing"] })).toEqual([2]);
    expect(keep({ opener: "you" })).toEqual([2]);
    expect(keep({ opener: "agent" })).toEqual([1, 3, 4]);
    // Every group must pass; values within a group are alternatives.
    expect(keep({ review: ["approved", "changes"], checks: ["pending", "none"] })).toEqual([3]);
    expect(reviewOf(pr({ prState: "MERGED", reviewDecision: "APPROVED" }))).toBe("approved");
  });

  it("counts the filters that are on", () => {
    expect(activeFilterCount(NO_PR_FILTER)).toBe(0);
    expect(activeFilterCount({ review: ["needs", "approved"], checks: [], opener: "anyone" })).toBe(2);
    expect(activeFilterCount({ review: [], checks: ["failing"], opener: "agent" })).toBe(2);
  });

  it("sorts by last update, or by when it was opened", () => {
    const a = pr({ number: 1, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-13T09:00:00Z" });
    const b = pr({ number: 2, createdAt: "2026-12-05T00:00:00Z", updatedAt: "2026-12-13T11:00:00Z" });
    const c = pr({ number: 3, createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-13T10:00:00Z" });
    const nums = (s: PrSort) => sortPrs([a, b, c], s).map((p) => p.number);
    expect(nums("updated")).toEqual([2, 3, 1]);
    expect(nums("newest")).toEqual([3, 2, 1]);
    expect(nums("oldest")).toEqual([1, 2, 3]);
    // No opened time (an older server): its last update stands in.
    const old = pr({ number: 4, updatedAt: "2026-12-07T00:00:00Z" });
    expect(sortPrs([a, old, c], "newest").map((p) => p.number)).toEqual([3, 4, 1]);
    // The input is left as it was.
    const input = [a, b, c];
    sortPrs(input, "oldest");
    expect(input.map((p) => p.number)).toEqual([1, 2, 3]);
  });

  it("reads a stored view back, keeping only what it knows", () => {
    expect(parsePrView(null)).toEqual(DEFAULT_PR_VIEW);
    expect(parsePrView({ sort: "newest", filter: { review: ["draft", "bogus"], checks: "failing", opener: "agent" } })).toEqual({
      sort: "newest",
      filter: { review: ["draft"], checks: [], opener: "agent" },
    });
    expect(parsePrView({ sort: "sideways" }).sort).toBe("updated");
    expect(isDefaultPrView(DEFAULT_PR_VIEW)).toBe(true);
    expect(isDefaultPrView({ ...DEFAULT_PR_VIEW, sort: "oldest" })).toBe(false);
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
