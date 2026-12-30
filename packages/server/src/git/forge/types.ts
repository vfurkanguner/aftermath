import type { ForgeKind, ScmIssueFilter, ScmIssueListItem, ScmIssueListState, ScmMergeMethod, ScmPrCheck, ScmPrDetail, ScmPrListItem, ScmPrListState } from "@aftermath/contracts";

/*
 * One place that hosts repositories besides GitHub. Each implements the same few questions and
 * acts; what they answer has the shapes GitHub's already have, so nothing above them differs.
 */

export type ForgePull = Omit<ScmPrListItem, "projectId" | "projectName" | "byAgent">;
export type ForgeIssue = Omit<ScmIssueListItem, "projectId" | "projectName">;
export type ForgePullView = Omit<ScmPrDetail, "byAgent">;
export interface ForgePerson {
  readonly login: string;
  readonly name: string;
}
export interface ForgeStanding {
  readonly state: string;
  readonly headSha: string;
  readonly mergeable: string;
  readonly blocked: boolean;
  readonly mergedAt: number | null;
  readonly checks: ReadonlyArray<ScmPrCheck>;
}
/** What a merge left on the base: enough to undo it. */
export interface ForgeMerged {
  readonly title: string;
  readonly base: string;
  /** The newest commit the merge added to the base. */
  readonly tip: string;
  /** The pull request's own commits' subjects, oldest first; `whole`: every one of them. */
  readonly subjects: ReadonlyArray<string>;
  readonly whole: boolean;
}
/** A new issue or pull request, for an automation; `authorId` cannot be chosen by its author. */
export interface ForgeNews {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly body: string;
  readonly author: string;
  readonly authorId: string;
  readonly at: string;
}
export interface ForgePullNews extends ForgeNews {
  readonly sha: string;
  readonly branch: string;
  readonly isDraft: boolean;
  readonly failing: boolean;
  readonly changesRequested: boolean;
  readonly updatedAt: string;
}

export interface NewPull {
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly reviewers: ReadonlyArray<string>;
  readonly draft: boolean;
}

/** Who is signed in: `id` is what the place itself goes by. */
export interface Me extends ForgePerson {
  readonly id: string;
}

export interface Forge {
  readonly kind: ForgeKind;
  readonly host: string;
  /** "GitLab", "Codeberg", "Forgejo". */
  readonly name: string;
  /** The repository there: `owner/name`. */
  readonly path: string;
  readonly me: () => Promise<Me>;
  readonly pulls: (state: ScmPrListState, mine: boolean) => Promise<ReadonlyArray<ForgePull>>;
  readonly issues: (state: ScmIssueListState, filter: ScmIssueFilter | undefined) => Promise<ReadonlyArray<ForgeIssue>>;
  readonly issue: (number: number) => Promise<{ readonly number: number; readonly url: string; readonly title: string; readonly body: string }>;
  readonly view: (number: number) => Promise<ForgePullView>;
  readonly patch: (number: number) => Promise<{ readonly text: string; readonly cut: boolean }>;
  /** Refused once the branch is no longer at `headSha`. */
  readonly merge: (opts: { readonly number: number; readonly headSha: string; readonly method: ScmMergeMethod; readonly deleteBranch: boolean }) => Promise<string>;
  readonly log: (runId: string, jobId: string | undefined) => Promise<{ readonly text: string; readonly cut: boolean }>;
  readonly rerun: (runId: string) => Promise<void>;
  readonly standing: (number: number) => Promise<ForgeStanding>;
  readonly methods: () => Promise<ReadonlyArray<ScmMergeMethod>>;
  readonly defaultBranch: () => Promise<string>;
  /** The open pull request of a branch of this repository itself. */
  readonly openPull: (head: string) => Promise<{ readonly number: number; readonly url: string } | null>;
  readonly people: () => Promise<ReadonlyArray<ForgePerson>>;
  readonly create: (pull: NewPull) => Promise<{ readonly number: number; readonly url: string }>;
  readonly merged: (number: number) => Promise<ForgeMerged>;
  readonly labels: () => Promise<ReadonlyArray<string>>;
  readonly newIssues: (label: string | null) => Promise<ReadonlyArray<ForgeNews>>;
  /** `checks`: whether to say what fails, which can take a request for each. */
  readonly newPulls: (checks: boolean) => Promise<ReadonlyArray<ForgePullNews>>;
  /** Whether the author (`ForgeNews.authorId`) works on the repository. */
  readonly isMember: (authorId: string) => Promise<boolean>;
}

/**
 * `account`: nobody is signed in there; `access`: signed in, but it does not show the repository;
 * `limit`/`offline`: passes by itself; `refused`: it said no, in its own words.
 */
export class ForgeError extends Error {
  constructor(
    readonly why: "account" | "access" | "limit" | "offline" | "refused" | "unreadable",
    message: string,
  ) {
    super(message);
  }
}

export type Json = Record<string, unknown>;
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const num = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
export const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
export const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
export const webUrl = (v: unknown): string => (/^https?:\/\//.test(str(v)) ? str(v) : "");
export const firstLine = (s: string): string => (s.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 300);

/** Every check in one word, as GitHub's rollup: a failure wins over a running one, that over a pass (pure). */
export const rollup = (checks: ReadonlyArray<ScmPrCheck>): Pick<ScmPrListItem, "checks" | "failing"> => {
  const failing = checks.filter((c) => c.state === "failed").length;
  if (failing > 0) return { checks: "failing", failing };
  return { checks: checks.some((c) => c.state === "running") ? "pending" : checks.length === 0 ? "none" : "passing", failing: 0 };
};
