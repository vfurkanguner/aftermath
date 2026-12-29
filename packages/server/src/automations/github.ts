import type { EventSource, EventWho } from "@aftermath/contracts";
import { Effect } from "effect";
import { type GhResult, parsePrList, runGh, unavailable } from "../git/gh.js";
import type { NewArrival } from "./arrivals.js";

/*
 * New issues and pull requests, read with the owner's GitHub CLI (as the Git page does): the newest
 * of the repository's open ones, once a minute. Reads only.
 */

export type Gh = (cwd: string, args: readonly string[]) => Effect.Effect<GhResult>;
type IssueSource = Extract<EventSource, { kind: "issue" }>;
type PullRequestSource = Extract<EventSource, { kind: "pull-request" }>;

/** One found, with whose it is; `counts`: only things newer than the newest seen are new. */
export interface Found {
  readonly arrival: NewArrival;
  readonly author: string;
  /** GitHub's word for what the author is to the repository. */
  readonly role: string;
}
export type Look = { readonly ok: true; readonly found: ReadonlyArray<Found> } | { readonly ok: false; readonly problem: "access" | "github" | null };

const PAGE = 50;
const BODY_MAX = 8_000;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const NO_ACCESS = /HTTP 40[34]|Could not resolve to a Repository|Resource not accessible|SAML/i;

/** Why a call failed, when that stays so: a network that is down passes by itself. */
export const problemOf = (r: Extract<GhResult, { ok: false }>): "access" | "github" | null => {
  if (r.failure === "exit" && NO_ACCESS.test(r.stderr)) return "access";
  return unavailable(r).reason === "error" ? null : "github";
};

const rowsOf = (r: GhResult): ReadonlyArray<Record<string, unknown>> | null => {
  if (!r.ok) return null;
  try {
    const value = JSON.parse(r.stdout) as unknown;
    return Array.isArray(value) ? (value as Record<string, unknown>[]) : null;
  } catch {
    return null;
  }
};
const failed = (r: GhResult): Look => ({ ok: false, problem: r.ok ? null : problemOf(r) });
const placeOf = (repo: string): string => repo.split("/")[1] ?? repo;

/** The newest open issues (GitHub lists pull requests among them: left out). */
export const lookForIssues = (gh: Gh, cwd: string, source: IssueSource): Effect.Effect<Look> => {
  const label = source.label === null ? "" : `&labels=${encodeURIComponent(source.label)}`;
  const jq = `map(select(.pull_request == null) | {number, title, url: .html_url, body: ((.body // "")[0:${BODY_MAX}]), login: .user.login, role: .author_association, at: .created_at})`;
  return gh(cwd, ["api", `repos/${source.repo}/issues?state=open&sort=created&direction=desc&per_page=${PAGE}${label}`, "--jq", jq]).pipe(
    Effect.map((r): Look => {
      const rows = rowsOf(r);
      if (rows === null) return failed(r);
      return {
        ok: true,
        found: rows.map((i) => ({
          author: str(i.login),
          role: str(i.role),
          arrival: { dedupe: `issue:${Number(i.number)}`, kind: "issue", who: str(i.login), title: str(i.title), body: str(i.body), place: placeOf(source.repo), number: Number(i.number), url: str(i.url), at: Date.parse(str(i.at)) || 0 },
        })),
      };
    }),
  );
};

const PR_FIELDS = "number,url,title,body,author,isDraft,headRefOid,headRefName,baseRefName,reviewDecision,statusCheckRollup,createdAt,updatedAt";

/** The open pull requests that are as the automation waits for: each under a key of its commit. */
export const lookForPullRequests = (gh: Gh, cwd: string, source: PullRequestSource): Effect.Effect<Look> =>
  gh(cwd, ["pr", "list", "-R", source.repo, "--state", "open", "--limit", String(PAGE), "--json", PR_FIELDS, "--jq", `map(.body |= ((. // "")[0:${BODY_MAX}]))`]).pipe(
    Effect.map((r): Look => {
      const rows = rowsOf(r);
      if (rows === null) return failed(r);
      const facts = parsePrList(JSON.stringify(rows), { id: "", name: "" }, new Set());
      const found: Found[] = [];
      for (const [n, pr] of facts.entries()) {
        const row = rows[n]!;
        const [sha, branch] = [str(row.headRefOid), pr.head];
        const is = source.when === "opened" || (source.when === "check-fails" ? pr.checks === "failing" : pr.reviewDecision === "CHANGES_REQUESTED");
        if (!is || (source.skipDrafts && pr.isDraft)) continue;
        const what = source.when === "opened" ? "" : source.when === "check-fails" ? "A check failed. " : "Changes were requested. ";
        found.push({
          author: pr.author ?? "",
          role: "",
          arrival: {
            dedupe: source.when === "opened" ? `opened:${pr.number}` : `${source.when}:${pr.number}:${sha}`,
            kind: "pull-request",
            who: pr.author ?? "",
            title: pr.title,
            body: `${what}Branch ${branch}.${source.when === "opened" && str(row.body) !== "" ? `\n\n${str(row.body)}` : ""}`,
            place: placeOf(source.repo),
            number: pr.number,
            url: pr.url,
            at: Date.parse(str(source.when === "opened" ? row.createdAt : row.updatedAt)) || 0,
          },
        });
      }
      return { ok: true, found };
    }),
  );

/** People with a role in the repository. A pull request's list does not say it: `isMember` asks. */
const ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const isMember = (gh: Gh, cwd: string, repo: string, login: string): Effect.Effect<boolean> =>
  /^[A-Za-z0-9-]+(\[bot\])?$/.test(login) ? gh(cwd, ["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}`, "--silent"]).pipe(Effect.map((r) => r.ok)) : Effect.succeed(false);

export const mayStart = (gh: Gh, cwd: string, repo: string, who: EventWho, found: Found, me: string): Effect.Effect<boolean> => {
  if (found.author === me || who === "everyone") return Effect.succeed(true);
  if (who === "me") return Effect.succeed(false);
  return found.role === "" ? isMember(gh, cwd, repo, found.author) : Effect.succeed(ROLES.has(found.role));
};

/** Who the GitHub CLI is signed in as; empty when it does not say. */
export const whoAmI = (gh: Gh, cwd: string): Effect.Effect<string> => gh(cwd, ["api", "user", "--jq", ".login"]).pipe(Effect.map((r) => (r.ok ? r.stdout.trim() : "")));

/** The project's repository on GitHub, and its labels. */
export const readRepository = (gh: Gh, cwd: string): Effect.Effect<{ readonly repo: string | null; readonly problem: "github" | "access" | null; readonly labels: ReadonlyArray<string> }> =>
  Effect.gen(function* () {
    const r = yield* gh(cwd, ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
    const repo = r.ok ? r.stdout.trim() : "";
    if (!r.ok || repo === "") return { repo: null, problem: r.ok ? null : problemOf(r), labels: [] };
    const labels = yield* gh(cwd, ["api", `repos/${repo}/labels?per_page=100`, "--jq", ".[].name"]);
    return { repo, problem: null, labels: labels.ok ? labels.stdout.split("\n").filter((l) => l !== "") : [] };
  });

export const gh: Gh = (cwd, args) => runGh(cwd, args);
