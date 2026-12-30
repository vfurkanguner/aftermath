import type { ScmMergeMethod, ScmPrCheck, ScmPrRemark } from "@aftermath/contracts";
import { type Answer, type Ask, checked, type Client, jsonOf } from "./client.js";
import { type Forge, ForgeError, type ForgePerson, type ForgePull, type ForgeStanding, type Json, list, type Me, num, obj, rollup, str, webUrl } from "./types.js";

/* Gitea and Forgejo (Codeberg): one REST API, which GitHub's first version is close to. */

const LIST = 50;
const PAGE = 50;
const PAGES = 4;
const BODY_MAX = 8_000;
const MERGE_TIMEOUT_MS = 60_000;
/** A pull request's checks and reviews are asked again after this long, once they are settled. */
const SETTLED_MS = 5 * 60_000;
const AT_ONCE = 6;
const RECHECK_MS = 1_500;
const RETRIES = 3;
const JOB_URL = /\/actions\/runs\/(\d{1,20})\/jobs\/(\d{1,20})(?:$|[/?#])/;

const person = (v: unknown): ForgePerson => ({ login: str(obj(v).login), name: str(obj(v).full_name) });
const prState = (p: Json): string => (p.merged === true ? "MERGED" : str(p.state) === "closed" ? "CLOSED" : "OPEN");

const CHECK: Readonly<Record<string, ScmPrCheck["state"]>> = { success: "passed", warning: "passed", skipped: "skipped", failure: "failed", error: "failed" };
/** A commit's statuses as checks (pure): Gitea's own runs and any other service's. */
export const checksOf = (combined: unknown, origin: string): ScmPrCheck[] =>
  list(obj(combined).statuses).map((s) => {
    const link = str(s.target_url);
    const url = link.startsWith("/") ? `${origin}${link}` : webUrl(link);
    const job = url.startsWith(`${origin}/`) ? JOB_URL.exec(url) : null;
    return { name: str(s.context) || "Check", state: CHECK[str(s.status)] ?? "running", url, ...(job === null ? {} : { runId: job[1]!, jobId: job[2]! }) };
  });

/** Each reviewer's latest word (pure); `requested`: still waited for. */
const reviewersOf = (reviews: ReadonlyArray<Json>, requested: unknown) => {
  const latest = new Map<string, ForgePerson & { state: string }>();
  for (const r of reviews) {
    const [who, state] = [person(r.user), str(r.state)];
    if (who.login === "" || r.dismissed === true) continue;
    if (state === "REQUEST_REVIEW") latest.set(who.login, { ...who, state: "REQUESTED" });
    else if (state === "APPROVED" || state === "REQUEST_CHANGES") latest.set(who.login, { ...who, state: state === "APPROVED" ? state : "CHANGES_REQUESTED" });
    else if (state === "COMMENT" && !latest.has(who.login)) latest.set(who.login, { ...who, state: "COMMENTED" });
  }
  // Those already heard stay in this list too.
  for (const who of list(requested).map(person)) if (who.login !== "" && !latest.has(who.login)) latest.set(who.login, { ...who, state: "REQUESTED" });
  return [...latest.values()].sort((a, b) => Number(a.state === "REQUESTED") - Number(b.state === "REQUESTED"));
};
const decisionOf = (reviewers: ReadonlyArray<{ readonly state: string }>): string => {
  const said = reviewers.map((r) => r.state);
  return said.includes("CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : said.includes("APPROVED") ? "APPROVED" : said.includes("REQUESTED") ? "REVIEW_REQUIRED" : "";
};

const STYLE: Readonly<Record<string, ScmMergeMethod>> = { merge: "merge", squash: "squash", rebase: "rebase", "rebase-merge": "rebase" };
/** The ways the repository allows, its own default first (pure). */
export const methodsOf = (repo: Json): ScmMergeMethod[] => {
  const allowed = new Set<ScmMergeMethod>([
    ...(repo.allow_squash_merge === false ? [] : (["squash"] as const)),
    ...(repo.allow_merge_commits === false ? [] : (["merge"] as const)),
    ...(repo.allow_rebase === false ? [] : (["rebase"] as const)),
  ]);
  const first = STYLE[str(repo.default_merge_style)];
  return [...allowed].sort((a, b) => Number(b === first) - Number(a === first));
};

const eachOf = async <A, B>(items: ReadonlyArray<A>, f: (a: A) => Promise<B>): Promise<B[]> => {
  const out: B[] = [];
  for (let i = 0; i < items.length; i += AT_ONCE) out.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(f))));
  return out;
};

interface Facts {
  readonly checks: ScmPrCheck[];
  readonly reviews: Json[];
}
/** What the list shows of pull requests that did not change since: one request each saved. */
const settled = new Map<string, { readonly at: number; readonly facts: Facts }>();

export const gitea = (opts: { readonly client: Client; readonly host: string; readonly name: string; readonly origin: string; readonly path: string }): Forge => {
  const { client, host, name, origin, path } = opts;
  const root = `repos/${path.split("/").map(encodeURIComponent).join("/")}`;
  const get = async (at: string, query?: Record<string, string | number | undefined>) => jsonOf(name, await client(at, query === undefined ? {} : { query }));
  const pull = async (number: number) => obj(await get(`${root}/pulls/${number}`));
  const checksAt = async (sha: string) => (sha === "" ? [] : checksOf(await get(`${root}/commits/${sha}/status`, { limit: PAGE }), origin));
  const reviewsOf = async (number: number) => list(await get(`${root}/pulls/${number}/reviews`, { limit: PAGE }));
  const headSha = (p: Json) => str(obj(p.head).sha);
  const factsOf = async (p: Json): Promise<Facts> => {
    const key = `${origin}/${path}#${num(p.number)}@${headSha(p)}@${str(p.updated_at)}`;
    const kept = settled.get(key);
    if (kept !== undefined && Date.now() - kept.at < SETTLED_MS) return kept.facts;
    const [checks, reviews] = await Promise.all([checksAt(headSha(p)), reviewsOf(num(p.number))]);
    const facts = { checks, reviews };
    if (checks.length > 0 && rollup(checks).checks !== "pending") {
      if (settled.size > 2_000) settled.clear();
      settled.set(key, { at: Date.now(), facts });
    }
    return facts;
  };
  /** Right after a push it has not looked for conflicts yet, which reads as if there were some. */
  const lookedAt = async (number: number): Promise<Json> => {
    const p = await pull(number);
    if (mergeableOf(p) !== "CONFLICTING") return p;
    await new Promise((r) => setTimeout(r, RECHECK_MS));
    return pull(number);
  };
  /** An act that `status` can answer only because it is not ready yet: tried a few times. */
  const patient = async (path: string, status: number, ask: Ask, early: (a: Answer) => boolean = () => true): Promise<Answer> => {
    for (let i = 0; i < RETRIES; i++) {
      const a = await client(path, { ...ask, accept: [status] });
      if (a.status !== status) return a;
      if (!early(a)) return checked(name, a, ask);
      await new Promise((r) => setTimeout(r, RECHECK_MS));
    }
    const last = await client(path, { ...ask, accept: [status] });
    if (last.status !== status) return last;
    throw new ForgeError("refused", status === 405 ? "It has conflicts, or is still being checked for them" : `${name} does not know the branch yet. Try again in a moment`);
  };
  /** Gitea says only "not now": a conflict, or it has not looked yet. */
  const mergeableOf = (p: Json): string => (p.mergeable === true || prState(p) !== "OPEN" ? "MERGEABLE" : p.draft === true ? "UNKNOWN" : "CONFLICTING");
  /** The base's rules still hold it back. */
  const heldBack = async (p: Json, reviews: ReadonlyArray<Json>): Promise<boolean> => {
    if (prState(p) !== "OPEN") return false;
    const branch = obj(await get(`${root}/branches/${str(obj(p.base).ref).split("/").map(encodeURIComponent).join("/")}`));
    if (branch.protected !== true) return false;
    const said = reviews.filter((r) => r.official === true && r.dismissed !== true && r.stale !== true);
    const approved = new Set(said.filter((r) => str(r.state) === "APPROVED").map((r) => person(r.user).login));
    return branch.user_can_merge === false || approved.size < num(branch.required_approvals) || said.some((r) => str(r.state) === "REQUEST_CHANGES" && !approved.has(person(r.user).login));
  };
  const repo = async () => obj(await get(root));
  const me = async (): Promise<Me> => {
    const u = obj(await get("user"));
    if (str(u.login) === "") throw new ForgeError("unreadable", `${name} answered something unreadable`);
    return { ...person(u), id: str(u.login) };
  };
  /** The run and job behind a check's page are the ones the API knows by those numbers. */
  const jobOf = async (runId: string, jobId: string): Promise<void> => {
    const unknown = new ForgeError("access", `${name} gives no log here. Open the check to read it`);
    const job = await get(`${root}/actions/jobs/${jobId}`).then(obj, (e: unknown) => {
      throw e instanceof ForgeError && e.why === "access" ? unknown : e;
    });
    if (String(num(job.run_id)) !== runId) throw unknown;
  };
  const rowOf = (p: Json, facts: Facts | null, self: string): ForgePull => {
    const reviewers = reviewersOf(facts?.reviews ?? [], p.requested_reviewers);
    const author = person(p.user);
    return {
      number: num(p.number),
      url: webUrl(p.html_url),
      title: str(p.title),
      head: str(obj(p.head).ref),
      base: str(obj(p.base).ref),
      prState: prState(p),
      isDraft: p.draft === true,
      reviewDecision: decisionOf(reviewers),
      mergeable: mergeableOf(p),
      ...rollup(facts?.checks ?? []),
      additions: num(p.additions),
      deletions: num(p.deletions),
      updatedAt: str(p.updated_at),
      createdAt: str(p.created_at),
      author: author.login,
      ...(author.name === "" ? {} : { authorName: author.name }),
      comments: num(p.comments),
      reviewers: reviewers.map((r) => r.login),
      reviewRequested: reviewers.some((r) => r.login === self && r.state === "REQUESTED"),
    };
  };

  return {
    kind: "gitea",
    host,
    name,
    path,
    me,
    pulls: async (state, mine) => {
      const self = (await me()).login;
      const found = list(await get(`${root}/pulls`, { state: state === "open" ? "open" : "closed", sort: "recentupdate", limit: LIST, poster: mine ? self : undefined }));
      const wanted = found.filter((p) => state === "open" || (p.merged === true) === (state === "merged"));
      return eachOf(wanted, async (p) => rowOf(p, state === "open" ? await factsOf(p) : null, self));
    },
    issues: async (state, filter) => {
      const self = filter === undefined ? undefined : (await me()).login;
      const found = list(
        await get(`${root}/issues`, { type: "issues", state, limit: LIST, ...(filter === "assigned" ? { assigned_by: self } : filter === "created" ? { created_by: self } : {}) }),
      );
      return found.map((i) => ({
        number: num(i.number),
        url: webUrl(i.html_url),
        title: str(i.title),
        issueState: str(i.state) === "closed" ? "CLOSED" : "OPEN",
        author: person(i.user).login,
        assignees: list(i.assignees).map((a) => person(a).login),
        labels: list(i.labels).map((l) => str(l.name)),
        updatedAt: str(i.updated_at),
        createdAt: str(i.created_at),
        comments: num(i.comments),
      }));
    },
    issue: async (number) => {
      const i = obj(await get(`${root}/issues/${number}`));
      return { number: num(i.number), url: webUrl(i.html_url), title: str(i.title), body: str(i.body) };
    },
    view: async (number) => {
      const p = await lookedAt(number);
      const [checks, reviews, comments, commits, r] = await Promise.all([
        checksAt(headSha(p)),
        reviewsOf(number),
        get(`${root}/issues/${number}/comments`).then(list),
        get(`${root}/pulls/${number}/commits`, { limit: PAGE, files: "false", verification: "false" }).then(list),
        repo(),
      ]);
      const author = person(p.user);
      const opened: ScmPrRemark = { ...author, kind: "opened", body: str(p.body), at: str(p.created_at) };
      const said = [
        ...comments.map((c): ScmPrRemark => ({ ...person(c.user), kind: "comment", body: str(c.body), at: str(c.created_at) })),
        ...reviews
          .filter((v) => str(v.state) === "APPROVED" || str(v.state) === "REQUEST_CHANGES" || (str(v.state) === "COMMENT" && str(v.body) !== ""))
          .map((v): ScmPrRemark => ({
            ...person(v.user),
            kind: "review",
            review: v.dismissed === true ? "DISMISSED" : str(v.state) === "APPROVED" ? "APPROVED" : str(v.state) === "COMMENT" ? "COMMENTED" : "CHANGES_REQUESTED",
            body: str(v.body),
            at: str(v.submitted_at),
          })),
      ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      return {
        number: num(p.number),
        url: webUrl(p.html_url),
        title: str(p.title),
        ...author,
        head: str(obj(p.head).ref),
        base: str(obj(p.base).ref),
        headSha: headSha(p),
        fork: obj(p.head).repo_id !== obj(p.base).repo_id,
        prState: prState(p),
        isDraft: p.draft === true,
        mergeable: mergeableOf(p),
        blocked: await heldBack(p, reviews),
        createdAt: str(p.created_at),
        remarks: [opened, ...said],
        checks,
        reviewers: reviewersOf(reviews, p.requested_reviewers),
        files: num(p.changed_files),
        commits: commits
          .map((c) => {
            const by = obj(obj(c.commit).author);
            return { sha: str(c.sha), subject: str(obj(c.commit).message).split("\n")[0] ?? "", author: str(by.name), at: str(by.date) };
          })
          .reverse(),
        methods: methodsOf(r),
      };
    },
    patch: async (number) => client(`${root}/pulls/${number}.diff`, { timeoutMs: MERGE_TIMEOUT_MS }),
    merge: async ({ number, headSha: sha, method, deleteBranch }) => {
      // It looks at each pull request again when the base moves, and merges none meanwhile.
      const body = { do: method, head_commit_id: sha, delete_branch_after_merge: deleteBranch };
      await patient(`${root}/pulls/${number}/merge`, 405, { method: "POST", act: true, timeoutMs: MERGE_TIMEOUT_MS, body }, (a) => /try again later/i.test(a.text));
      return deleteBranch ? `Merged #${number} and deleted its branch` : `Merged #${number}`;
    },
    log: async (runId, jobId) => {
      if (jobId === undefined) throw new ForgeError("access", `${name} gives no log here. Open the check to read it`);
      await jobOf(runId, jobId);
      const log = await client(`${root}/actions/jobs/${jobId}/logs`, { timeoutMs: MERGE_TIMEOUT_MS });
      return { cut: log.cut, text: log.text.replace(/^(?:\uFEFF)?\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, "") };
    },
    rerun: async (runId) => {
      await client(`${root}/actions/runs/${runId}/rerun-failed-jobs`, { method: "POST", act: true });
    },
    standing: async (number): Promise<ForgeStanding> => {
      const p = await lookedAt(number);
      const [checks, reviews] = await Promise.all([checksAt(headSha(p)), reviewsOf(number)]);
      const at = Date.parse(str(p.merged_at));
      return { state: prState(p), headSha: headSha(p), mergeable: mergeableOf(p), blocked: await heldBack(p, reviews), mergedAt: Number.isFinite(at) ? at : null, checks };
    },
    methods: async () => methodsOf(await repo()),
    defaultBranch: async () => str((await repo()).default_branch) || "main",
    openPull: async (head) => {
      for (let page = 1; page <= PAGES; page++) {
        const found = list(await get(`${root}/pulls`, { state: "open", sort: "recentupdate", limit: PAGE, page }));
        const p = found.find((x) => str(obj(x.head).ref) === head && obj(x.head).repo_id === obj(x.base).repo_id);
        if (p !== undefined) return { number: num(p.number), url: webUrl(p.html_url) };
        if (found.length < PAGE) return null;
      }
      return null;
    },
    people: async () => list(await get(`${root}/reviewers`)).map(person),
    create: async (n) => {
      // A branch is known there a moment after its push; until then it is "not found".
      const made = await patient(`${root}/pulls`, 404, {
        method: "POST",
        act: true,
        timeoutMs: MERGE_TIMEOUT_MS,
        body: { head: n.head, base: n.base, title: n.draft && !/^(?:wip:|\[wip\])/i.test(n.title) ? `WIP: ${n.title}` : n.title, body: n.body, ...(n.reviewers.length === 0 ? {} : { reviewers: n.reviewers }) },
      });
      const p = obj(jsonOf(name, made));
      return { number: num(p.number), url: webUrl(p.html_url) };
    },
    merged: async (number) => {
      const [p, commits] = await Promise.all([pull(number), get(`${root}/pulls/${number}/commits`, { limit: PAGE, files: "false", verification: "false" }).then(list)]);
      return { title: str(p.title), base: str(obj(p.base).ref), tip: str(p.merge_commit_sha), subjects: commits.map((c) => str(obj(c.commit).message).split("\n")[0] ?? "").reverse(), whole: commits.length < PAGE };
    },
    labels: async () => list(await get(`${root}/labels`, { limit: PAGE })).map((l) => str(l.name)),
    newIssues: async (label) =>
      list(await get(`${root}/issues`, { type: "issues", state: "open", limit: PAGE, labels: label ?? undefined })).map((i) => ({
        number: num(i.number),
        title: str(i.title),
        url: webUrl(i.html_url),
        body: str(i.body).slice(0, BODY_MAX),
        author: person(i.user).login,
        authorId: person(i.user).login,
        at: str(i.created_at),
        updatedAt: str(i.updated_at),
      })),
    newPulls: async (withFacts) =>
      eachOf(list(await get(`${root}/pulls`, { state: "open", limit: PAGE })), async (p) => {
        const facts = withFacts ? await factsOf(p) : { checks: [], reviews: [] };
        return {
          number: num(p.number),
          title: str(p.title),
          url: webUrl(p.html_url),
          body: str(p.body).slice(0, BODY_MAX),
          author: person(p.user).login,
          authorId: person(p.user).login,
          at: str(p.created_at),
          updatedAt: str(p.updated_at),
          sha: headSha(p),
          branch: str(obj(p.head).ref),
          isDraft: p.draft === true,
          failing: rollup(facts.checks).checks === "failing",
          changesRequested: decisionOf(reviewersOf(facts.reviews, p.requested_reviewers)) === "CHANGES_REQUESTED",
        };
      }),
    isMember: async (login) => login !== "" && (login === str(obj((await repo()).owner).login) || (await client(`${root}/collaborators/${encodeURIComponent(login)}`, { accept: [404, 422] })).status === 204),
  };
};
