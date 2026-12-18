import type { ScmIssueListItem, ScmLogRow, ScmPrListItem } from "@aftermath/contracts";
import { reviewLine } from "@/shell/pull-requests-view";

/*
 * UI v3 Git page (pure): the words and cuts its tabs share, so they are tested without rendering.
 */

/** "Commit 3 files to main". */
export const commitLabel = (staged: number, branch: string | null): string => {
  const what = staged === 0 ? "Commit" : `Commit ${staged} ${staged === 1 ? "file" : "files"}`;
  return branch === null ? what : `${what} to ${branch}`;
};

/** Whether a commit matches the history filter (subject, author or the sha's start). */
export const matchesCommit = (row: Pick<ScmLogRow, "subject" | "author" | "sha">, q: string): boolean => {
  const t = q.trim().toLowerCase();
  return t === "" || row.subject.toLowerCase().includes(t) || row.author.toLowerCase().includes(t) || row.sha.startsWith(t);
};

/** Whose pull requests the list shows. */
export type PrScope = "everyone" | "mine" | "review" | "agents";

/** The scope's own cut of the list (on top of the server's author). */
export const inPrScope = (pr: ScmPrListItem, scope: PrScope): boolean =>
  scope === "review" ? pr.prState === "OPEN" && reviewLine(pr).loud : scope === "agents" ? pr.byAgent : true;

/** GitHub's new-issue page of the repository an issue's URL is in, or null. */
export const newIssueUrl = (issueUrl: string | undefined): string | null => {
  const m = issueUrl === undefined ? null : /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/issues\/\d+/.exec(issueUrl);
  return m === null ? null : `${m[1]}/issues/new`;
};

/** Every label the issues carry, sorted. */
export const labelsOf = (items: ReadonlyArray<Pick<ScmIssueListItem, "labels">>): string[] =>
  [...new Set(items.flatMap((i) => i.labels))].sort((a, b) => a.localeCompare(b));

/** A worktree's path as the list shows it: under the main checkout, relative to it. */
export const worktreeLabel = (path: string, main: string | null): string =>
  main !== null && path !== main && path.startsWith(`${main}/`) ? path.slice(main.length + 1) : path;

/** The footer Git's project: the stored pick while it still exists, else the first. */
export const gitProjectOf = (projectIds: ReadonlyArray<string>, picked: string | null): string | null =>
  picked !== null && projectIds.includes(picked) ? picked : (projectIds[0] ?? null);
