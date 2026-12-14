import type { ScmPrListItem, ScmPrListState } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/*
 * UI v2 Pull requests (docs/design/ui-v2/PullRequests.dc.html): what each row says, in words.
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

/** One line per distinct reason the projects without a list give (gh missing is said once). */
export const unavailableLines = (rows: ReadonlyArray<{ readonly projectName: string; readonly hint: string }>, projectCount: number): string[] => {
  const byHint = new Map<string, string[]>();
  for (const r of rows) byHint.set(r.hint, [...(byHint.get(r.hint) ?? []), r.projectName]);
  return [...byHint].map(([hint, names]) => (names.length === projectCount && projectCount > 1 ? hint : `${names.join(", ")}: ${hint}`));
};
