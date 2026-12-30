import {
  SCM_ISSUE_LIST_LIMIT,
  SCM_PR_LIST_LIMIT,
  type ScmIssueFilter,
  type ScmIssueListItem,
  type ScmIssueListState,
  type ForgePlace,
  type ScmPrAuthor,
  type ScmPrListItem,
  type ScmPrListState,
  ScmRefused,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { ISSUE_LIST_FIELDS, ISSUE_LIST_JQ, ISSUE_VIEW_FIELDS, parseIssueList, parseIssueView, parsePrList, PR_LIST_FIELDS, PR_LIST_JQ, runGh, unavailable } from "../gh.js";
import { asking, askingScm, forgeOfRemote, unavailableAt } from "../forge/index.js";
import type { Forge } from "../forge/types.js";
import { scmReadValue, type ScmRepo } from "./scm-service.js";

/*
 * The Git page's Pull requests and Issues, through `gh` on the project checkout, or for a repository
 * that lives elsewhere through that place (`../forge`). Read only, except
 * reading one issue for "Add to board".
 */

const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });

/** Where the repository lives, when that is not GitHub. */
export const forgeOf = (repo: ScmRepo): Effect.Effect<Forge | null> =>
  scmReadValue(repo, ["config", "--get", "remote.origin.url"]).pipe(
    Effect.flatMap((url) => Effect.promise(() => forgeOfRemote(url))),
    Effect.orElseSucceed(() => null),
  );

type Unavailable = { readonly hint: string; readonly connect?: ForgePlace };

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
): Effect.Effect<{ readonly items: readonly ScmPrListItem[] } | Unavailable> =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      return yield* asking(() => forge.pulls(state, author === "me")).pipe(
        Effect.map((found) => ({ items: found.map((p): ScmPrListItem => ({ ...p, projectId: project.id, projectName: project.name, byAgent: agentBranches.has(p.head) })) })),
        Effect.catch((e) => Effect.succeed(unavailableAt(e))),
      );
    }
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
): Effect.Effect<{ readonly items: readonly ScmIssueListItem[] } | Unavailable> =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      return yield* asking(() => forge.issues(state, filter)).pipe(
        Effect.map((found) => ({ items: found.map((i): ScmIssueListItem => ({ ...i, projectId: project.id, projectName: project.name })) })),
        Effect.catch((e) => Effect.succeed(unavailableAt(e))),
      );
    }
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
    const forge = yield* forgeOf(repo);
    if (forge !== null) return yield* askingScm(() => forge.issue(number));
    const r = yield* runGh(repo.dir, ["issue", "view", String(number), "--json", ISSUE_VIEW_FIELDS]);
    if (!r.ok) return yield* Effect.fail(refused("gh", unavailable(r).hint));
    const issue = yield* Effect.try({ try: () => parseIssueView(r.stdout), catch: () => null }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (issue === null) return yield* Effect.fail(refused("gh", "gh answered something unreadable"));
    return issue;
  });
