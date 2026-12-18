import {
  SCM_ISSUE_LIST_LIMIT,
  SCM_MESSAGE_MAX,
  SCM_PR_LIST_LIMIT,
  type ScmIssueFilter,
  type ScmIssueListItem,
  type ScmIssueListState,
  type ScmPr,
  type ScmPrAuthor,
  type ScmPrListItem,
  type ScmPrListState,
  ScmRefused,
} from "@aftermath/contracts";
import { Effect } from "effect";
import {
  CHECKS_PENDING_EXIT,
  checksFrom,
  ISSUE_LIST_FIELDS,
  ISSUE_LIST_JQ,
  ISSUE_VIEW_FIELDS,
  isNoPr,
  parseIssueList,
  parseIssueView,
  parsePrList,
  parsePrView,
  PR_CHECK_FIELDS,
  PR_CREATE_TIMEOUT_MS,
  PR_LIST_FIELDS,
  PR_LIST_JQ,
  PR_VIEW_FIELDS,
  runGh,
  unavailable,
} from "../gh.js";
import { readHeads } from "../sync.js";
import { isPlainBranchName } from "./paths.js";
import { type ScmRepo, scmRead, scmReadValue, scmToRefused } from "./scm-service.js";

/*
 * Git panel part 2 §S5: the current branch's pull request, and a new one, through `gh` on the
 * project checkout. Nothing here pushes: Create is refused unless the branch is already on its
 * remote and not ahead of it.
 */

const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });

type BranchFacts = {
  readonly branch: string;
  /** The PR's default base: the remote's HEAD branch, else main / master. */
  readonly base: string;
  readonly upstream: string;
  /** The branch's name on its remote (`branch.<name>.merge`); the local name when it has none. */
  readonly head: string;
  readonly ahead: number;
};

const branchFacts = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(scmToRefused(repo, "git could not read HEAD")));
    if (!heads.ref.startsWith("refs/heads/")) return null;
    const branch = heads.ref.slice("refs/heads/".length);
    const upstream = yield* scmReadValue(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    const remote = upstream.includes("/") ? (upstream.split("/")[0] ?? "origin") : "origin";
    const remoteHead = yield* scmReadValue(repo, ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    let base = remoteHead.startsWith(`${remote}/`) ? remoteHead.slice(remote.length + 1) : "";
    if (base === "") {
      for (const name of ["main", "master"]) {
        if ((yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]).pipe(Effect.catch(() => Effect.succeed("")))) !== "") {
          base = name;
          break;
        }
      }
    }
    let ahead = 0;
    let head = branch;
    if (upstream !== "") {
      const n = yield* scmReadValue(repo, ["rev-list", "--count", "@{upstream}..HEAD"]).pipe(Effect.catch(() => Effect.succeed("0")));
      ahead = Number(n) || 0;
      // A local `feat` tracking `origin/feature-x`: gh must look for `feature-x`.
      const merge = yield* scmReadValue(repo, ["config", "--get", `branch.${branch}.merge`]).pipe(Effect.catch(() => Effect.succeed("")));
      const remoteName = merge.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : "";
      if (isPlainBranchName(remoteName)) head = remoteName;
    }
    return { branch, base: base || "main", upstream, head, ahead } satisfies BranchFacts;
  });

export const prStatus = (repo: ScmRepo): Effect.Effect<ScmPr, ScmRefused> =>
  Effect.gen(function* () {
    const facts = yield* branchFacts(repo);
    if (facts === null) return { state: "no-branch" } as const;
    const view = yield* runGh(repo.dir, ["pr", "view", facts.head, "--json", PR_VIEW_FIELDS]);
    if (!view.ok) {
      if (isNoPr(view)) {
        return {
          state: "none",
          branch: facts.branch,
          base: facts.base,
          pushed: facts.upstream !== "" && facts.ahead === 0,
          isBase: facts.branch === facts.base,
        } as const;
      }
      return unavailable(view);
    }
    const pr = yield* Effect.try({ try: () => parsePrView(view.stdout), catch: () => refused("gh", "gh answered something unreadable") });
    const checksRun = yield* runGh(repo.dir, ["pr", "checks", String(pr.number), "--json", PR_CHECK_FIELDS], { acceptExit: [CHECKS_PENDING_EXIT] });
    const checks = checksFrom(checksRun);
    return checks === null
      ? ({ state: "pr", branch: facts.branch, ...pr, checks: [], checksUnavailable: true } as const)
      : ({ state: "pr", branch: facts.branch, ...pr, checks } as const);
  });

/**
 * UI v2 Pull requests: the owner's pull requests of one project in `state` (`gh pr list --author
 * @me`); UI v3: everyone's with `author: "anyone"`. Never fails: a `gh` that cannot answer is the
 * project's hint.
 */
export const prList = (
  repo: ScmRepo,
  project: { readonly id: string; readonly name: string },
  state: ScmPrListState,
  agentBranches: ReadonlySet<string>,
  author: ScmPrAuthor = "me",
): Effect.Effect<{ readonly items: readonly ScmPrListItem[] } | { readonly hint: string }> =>
  Effect.gen(function* () {
    const whose = author === "me" ? ["--author", "@me"] : [];
    const r = yield* runGh(repo.dir, ["pr", "list", ...whose, "--state", state, "--limit", String(SCM_PR_LIST_LIMIT), "--json", PR_LIST_FIELDS, "--jq", PR_LIST_JQ]);
    if (!r.ok) return { hint: unavailable(r).hint };
    const listed = yield* Effect.try({ try: () => parsePrList(r.stdout, project, agentBranches), catch: () => null }).pipe(
      // `gh pr list --state closed` answers CLOSED and MERGED alike; merged ones have their own tab.
      Effect.map((items) => ({ items: state === "closed" ? items.filter((i) => i.prState === "CLOSED") : items })),
      Effect.catch(() => Effect.succeed({ hint: "gh answered something unreadable" })),
    );
    if (!("items" in listed) || state !== "open" || listed.items.length === 0) return listed;
    // "Needs your review" against "Review requested": the open ones whose review is asked of the owner.
    const asked = yield* askedOfMe(repo);
    return asked === null ? listed : { items: listed.items.map((i) => ({ ...i, reviewRequested: asked.has(i.number) })) };
  });

/** The open pull requests whose review is asked of the owner (`review-requested:@me`); null when gh cannot say. */
const askedOfMe = (repo: ScmRepo): Effect.Effect<ReadonlySet<number> | null> =>
  Effect.gen(function* () {
    const r = yield* runGh(repo.dir, ["pr", "list", "--search", "review-requested:@me", "--state", "open", "--limit", String(SCM_PR_LIST_LIMIT), "--json", "number"]);
    if (!r.ok) return null;
    try {
      const j = JSON.parse(r.stdout) as unknown;
      if (!Array.isArray(j)) return null;
      return new Set(j.map((p) => (p as { number?: unknown } | null)?.number).filter((n): n is number => typeof n === "number"));
    } catch {
      return null;
    }
  });

/**
 * UI v3 Issues: the issues of one project's repository in `state`, everyone's (`gh issue list`).
 * Never fails: a `gh` that cannot answer is the project's hint (as `prList`).
 */
export const issueList = (
  repo: ScmRepo,
  project: { readonly id: string; readonly name: string },
  state: ScmIssueListState,
  filter?: ScmIssueFilter,
): Effect.Effect<{ readonly items: readonly ScmIssueListItem[] } | { readonly hint: string }> =>
  Effect.gen(function* () {
    const whose = filter === "assigned" ? ["--assignee", "@me"] : filter === "created" ? ["--author", "@me"] : [];
    const r = yield* runGh(repo.dir, ["issue", "list", ...whose, "--state", state, "--limit", String(SCM_ISSUE_LIST_LIMIT), "--json", ISSUE_LIST_FIELDS, "--jq", ISSUE_LIST_JQ]);
    if (!r.ok) return { hint: unavailable(r).hint };
    return yield* Effect.try({ try: () => ({ items: parseIssueList(r.stdout, project) }), catch: () => null }).pipe(
      Effect.catch(() => Effect.succeed({ hint: "gh answered something unreadable" })),
    );
  });

/** P8b "Add to board": one issue of the project's repository (`gh issue view`), for its card. */
export const issueView = (repo: ScmRepo, number: number) =>
  Effect.gen(function* () {
    const r = yield* runGh(repo.dir, ["issue", "view", String(number), "--json", ISSUE_VIEW_FIELDS]);
    if (!r.ok) return yield* Effect.fail(refused("gh", unavailable(r).hint));
    const issue = yield* Effect.try({ try: () => parseIssueView(r.stdout), catch: () => null }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (issue === null) return yield* Effect.fail(refused("gh", "gh answered something unreadable"));
    return issue;
  });

const readable = (branch: string) => {
  const leaf = branch.split("/").at(-1) ?? branch;
  const words = leaf.replace(/[-_]+/g, " ").trim();
  return words === "" ? branch : `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;
};

/** A title and body drafted from the branch: its commits since the base and a diffstat. */
export const prDraft = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const facts = yield* branchFacts(repo);
    if (facts === null) return yield* Effect.fail(refused("no-upstream", "Check out a branch first"));
    const baseRef = (yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `${facts.upstream.split("/")[0] || "origin"}/${facts.base}`]).pipe(
      Effect.catch(() => Effect.succeed("")),
    )) || facts.base;
    const subjects = (yield* scmRead(repo, ["log", "--no-merges", "--format=%s", `${baseRef}..HEAD`, "--"]).pipe(Effect.catch(() => Effect.succeed(""))))
      .split("\n")
      .filter((l) => l.trim() !== "");
    const stat = (yield* scmRead(repo, ["diff", "--no-color", "--stat=100", `${baseRef}...HEAD`, "--"]).pipe(Effect.catch(() => Effect.succeed("")))).trim();
    const title = subjects.length === 1 ? (subjects[0] ?? "") : readable(facts.branch);
    const body = [
      subjects.length > 0 ? `## Changes\n\n${subjects.reverse().map((s) => `- ${s}`).join("\n")}` : "",
      stat === "" ? "" : `\n\n<details><summary>Files</summary>\n\n\`\`\`\n${stat}\n\`\`\`\n</details>`,
    ].join("");
    return { title, body: body.trim(), base: facts.base };
  });

/** `gh pr create` for the current branch; refused unless it is pushed and not the base. */
export const prCreate = (repo: ScmRepo, input: { readonly title: string; readonly body: string; readonly draft: boolean; readonly base: string }) =>
  Effect.gen(function* () {
    const facts = yield* branchFacts(repo);
    if (facts === null) return yield* Effect.fail(refused("no-upstream", "Check out a branch first"));
    const title = input.title.trim();
    if (title === "") return yield* Effect.fail(refused("empty-message", "Give the pull request a title"));
    if (title.length > 256 || input.body.length > SCM_MESSAGE_MAX) return yield* Effect.fail(refused("not-allowed", "The title or description is too long"));
    if (!isPlainBranchName(input.base)) return yield* Effect.fail(refused("not-allowed", "That is not a valid base branch"));
    if (facts.branch === input.base) return yield* Effect.fail(refused("not-allowed", `${facts.branch} is the base branch; switch to a feature branch`));
    if (facts.upstream === "") return yield* Effect.fail(refused("no-upstream", "Publish the branch first"));
    if (facts.ahead > 0) return yield* Effect.fail(refused("not-allowed", "Push your commits first"));
    const args = ["pr", "create", "--head", facts.head, "--base", input.base, "--title", title, "--body-file", "-", ...(input.draft ? ["--draft"] : [])];
    const r = yield* runGh(repo.dir, args, { stdin: input.body, timeoutMs: PR_CREATE_TIMEOUT_MS });
    if (!r.ok) {
      const why = unavailable(r);
      return yield* Effect.fail(refused("gh", why.hint));
    }
    const url = (r.stdout.split("\n").map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l)).at(-1)) ?? "";
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
    return { url, number };
  });
