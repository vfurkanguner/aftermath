import type { ScmPrListItem, ScmPrListState } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/*
 * UI v2 Pull requests: what each row says, in words.
 * Pure, so the screen's copy is tested without rendering it.
 */

export const PR_STATES: ReadonlyArray<{ readonly value: ScmPrListState; readonly label: string }> = [
  { value: "open", label: "Open" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
];

/** The checks line: a lamp (or a tick for passing), its words, and whether it is loud. */
export type ChecksLine = { readonly text: string; readonly tone: StatusTone | "pass" | null; readonly loud: boolean };

export const checksLine = (pr: ScmPrListItem): ChecksLine => {
  if (pr.prState === "OPEN" && pr.mergeable === "CONFLICTING") return { text: "Merge conflict", tone: "waiting", loud: true };
  switch (pr.checks) {
    case "failing":
      return { text: `${pr.failing} ${pr.failing === 1 ? "check" : "checks"} failing`, tone: "danger", loud: true };
    case "pending":
      return { text: "Checks running", tone: "running", loud: false };
    case "passing":
      return { text: "Checks passing", tone: "pass", loud: false };
    default:
      return { text: "No checks", tone: null, loud: false };
  }
};

/** The review line; "Needs your review" is the one that asks the owner for something. */
export const reviewLine = (pr: ScmPrListItem): { readonly text: string; readonly loud: boolean } => {
  if (pr.prState === "MERGED") return { text: "Merged", loud: false };
  if (pr.prState === "CLOSED") return { text: "Closed", loud: false };
  if (pr.isDraft) return { text: "Draft", loud: false };
  if (pr.reviewDecision === "APPROVED") return { text: "Approved", loud: false };
  if (pr.reviewDecision === "CHANGES_REQUESTED") return { text: "Changes requested", loud: false };
  // Asked of others only (the server knows whose review is asked); unknown reads as asking the owner.
  if (pr.reviewRequested === false) return { text: "Review requested", loud: false };
  return { text: "Needs your review", loud: true };
};

/** What the open list asks of the owner, above it. */
export const openSummary = (prs: ReadonlyArray<ScmPrListItem>) => {
  const open = prs.filter((p) => p.prState === "OPEN");
  return {
    needReview: open.filter((p) => reviewLine(p).loud).length,
    failing: open.filter((p) => p.checks === "failing").length,
    conflicts: open.filter((p) => p.mergeable === "CONFLICTING").length,
  };
};

/** "1 has failing checks · 2 have a merge conflict"; "" when nothing is wrong. */
export const troubleText = (s: { readonly failing: number; readonly conflicts: number }): string =>
  [
    s.failing === 0 ? "" : `${s.failing} ${s.failing === 1 ? "has" : "have"} failing checks`,
    s.conflicts === 0 ? "" : `${s.conflicts} ${s.conflicts === 1 ? "has" : "have"} a merge conflict`,
  ]
    .filter((t) => t !== "")
    .join(" · ");

const MINUTE_MS = 60_000;

/** "just now", "12m ago", "2h ago", "3d ago"; "" for a time gh did not give. */
export const agoShort = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const minutes = Math.floor(Math.max(0, now - at) / MINUTE_MS);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

/** "Updated just now", "Updated 2 min ago", "Updated 3 h ago": the Refresh button's last read. */
export const updatedAgo = (at: number, now: number): string => {
  const minutes = Math.floor(Math.max(0, now - at) / MINUTE_MS);
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes} min ago`;
  return `Updated ${Math.floor(minutes / 60)} h ago`;
};

/*
 * Filter and Sort (design sync 2026-12-14): what the list already knows of each pull request, its
 * review, its checks and who opened it (`gh pr list --author @me`: you, or an agent on a card branch).
 */

export type PrReview = "needs" | "approved" | "changes" | "draft";
export type PrChecks = ScmPrListItem["checks"];
export type PrOpener = "anyone" | "agent" | "you";
export type PrSort = "updated" | "newest" | "oldest";

export interface PrFilter {
  readonly review: ReadonlyArray<PrReview>;
  readonly checks: ReadonlyArray<PrChecks>;
  readonly opener: PrOpener;
}

export interface PrView {
  readonly filter: PrFilter;
  readonly sort: PrSort;
}

export const NO_PR_FILTER: PrFilter = { review: [], checks: [], opener: "anyone" };
export const DEFAULT_PR_VIEW: PrView = { filter: NO_PR_FILTER, sort: "updated" };

export const PR_REVIEWS: ReadonlyArray<{ readonly value: PrReview; readonly label: string }> = [
  { value: "needs", label: "Needs your review" },
  { value: "approved", label: "Approved" },
  { value: "changes", label: "Changes requested" },
  { value: "draft", label: "Draft" },
];

export const PR_CHECKS: ReadonlyArray<{ readonly value: PrChecks; readonly label: string }> = [
  { value: "failing", label: "Failing" },
  { value: "pending", label: "Running" },
  { value: "passing", label: "Passing" },
  { value: "none", label: "No checks" },
];

export const PR_OPENERS: ReadonlyArray<{ readonly value: PrOpener; readonly label: string }> = [
  { value: "anyone", label: "Anyone" },
  { value: "agent", label: "An agent" },
  { value: "you", label: "A person" },
];

export const PR_SORTS: ReadonlyArray<{ readonly value: PrSort; readonly label: string }> = [
  { value: "updated", label: "Recently updated" },
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
];

/** Where a pull request's review stands, merged and closed ones included (their decision stays). */
export const reviewOf = (pr: ScmPrListItem): PrReview =>
  pr.isDraft ? "draft" : pr.reviewDecision === "APPROVED" ? "approved" : pr.reviewDecision === "CHANGES_REQUESTED" ? "changes" : "needs";

/** How many filters are on (the Filter button's count): each review and checks value, and who opened it. */
export const activeFilterCount = (f: PrFilter): number => f.review.length + f.checks.length + (f.opener === "anyone" ? 0 : 1);

/** Whether `pr` passes `f`: any of the picked reviews, any of the picked checks, and its opener. */
export const matchesPrFilter = (pr: ScmPrListItem, f: PrFilter): boolean =>
  (f.review.length === 0 || f.review.includes(reviewOf(pr))) &&
  (f.checks.length === 0 || f.checks.includes(pr.checks)) &&
  (f.opener === "anyone" || (f.opener === "agent") === pr.byAgent);

const timeOf = (iso: string | undefined): number => {
  const t = Date.parse(iso ?? "");
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The list in `sort`'s order: last updated first, or by when it was opened (newest or oldest first;
 * a pull request without that time falls back to its last update). Ties keep the project and number order.
 */
export const sortPrs = <T extends ScmPrListItem>(prs: ReadonlyArray<T>, sort: PrSort): T[] => {
  const key = (p: T): number => (sort === "updated" ? timeOf(p.updatedAt) : timeOf(p.createdAt) || timeOf(p.updatedAt));
  const dir = sort === "oldest" ? 1 : -1;
  return [...prs].sort((a, b) => (key(a) - key(b)) * dir || a.projectName.localeCompare(b.projectName) || b.number - a.number);
};

/** Reads a stored view back, dropping whatever is not a known value (an older or edited store). */
export const parsePrView = (raw: unknown): PrView => {
  if (typeof raw !== "object" || raw === null) return DEFAULT_PR_VIEW;
  const r = raw as { filter?: unknown; sort?: unknown };
  const f = (typeof r.filter === "object" && r.filter !== null ? r.filter : {}) as { review?: unknown; checks?: unknown; opener?: unknown };
  const pick = <V extends string>(v: unknown, known: ReadonlyArray<{ readonly value: V }>): V[] =>
    Array.isArray(v) ? known.map((k) => k.value).filter((k) => v.includes(k)) : [];
  const opener = PR_OPENERS.find((o) => o.value === f.opener)?.value ?? "anyone";
  const sort = PR_SORTS.find((s) => s.value === r.sort)?.value ?? "updated";
  return { filter: { review: pick(f.review, PR_REVIEWS), checks: pick(f.checks, PR_CHECKS), opener }, sort };
};

export const isDefaultPrView = (v: PrView): boolean => v.sort === "updated" && activeFilterCount(v.filter) === 0;

/** One line per distinct reason the projects without a list give (gh missing is said once). */
export const unavailableLines = (rows: ReadonlyArray<{ readonly projectName: string; readonly hint: string }>, projectCount: number): string[] => {
  const byHint = new Map<string, string[]>();
  for (const r of rows) byHint.set(r.hint, [...(byHint.get(r.hint) ?? []), r.projectName]);
  return [...byHint].map(([hint, names]) => (names.length === projectCount && projectCount > 1 ? hint : `${names.join(", ")}: ${hint}`));
};
