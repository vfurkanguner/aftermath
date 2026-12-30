import type { EventSource, EventSources, EventWho, PullRequestWhen } from "@aftermath/contracts";
import { Effect } from "effect";
import { type GhResult, parsePrList, runGh, unavailable } from "../git/gh.js";
import { asking, forgeOfFolder, loginChanges, NotConnected } from "../git/forge/index.js";
import type { Forge, ForgeError, ForgeNews } from "../git/forge/types.js";
import type { NewArrival } from "./arrivals.js";

/*
 * New issues and pull requests, read with the owner's GitHub CLI (as the Git page does), or where
 * the repository lives besides GitHub: the newest of its open ones, once a minute. Reads only.
 */

export type Gh = (cwd: string, args: readonly string[]) => Effect.Effect<GhResult>;
type IssueSource = Extract<EventSource, { kind: "issue" }>;
type PullRequestSource = Extract<EventSource, { kind: "pull-request" }>;

/** One found, with whose it is. */
export interface Found {
  readonly arrival: NewArrival;
  /** Who opened it, by a name nobody else can take. */
  readonly author: string;
  /** GitHub's word for what the author is to the repository. */
  readonly role: string;
  /** When it last changed (an issue): an old one that did not is no news. */
  readonly changedAt?: number;
  /** Still a draft: kept in mind, so it is news once it is ready. */
  readonly draft?: true;
}
/** `listed`: the numbers of all the pull requests in the answer, fitting or not. */
export type Look = { readonly ok: true; readonly found: ReadonlyArray<Found>; readonly listed?: ReadonlyArray<number> } | { readonly ok: false; readonly problem: "access" | "github" | "place" | null };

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
  const jq = `map(select(.pull_request == null) | {number, title, url: .html_url, body: ((.body // "")[0:${BODY_MAX}]), login: .user.login, role: .author_association, at: .created_at, updated: .updated_at})`;
  return gh(cwd, ["api", `repos/${source.repo}/issues?state=open&sort=created&direction=desc&per_page=${PAGE}${label}`, "--jq", jq]).pipe(
    Effect.map((r): Look => {
      const rows = rowsOf(r);
      if (rows === null) return failed(r);
      return {
        ok: true,
        found: rows.map((i) => ({
          author: str(i.login),
          role: str(i.role),
          changedAt: Date.parse(str(i.updated)) || 0,
          arrival: { dedupe: `issue:${Number(i.number)}`, kind: "issue", who: str(i.login), title: str(i.title), body: str(i.body), place: placeOf(source.repo), number: Number(i.number), url: str(i.url), at: Date.parse(str(i.at)) || 0 },
        })),
      };
    }),
  );
};

const PR_FIELDS = "number,url,title,body,author,isDraft,headRefOid,headRefName,baseRefName,reviewDecision,statusCheckRollup,createdAt,updatedAt";

/** What a pull request tells an automation, each time once: under a key of its commit but for the first. */
const pullRequestNews = (when: PullRequestWhen, p: { readonly number: number; readonly sha: string; readonly branch: string; readonly body: string; readonly at: string; readonly updatedAt: string }) => {
  const what = when === "opened" ? "" : when === "check-fails" ? "A check failed. " : "Changes were requested. ";
  return {
    dedupe: when === "opened" ? `opened:${p.number}` : `${when}:${p.number}:${p.sha}`,
    body: `${what}Branch ${p.branch}.${when === "opened" && p.body !== "" ? `\n\n${p.body}` : ""}`,
    at: Date.parse(when === "opened" ? p.at : p.updatedAt) || 0,
  };
};

const draftKey = (number: number): string => `draft:${number}`;
/** Whether it was a draft when it was seen. */
export const wasDraft = (known: ReadonlySet<string>, number: number | undefined): boolean => number !== undefined && known.has(draftKey(number));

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
        const is = source.when === "opened" || (source.when === "check-fails" ? pr.checks === "failing" : pr.reviewDecision === "CHANGES_REQUESTED");
        const draft = source.skipDrafts && pr.isDraft;
        if (!is || (draft && source.when !== "opened")) continue;
        found.push({
          author: pr.author ?? "",
          role: "",
          ...(draft ? { draft } : {}),
          arrival: {
            ...pullRequestNews(source.when, { number: pr.number, sha: str(row.headRefOid), branch: pr.head, body: str(row.body), at: str(row.createdAt), updatedAt: str(row.updatedAt) }),
            ...(draft ? { dedupe: draftKey(pr.number) } : {}),
            kind: "pull-request",
            who: pr.author ?? "",
            title: pr.title,
            place: placeOf(source.repo),
            number: pr.number,
            url: pr.url,
          },
        });
      }
      return { ok: true, found, listed: facts.map((p) => p.number) };
    }),
  );

/** People with a role in the repository. A pull request's list does not say it: the pull request itself does. */
const ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const roleOf = (gh: Gh, cwd: string, repo: string, number: number): Effect.Effect<string | null> =>
  gh(cwd, ["api", `repos/${repo}/pulls/${number}`, "--jq", ".author_association"]).pipe(Effect.map((r) => (r.ok && r.stdout.trim() !== "" ? r.stdout.trim() : null)));

/** Null: it could not be asked now. */
export const mayStart = (gh: Gh, cwd: string, repo: string, who: EventWho, found: Found, me: string): Effect.Effect<boolean | null> => {
  if (found.author === me || who === "everyone") return Effect.succeed(true);
  if (who === "me") return Effect.succeed(false);
  return found.role === "" ? roleOf(gh, cwd, repo, found.arrival.number ?? 0).pipe(Effect.map((role) => (role === null ? null : ROLES.has(role)))) : Effect.succeed(ROLES.has(found.role));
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

/** Where a project's issues and pull requests are read, and who is who there. */
export interface Reader {
  /** Whose answers `whoAmI` are: one per place. */
  readonly at: string;
  readonly look: (source: IssueSource | PullRequestSource) => Effect.Effect<Look>;
  readonly whoAmI: Effect.Effect<string>;
  readonly mayStart: (repo: string, who: EventWho, found: Found, me: string) => Effect.Effect<boolean | null>;
  readonly repository: Effect.Effect<Pick<EventSources, "repo" | "repoProblem" | "labels" | "place">>;
}

const byGithub = (run: Gh, cwd: string): Reader => ({
  at: "github",
  look: (source) => (source.kind === "issue" ? lookForIssues(run, cwd, source) : lookForPullRequests(run, cwd, source)),
  whoAmI: whoAmI(run, cwd),
  mayStart: (repo, who, found, me) => mayStart(run, cwd, repo, who, found, me),
  repository: readRepository(run, cwd).pipe(Effect.map(({ repo, problem, labels }) => ({ repo, repoProblem: problem, labels }))),
});

/** Why a place could not be read, when that stays so (as `problemOf`). */
const problemAt = (e: ForgeError): "access" | "place" | null => (e.why === "account" ? "place" : e.why === "access" ? "access" : null);
const newsOf = (n: ForgeNews, repo: string): Omit<NewArrival, "dedupe" | "kind" | "body" | "at"> => ({
  who: n.author,
  title: n.title,
  place: repo.split("/").at(-1) ?? repo,
  number: n.number,
  url: n.url,
});

const byForge = (forge: Forge): Reader => {
  const place = { kind: forge.kind, host: forge.host, name: forge.name };
  return {
    at: `${forge.host}#${loginChanges()}`,
    look: (source) => {
      // The project's repository is another one by now.
      if (source.repo.toLowerCase() !== forge.path) return Effect.succeed({ ok: false, problem: "access" });
      const read =
        source.kind === "issue"
          ? asking(() => forge.newIssues(source.label)).pipe(
              Effect.map((rows) =>
                rows.map((n): Found => ({ author: n.authorId, role: "", changedAt: Date.parse(n.updatedAt) || 0, arrival: { ...newsOf(n, source.repo), dedupe: `issue:${n.number}`, kind: "issue", body: n.body, at: Date.parse(n.at) || 0 } })),
              ),
              Effect.map((found): Look => ({ ok: true, found })),
            )
          : asking(() => forge.newPulls(source.when !== "opened")).pipe(
              Effect.map((rows): Look => ({
                ok: true,
                listed: rows.map((p) => p.number),
                found: rows
                  .filter((p) => (source.when === "opened" ? true : (source.when === "check-fails" ? p.failing : p.changesRequested) && !(source.skipDrafts && p.isDraft)))
                  .map((p): Found => {
                    const draft = source.skipDrafts && p.isDraft;
                    return { author: p.authorId, role: "", ...(draft ? { draft } : {}), arrival: { ...newsOf(p, source.repo), kind: "pull-request", ...pullRequestNews(source.when, p), ...(draft ? { dedupe: draftKey(p.number) } : {}) } };
                  }),
              })),
            );
      return read.pipe(
        Effect.catch((e) => Effect.succeed<Look>({ ok: false, problem: problemAt(e) })),
      );
    },
    whoAmI: asking(forge.me).pipe(Effect.map((m) => m.id), Effect.orElseSucceed(() => "")),
    mayStart: (_repo, who, found, me) =>
      (me !== "" && found.author === me) || who === "everyone" ? Effect.succeed(true) : who === "me" ? Effect.succeed(false) : asking(() => forge.isMember(found.author)).pipe(Effect.orElseSucceed(() => null)),
    repository: asking(forge.labels).pipe(
      Effect.map((labels) => ({ repo: forge.path, repoProblem: null, labels: [...labels], place })),
      Effect.catch((e) =>
        Effect.succeed({ repo: e.why === "account" || e.why === "access" ? null : forge.path, repoProblem: problemAt(e), labels: [], place: e instanceof NotConnected ? e.place : place }),
      ),
    ),
  };
};

export const readerOf = (run: Gh, cwd: string): Effect.Effect<Reader> => forgeOfFolder(cwd).pipe(Effect.map((forge) => (forge === null ? byGithub(run, cwd) : byForge(forge))));
