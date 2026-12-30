import type { ScmMergeMethod, ScmPrCheck, ScmPrRemark } from "@aftermath/contracts";
import { type Client, jsonOf } from "./client.js";
import { type Forge, ForgeError, type ForgePerson, type ForgePull, type ForgeStanding, type Json, list, type Me, num, obj, rollup, str, webUrl } from "./types.js";

/* Bitbucket Cloud, API 2.0. It has no command of its own to sign in with, and no issues any more. */

const LIST = 50;
const PAGE = 100;
const PAGES = 5;
const BODY_MAX = 8_000;
const MERGE_TIMEOUT_MS = 90_000;
const SETTLED_MS = 5 * 60_000;
const AT_ONCE = 6;
const PIPELINE_URL = /\/pipelines\/results\/(\d{1,20})(?:$|[/?#])/;

const values = (v: unknown): Json[] => list(obj(v).values);
const person = (v: unknown): ForgePerson => ({ login: str(obj(v).nickname) || str(obj(v).display_name), name: str(obj(v).display_name) });
const idOf = (v: unknown): string => str(obj(v).uuid);
const prState = (p: Json): string => (str(p.state) === "MERGED" ? "MERGED" : str(p.state) === "OPEN" ? "OPEN" : "CLOSED");
const branchOf = (end: unknown): string => str(obj(obj(end).branch).name);
const repoOf = (end: unknown): string => str(obj(obj(end).repository).full_name);

const CHECK: Readonly<Record<string, ScmPrCheck["state"]>> = { SUCCESSFUL: "passed", FAILED: "failed", STOPPED: "failed" };
/** A pull request's build statuses as checks (pure): Bitbucket's own pipelines and other services'. */
export const checksOf = (statuses: ReadonlyArray<Json>): ScmPrCheck[] =>
  statuses.map((s) => {
    const url = webUrl(s.url);
    const run = url.startsWith("https://bitbucket.org/") ? PIPELINE_URL.exec(url)?.[1] : undefined;
    return { name: str(s.name) || str(s.key) || "Check", state: CHECK[str(s.state)] ?? "running", url, ...(run === undefined ? {} : { runId: run }) };
  });

/** Reviewers, and anybody else who said something about it (pure). */
const reviewersOf = (p: Json) =>
  list(p.participants)
    .map((v) => ({ ...person(v.user), id: idOf(v.user), asked: str(v.role) === "REVIEWER", said: str(v.state) }))
    .filter((v) => v.asked || v.said !== "")
    .map((v) => ({ login: v.login, name: v.name, id: v.id, state: v.said === "approved" ? "APPROVED" : v.said === "changes_requested" ? "CHANGES_REQUESTED" : "REQUESTED" }))
    .sort((a, b) => Number(a.state === "REQUESTED") - Number(b.state === "REQUESTED"));
const decisionOf = (reviewers: ReadonlyArray<{ readonly state: string }>): string => {
  const said = reviewers.map((r) => r.state);
  return said.includes("CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : said.includes("APPROVED") ? "APPROVED" : said.includes("REQUESTED") ? "REVIEW_REQUIRED" : "";
};

const METHOD: Readonly<Record<string, ScmMergeMethod>> = {
  merge_commit: "merge",
  squash: "squash",
  squash_fast_forward: "squash",
  fast_forward: "rebase",
  rebase_fast_forward: "rebase",
  rebase_merge: "rebase",
};
interface Strategies {
  readonly methods: ScmMergeMethod[];
  /** Bitbucket's own word for one of `methods`. */
  readonly of: (m: ScmMergeMethod) => string | undefined;
}
/** The base branch's ways to merge, its default first (pure). */
export const strategiesOf = (p: Json): Strategies => {
  const branch = obj(obj(p.destination).branch);
  const usual = str(branch.default_merge_strategy);
  const all = Array.isArray(branch.merge_strategies) ? branch.merge_strategies.map(str).filter((s) => METHOD[s] !== undefined) : [];
  const ways = [...(all.includes(usual) ? [usual] : []), ...all.filter((s) => s !== usual)];
  return { methods: ways.length === 0 ? ["merge"] : [...new Set(ways.map((s) => METHOD[s]!))], of: (m) => ways.find((s) => METHOD[s] === m) };
};

/** What Bitbucket itself would check before a merge (pure). Absent: the merge says it. */
export const mergeabilityOf = (checks: ReadonlyArray<Json>): { readonly mergeable: string; readonly blocked: boolean } => {
  const conflict = checks.some((c) => str(c.type) === "git_mergeability_check" && str(c.reason) === "conflicts" && c.blocking === true);
  return { mergeable: conflict ? "CONFLICTING" : "MERGEABLE", blocked: checks.some((c) => c.blocking === true && !["git_mergeability_check", "pullrequest_state_check"].includes(str(c.type))) };
};

const eachOf = async <A, B>(items: ReadonlyArray<A>, f: (a: A) => Promise<B>): Promise<B[]> => {
  const out: B[] = [];
  for (let i = 0; i < items.length; i += AT_ONCE) out.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(f))));
  return out;
};

interface Facts {
  readonly checks: ScmPrCheck[];
  readonly additions: number;
  readonly deletions: number;
}
/** Checks that still run are asked again after this long. */
const RUNNING_MS = 45_000;
/** What a commit's changes and settled checks were: Bitbucket counts every request against an hour's allowance. */
const settled = new Map<string, { readonly at: number; readonly facts: Facts }>();

const ROW = ["id", "title", "state", "draft", "author", "source", "destination", "participants", "comment_count", "updated_on", "created_on", "links.html"].map((f) => `values.${f}`).join(",");

export const bitbucket = (opts: { readonly client: Client; readonly host: string; readonly name: string; readonly path: string }): Forge => {
  const { client, host, name, path } = opts;
  const [workspace = "", slug = ""] = path.split("/");
  const root = `repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}`;
  const pr = (number: number) => `${root}/pullrequests/${number}`;
  const get = async (at: string, query?: Record<string, string | number | undefined>) => jsonOf(name, await client(at, query === undefined ? {} : { query }));
  /** Every page of a list, up to a limit; `whole`: there was no more. */
  const all = async (at: string, query: Record<string, string | number | undefined> = {}): Promise<{ readonly rows: Json[]; readonly whole: boolean }> => {
    const rows: Json[] = [];
    // Some lists count their pages, others give a word for the next one: taken from `next`, whose address is not followed.
    let from: Record<string, string> = {};
    for (let i = 0; i < PAGES; i++) {
      const got = obj(await get(at, { pagelen: PAGE, ...query, ...from }));
      rows.push(...values(got));
      const next = URL.canParse(str(got.next)) ? new URL(str(got.next)).searchParams : null;
      from = Object.fromEntries(["page", "ctx"].flatMap((k) => (next?.has(k) === true ? [[k, next.get(k)!]] : [])));
      if (Object.keys(from).length === 0) return { rows, whole: true };
    }
    return { rows, whole: false };
  };
  /** What one pull request does not show (its branch or fork is gone) must not cost the page or the list. */
  const orNone =
    <A>(none: A) =>
    (e: unknown): A => {
      if (e instanceof ForgeError && (e.why === "access" || e.why === "refused")) return none;
      throw e;
    };
  const pull = async (number: number) => obj(await get(pr(number)));
  const statuses = async (number: number) => checksOf((await all(`${pr(number)}/statuses`)).rows);
  /** The branch's newest commit in full: the pull request itself gives only its first characters. */
  const headSha = async (number: number) => str(values(await get(`${pr(number)}/commits`, { pagelen: 1 }))[0]?.hash);
  const mergeability = async (p: Json) =>
    prState(p) !== "OPEN"
      ? { mergeable: "MERGEABLE", blocked: false }
      : all(`${pr(num(p.id))}/mergeability/checks`).then(
          (c) => mergeabilityOf(c.rows),
          (e: unknown) => {
            if (e instanceof ForgeError && (e.why === "offline" || e.why === "account")) throw e;
            return { mergeable: "MERGEABLE", blocked: false };
          },
        );
  const factsOf = async (p: Json): Promise<Facts> => {
    const key = `${host}/${path}#${num(p.id)}@${str(obj(obj(p.source).commit).hash)}@${str(obj(obj(p.destination).commit).hash)}`;
    const kept = settled.get(key);
    if (kept !== undefined && Date.now() - kept.at < SETTLED_MS) return kept.facts;
    const [checks, stat] = await Promise.all([statuses(num(p.id)).catch(orNone([])), kept === undefined ? all(`${pr(num(p.id))}/diffstat`, { fields: "next,values.lines_added,values.lines_removed" }).catch(orNone({ rows: [], whole: true })) : null]);
    const sum = (k: string) => (stat?.rows ?? []).reduce((n, f) => n + num(f[k]), 0);
    const facts: Facts = { checks, additions: kept?.facts.additions ?? sum("lines_added"), deletions: kept?.facts.deletions ?? sum("lines_removed") };
    if (settled.size > 2_000) settled.clear();
    // Checks that still run are asked again sooner; what changed stays the same.
    settled.set(key, { at: Date.now() - (checks.length > 0 && rollup(checks).checks !== "pending" ? 0 : SETTLED_MS - RUNNING_MS), facts });
    return facts;
  };
  const me = async (): Promise<Me> => {
    const u = obj(await get("user"));
    if (idOf(u) === "") throw new ForgeError("unreadable", `${name} answered something unreadable`);
    return { ...person(u), id: idOf(u) };
  };
  const members = async () => (await all(`workspaces/${encodeURIComponent(workspace)}/members`)).rows.map((m) => obj(m.user));
  const rowOf = (p: Json, facts: Facts, self: string): ForgePull => {
    const reviewers = reviewersOf(p);
    const author = person(p.author);
    return {
      number: num(p.id),
      url: webUrl(obj(obj(p.links).html).href),
      title: str(p.title),
      head: branchOf(p.source),
      base: branchOf(p.destination),
      prState: prState(p),
      isDraft: p.draft === true,
      reviewDecision: decisionOf(reviewers),
      mergeable: "UNKNOWN",
      ...rollup(facts.checks),
      additions: facts.additions,
      deletions: facts.deletions,
      updatedAt: str(p.updated_on),
      createdAt: str(p.created_on),
      author: author.login,
      ...(author.name === "" ? {} : { authorName: author.name }),
      comments: num(p.comment_count),
      reviewers: reviewers.map((r) => r.login),
      reviewRequested: reviewers.some((r) => r.id === self && r.state === "REQUESTED"),
    };
  };
  const none: Facts = { checks: [], additions: 0, deletions: 0 };
  const noIssues = (): never => {
    throw new ForgeError("refused", `${name} has no issues any more. They live in Jira`);
  };

  return {
    kind: "bitbucket",
    host,
    name,
    path,
    me,
    pulls: async (state, mine) => {
      const self = (await me()).id;
      const states = state === "open" ? 'state="OPEN"' : state === "merged" ? 'state="MERGED"' : '(state="DECLINED" OR state="SUPERSEDED")';
      const found = values(await get(`${root}/pullrequests`, { q: mine ? `${states} AND author.uuid="${self}"` : states, sort: "-updated_on", pagelen: LIST, fields: ROW }));
      return eachOf(found, async (p) => rowOf(p, state === "open" ? await factsOf(p) : none, self));
    },
    issues: async () => noIssues(),
    issue: async () => noIssues(),
    view: async (number) => {
      const p = await pull(number);
      const [checks, comments, commits, stat, may] = await Promise.all([
        statuses(number).catch(orNone([])),
        all(`${pr(number)}/comments`),
        all(`${pr(number)}/commits`).catch(orNone({ rows: [], whole: true })),
        get(`${pr(number)}/diffstat`, { pagelen: 1, fields: "size" }).catch(orNone({})),
        mergeability(p),
      ]);
      const author = person(p.author);
      const opened: ScmPrRemark = { ...author, kind: "opened", body: str(p.description), at: str(p.created_on) };
      const said = [
        ...comments.rows
          .filter((c) => c.deleted !== true && c.pending !== true)
          .map((c): ScmPrRemark => ({ ...person(c.user), kind: "comment", body: str(obj(c.content).raw), at: str(c.created_on) })),
        ...list(p.participants)
          .filter((v) => str(v.state) !== "")
          .map((v): ScmPrRemark => ({ ...person(v.user), kind: "review", review: str(v.state) === "approved" ? "APPROVED" : "CHANGES_REQUESTED", body: "", at: str(v.participated_on) })),
      ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      return {
        number: num(p.id),
        url: webUrl(obj(obj(p.links).html).href),
        title: str(p.title),
        ...author,
        head: branchOf(p.source),
        base: branchOf(p.destination),
        headSha: str(commits.rows[0]?.hash),
        fork: repoOf(p.source) !== repoOf(p.destination),
        prState: prState(p),
        isDraft: p.draft === true,
        ...may,
        createdAt: str(p.created_on),
        remarks: [opened, ...said],
        checks,
        reviewers: reviewersOf(p).map(({ login, name: called, state }) => ({ login, name: called, state })),
        files: num(obj(stat).size),
        commits: commits.rows
          .map((c) => ({
            sha: str(c.hash),
            subject: str(c.message).split("\n")[0] ?? "",
            author: person(obj(c.author).user).name || str(obj(c.author).raw).replace(/\s*<[^>]*>$/, ""),
            at: str(c.date),
          }))
          .reverse(),
        methods: strategiesOf(p).methods,
      };
    },
    patch: async (number) => client(`${pr(number)}/diff`, { timeoutMs: MERGE_TIMEOUT_MS }),
    merge: async ({ number, headSha: sha, method, deleteBranch }) => {
      const p = await pull(number);
      // Bitbucket's merge takes no commit to match: it is compared right before.
      if ((await headSha(number)) !== sha) throw new ForgeError("refused", "The pull request changed; open it again");
      const strategy = strategiesOf(p).of(method);
      const a = await client(`${pr(number)}/merge`, {
        method: "POST",
        act: true,
        timeoutMs: MERGE_TIMEOUT_MS,
        body: { type: "pullrequest_merge_parameters", close_source_branch: deleteBranch, ...(strategy === undefined ? {} : { merge_strategy: strategy }) },
      });
      if (a.status === 202) return `#${number} merges as soon as ${name} is done with it`;
      return deleteBranch ? `Merged #${number} and deleted ${branchOf(p.source)}` : `Merged #${number}`;
    },
    log: async (runId) => {
      const steps = (await all(`${root}/pipelines/${runId}/steps`)).rows;
      const failed = steps.filter((s) => ["FAILED", "ERROR"].includes(str(obj(obj(s.state).result).name)));
      const logs = await Promise.all(
        failed.map(async (s) => ({ name: str(s.name), ...(await client(`${root}/pipelines/${runId}/steps/${encodeURIComponent(idOf(s))}/log`, { timeoutMs: MERGE_TIMEOUT_MS, accept: [404] })) })),
      );
      const told = logs.filter((l) => l.status !== 404);
      return { cut: told.some((l) => l.cut), text: told.map((l) => (told.length > 1 && l.name !== "" ? `${l.name}\n${l.text}` : l.text)).join("\n\n") };
    },
    // There is no "run it again" in its API: a new pipeline of the same kind on the same commit.
    rerun: async (runId) => {
      const target = obj(obj(await get(`${root}/pipelines/${runId}`)).target);
      const commit = (c: unknown) => ({ type: "commit", hash: str(obj(c).hash) });
      const selector = obj(target.selector);
      const same = {
        type: str(target.type),
        ...(target.selector === undefined || target.selector === null ? {} : { selector: { type: str(selector.type), ...(str(selector.pattern) === "" ? {} : { pattern: str(selector.pattern) }) } }),
        ...(target.commit === undefined ? {} : { commit: commit(target.commit) }),
        ...(str(target.type) === "pipeline_pullrequest_target"
          ? { source: str(target.source), destination: str(target.destination), destination_commit: { hash: str(obj(target.destination_commit).hash) }, pullrequest: { id: num(obj(target.pullrequest).id) } }
          : str(target.ref_name) === ""
            ? {}
            : { ref_type: str(target.ref_type), ref_name: str(target.ref_name) }),
      };
      await client(`${root}/pipelines`, { method: "POST", act: true, body: { target: same } });
    },
    standing: async (number): Promise<ForgeStanding> => {
      const p = await pull(number);
      const [checks, sha, may] = await Promise.all([statuses(number), headSha(number), mergeability(p)]);
      const at = prState(p) === "MERGED" ? Date.parse(str(p.updated_on)) : Number.NaN;
      return { state: prState(p), headSha: sha, ...may, mergedAt: Number.isFinite(at) ? at : null, checks };
    },
    // They are the base branch's, which only a pull request into it tells: its newest one.
    methods: async () => {
      const newest = values(await get(`${root}/pullrequests`, { q: 'state="OPEN"', sort: "-updated_on", pagelen: 1, fields: "values.destination.branch.*" }))[0];
      return newest === undefined ? ["merge"] : strategiesOf(newest).methods;
    },
    defaultBranch: async () => str(obj(obj(await get(root, { fields: "mainbranch" })).mainbranch).name) || "main",
    openPull: async (head) => {
      const found = values(await get(`${root}/pullrequests`, { q: `state="OPEN" AND source.branch.name=${JSON.stringify(head)}`, pagelen: 20 })).find((p) => repoOf(p.source) === repoOf(p.destination));
      return found === undefined ? null : { number: num(found.id), url: webUrl(obj(obj(found.links).html).href) };
    },
    people: async () => (await members()).map(person),
    create: async (n) => {
      const known = n.reviewers.length === 0 ? [] : await members();
      const reviewers = n.reviewers.map((login) => {
        const found = known.filter((u) => person(u).login === login);
        if (found.length !== 1) throw new ForgeError("refused", found.length === 0 ? `${name} knows nobody called ${login} here` : `More than one person here is called ${login}. Pick the reviewer on ${name}`);
        return { uuid: idOf(found[0]) };
      });
      const p = obj(
        jsonOf(
          name,
          await client(`${root}/pullrequests`, {
            method: "POST",
            act: true,
            timeoutMs: MERGE_TIMEOUT_MS,
            body: { title: n.title, description: n.body, draft: n.draft, source: { branch: { name: n.head } }, destination: { branch: { name: n.base } }, ...(reviewers.length === 0 ? {} : { reviewers }) },
          }),
        ),
      );
      return { number: num(p.id), url: webUrl(obj(obj(p.links).html).href) };
    },
    merged: async (number) => {
      const [p, commits] = await Promise.all([pull(number), all(`${pr(number)}/commits`)]);
      return { title: str(p.title), base: branchOf(p.destination), tip: str(obj(p.merge_commit).hash), subjects: commits.rows.map((c) => str(c.message).split("\n")[0] ?? "").reverse(), whole: commits.whole };
    },
    labels: async () => [],
    newIssues: async () => noIssues(),
    newPulls: async (withFacts) => {
      const found = values(await get(`${root}/pullrequests`, { q: 'state="OPEN"', sort: "-created_on", pagelen: LIST, fields: `${ROW},values.description` }));
      return eachOf(found, async (p) => ({
        number: num(p.id),
        title: str(p.title),
        url: webUrl(obj(obj(p.links).html).href),
        body: str(p.description).slice(0, BODY_MAX),
        author: person(p.author).login,
        // Anybody can take another's nickname there.
        authorId: idOf(p.author),
        at: str(p.created_on),
        updatedAt: str(p.updated_on),
        sha: str(obj(obj(p.source).commit).hash),
        branch: branchOf(p.source),
        isDraft: p.draft === true,
        failing: withFacts && rollup((await factsOf(p)).checks).checks === "failing",
        changesRequested: decisionOf(reviewersOf(p)) === "CHANGES_REQUESTED",
      }));
    },
    isMember: async (id) => /^\{[0-9a-f-]{36}\}$/i.test(id) && (await client(`workspaces/${encodeURIComponent(workspace)}/members/${encodeURIComponent(id)}`, { accept: [404] })).status === 200,
  };
};
