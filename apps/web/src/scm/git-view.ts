import { SCM_WORKTREE_IDLE_DAYS, type ScmBranchDetail, type ScmIssueListItem, type ScmLogRow, type ScmPrListItem, type ScmWorktree } from "@aftermath/contracts";
import { reviewLine } from "@/shell/pull-requests-view";

/*
 * UI v3 Git page (pure): the words and cuts its tabs share, so they are tested without rendering.
 */

/** "Commit 3 files to main". */
export const commitLabel = (staged: number, branch: string | null): string => {
  const what = staged === 0 ? "Commit" : `Commit ${staged} ${staged === 1 ? "file" : "files"}`;
  return branch === null ? what : `${what} to ${branch}`;
};

/** UI v3 commit box: the message as its summary line and its description (the blank line between dropped). */
export const messageParts = (message: string): { readonly summary: string; readonly body: string } => {
  const at = message.indexOf("\n");
  if (at < 0) return { summary: message, body: "" };
  return { summary: message.slice(0, at), body: message.slice(at + 1).replace(/^\n/, "") };
};

/** The summary and description back as one message (the description after a blank line). */
export const joinMessage = (summary: string, body: string): string => (body === "" ? summary : `${summary}\n\n${body}`);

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

/** A path with the owner's home folder as `~` (`/Users/ana/x` → `~/x`). */
export const homePath = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");

/** A worktree's path as the list shows it: under the main checkout, relative to it; else from `~`. */
export const worktreeLabel = (path: string, main: string | null): string =>
  main !== null && path !== main && path.startsWith(`${main}/`) ? path.slice(main.length + 1) : homePath(path);

/** The footer Git's project: the stored pick while it still exists, else the first. */
export const gitProjectOf = (projectIds: ReadonlyArray<string>, picked: string | null): string | null =>
  picked !== null && projectIds.includes(picked) ? picked : (projectIds[0] ?? null);

/** P8b: a size on disk, "640 MB", "2.1 GB" (1024-based, as Finder's "on disk" is not: close enough for a glance). */
export const diskSize = (bytes: number): string => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u += 1;
  }
  return u === 0 ? `${n} B` : `${n >= 10 || u <= 2 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
};

/** P8b: "3↑ 2↓" for an ahead/behind pair; null when there is none. */
export const aheadBehindText = (ahead: number | null, behind: number | null): string | null =>
  ahead === null || behind === null ? null : `${ahead}↑ ${behind}↓`;

/**
 * P8b Branches: the one ahead/behind a row shows: against its upstream when it has one, else
 * against the base branch; null when there is neither.
 */
export const branchTrack = (
  b: Pick<ScmBranchDetail, "ahead" | "behind" | "aheadBase" | "behindBase" | "upstream">,
): { readonly text: string; readonly against: "upstream" | "base" } | null => {
  const up = b.upstream === null ? null : aheadBehindText(b.ahead, b.behind);
  if (up !== null) return { text: up, against: "upstream" };
  const base = aheadBehindText(b.aheadBase, b.behindBase);
  return base === null ? null : { text: base, against: "base" };
};

/** Whether a branch is the base one (`main` against `origin/main` or `main`). */
export const isBaseBranch = (b: Pick<ScmBranchDetail, "name" | "remote">, base: string | null): boolean =>
  base !== null && (b.name === base || (!b.remote && base.slice(base.indexOf("/") + 1) === b.name));

/** P8b Branches order: the base first, then the current one, then the newest (pure). */
export const branchOrder = <B extends Pick<ScmBranchDetail, "name" | "remote" | "current" | "committedAt">>(list: ReadonlyArray<B>, base: string | null): B[] =>
  [...list].sort(
    (a, b) =>
      Number(isBaseBranch(b, base)) - Number(isBaseBranch(a, base)) || Number(b.current) - Number(a.current) || b.committedAt - a.committedAt,
  );

/** The PR linked to a branch, by its head name (a remote branch by its name on the remote). */
export type BranchPr = { readonly number: number; readonly url: string; readonly state: "open" | "merged" | "closed" };

/** P8b: each branch name's PR from the open and merged lists, an open one first (pure). */
export const prsByBranch = (open: ReadonlyArray<ScmPrListItem>, merged: ReadonlyArray<ScmPrListItem>): Map<string, BranchPr> => {
  const out = new Map<string, BranchPr>();
  for (const p of merged) if (!out.has(p.head)) out.set(p.head, { number: p.number, url: p.url, state: "merged" });
  for (const p of open) out.set(p.head, { number: p.number, url: p.url, state: "open" });
  return out;
};

/** The head name a branch's PR is listed under: a remote branch without its remote. */
export const prHeadOf = (b: Pick<ScmBranchDetail, "name" | "remote">): string => (b.remote ? b.name.slice(b.name.indexOf("/") + 1) : b.name);

/** P8b: whole days since `at` (floored), for "Idle 2 days". */
export const idleDays = (at: number, now: number): number => Math.max(0, Math.floor((now - at) / 86_400_000));

/** P8b "Prune idle": the worktrees it would remove (as the server flagged them). */
export const idleWorktrees = (list: ReadonlyArray<ScmWorktree>): ScmWorktree[] => list.filter((w) => w.idle === true);

/** "Prune 2 idle worktrees?" body: what goes and what stays. */
export const pruneConfirmText = (paths: ReadonlyArray<string>): string =>
  `${paths.length === 1 ? "This worktree is" : `These ${paths.length} worktrees are`} clean, belong to no card or thread, and have not been used for ${SCM_WORKTREE_IDLE_DAYS} days. Their folders are deleted, ignored files (.env, build output) included; their branches and commits stay.`;
