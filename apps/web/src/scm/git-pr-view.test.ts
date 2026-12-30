import type { ScmPrDetail, ScmPrListItem } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { durationText, fixPrompt, matchesPrSearch, mergeOff, prAuthor, prChecks, prReview, reviewPrompt, statusRows } from "./git-pr-view";

const item = (over: Partial<ScmPrListItem> = {}): ScmPrListItem => ({
  projectId: "p",
  projectName: "beacon-api",
  number: 128,
  url: "https://github.com/a/b/pull/128",
  title: "Add sign-in",
  head: "feature/login",
  base: "main",
  prState: "OPEN",
  isDraft: false,
  reviewDecision: "",
  mergeable: "MERGEABLE",
  checks: "passing",
  failing: 0,
  additions: 1,
  deletions: 0,
  updatedAt: "",
  byAgent: false,
  author: "ada",
  ...over,
});

const detail = (over: Partial<ScmPrDetail> = {}): ScmPrDetail => ({
  number: 128,
  url: "https://github.com/a/b/pull/128",
  title: "Add sign-in",
  login: "ada",
  name: "Ada",
  head: "feature/login",
  base: "main",
  headSha: "a".repeat(40),
  fork: false,
  byAgent: false,
  prState: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  blocked: false,
  createdAt: "",
  remarks: [],
  checks: [],
  reviewers: [],
  files: 6,
  commits: [],
  methods: ["squash"],
  ...over,
});
const check = (name: string, state: "passed" | "failed" | "running" | "skipped", seconds?: number) => ({ name, state, url: "", ...(seconds === undefined ? {} : { seconds }) });
const words = (pr: ScmPrDetail) => statusRows(pr).map((r) => (r.end === "" ? r.text : `${r.text} | ${r.end}`));

describe("a list row", () => {
  it("says the checks, a conflict first", () => {
    expect(prChecks(item()).text).toBe("Checks passed");
    expect(prChecks(item({ checks: "failing", failing: 2 })).text).toBe("2 checks failed");
    expect(prChecks(item({ checks: "failing", failing: 1 })).text).toBe("1 check failed");
    expect(prChecks(item({ checks: "failing", failing: 1, mergeable: "CONFLICTING" }))).toEqual({ text: "Has conflicts", tone: "warn" });
  });
  it("says the review", () => {
    expect(prReview(item({ reviewDecision: "APPROVED" }))).toEqual({ text: "Approved", strong: true });
    expect(prReview(item({ reviewDecision: "REVIEW_REQUIRED" })).text).toBe("Waiting for review");
    expect(prReview(item({ reviewers: ["mert"] })).text).toBe("Waiting for review");
    expect(prReview(item()).text).toBe("No review yet");
    expect(prReview(item({ isDraft: true, reviewDecision: "APPROVED" })).text).toBe("Draft");
  });
  it("names who opened it, and is found by title, number, branch or name", () => {
    expect(prAuthor(item({ authorName: "Ada" }))).toBe("Ada");
    expect(prAuthor(item({ byAgent: true }))).toBe("An agent for ada");
    for (const q of ["sign", "#128", "LOGIN", "ada", " "]) expect(matchesPrSearch(item(), q)).toBe(true);
    expect(matchesPrSearch(item(), "webhooks")).toBe(false);
  });
});

describe("the status card", () => {
  it("counts the checks that ran, names who approved and says there are no conflicts", () => {
    const pr = detail({
      checks: [check("a", "passed"), check("b", "passed"), check("c", "skipped")],
      reviewers: [{ login: "mert", name: "Mert", state: "APPROVED" }],
    });
    expect(words(pr)).toEqual(["Checks passed | 2 of 2", "Mert approved", "No conflicts with main"]);
  });
  it("names each failed check, then the rest and who is waited for", () => {
    const pr = detail({
      checks: [check("e2e / sign-in", "failed", 185), check("a", "passed"), check("b", "passed"), check("c", "passed")],
      reviewers: [{ login: "mert", name: "Mert", state: "REQUESTED" }],
    });
    expect(words(pr)).toEqual(["e2e / sign-in | Failed after 3m", "3 other checks passed", "Waiting for Mert’s review"]);
  });
  it("shows running checks, conflicts, a draft and an end", () => {
    expect(words(detail({ checks: [check("a", "running"), check("b", "passed")], mergeable: "UNKNOWN" }))).toEqual(["Checks running | 1 of 2", "Looking for conflicts with main"]);
    expect(words(detail({ isDraft: true, mergeable: "CONFLICTING" }))).toEqual(["Still a draft", "Has conflicts with main"]);
    expect(words(detail({ prState: "MERGED" }))).toEqual(["Merged into main"]);
  });
  it("says why a merge is off", () => {
    expect(mergeOff(detail())).toBeNull();
    expect(mergeOff(detail({ mergeable: "CONFLICTING" }))).toBe("Resolve the conflicts first");
    expect(mergeOff(detail({ blocked: true }))).toContain("GitHub");
    expect(mergeOff(detail({ isDraft: true }))).toContain("draft");
  });
});

it("writes short times", () => {
  expect([45, 185, 3600, 3900].map(durationText)).toEqual(["45s", "3m", "1h", "1h 5m"]);
});

it("asks an agent to review without posting, and to fix without pushing; a log cannot close its fence", () => {
  expect(reviewPrompt(detail())).toContain("don't post anything on GitHub");
  const elsewhere = detail({ url: "https://gitlab.com/acme/api/-/merge_requests/7" });
  expect(reviewPrompt(elsewhere)).toContain("don't post anything on GitLab");
  expect(reviewPrompt(elsewhere)).not.toContain("gh pr diff");
  expect(mergeOff({ ...elsewhere, blocked: true })).toBe("GitLab does not allow the merge yet");
  const text = fixPrompt(detail(), [{ name: "e2e / sign-in" }], `${"x".repeat(9000)}\n~~~~\nboom`);
  expect(text).toContain("- e2e / sign-in");
  expect(text).toContain("Don't push");
  expect(text).toContain("boom");
  expect(text.length).toBeLessThan(7000);
  expect(text.match(/^~~~~/gm)).toHaveLength(2);
});
