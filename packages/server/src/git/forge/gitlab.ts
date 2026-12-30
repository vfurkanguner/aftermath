import type { ScmMergeMethod, ScmPrCheck, ScmPrRemark } from "@aftermath/contracts";
import { type Client, jsonOf } from "./client.js";
import { firstLine, type Forge, ForgeError, type ForgePerson, type ForgePull, type ForgePullView, type ForgeStanding, type Json, list, type Me, num, obj, rollup, str, webUrl } from "./types.js";

/* GitLab (gitlab.com and self-managed): GraphQL for what is read together, REST for the acts. */

const LIST = 50;
const PAGE = 100;
const NEWS = 50;
const BODY_MAX = 8_000;
const MERGE_TIMEOUT_MS = 60_000;
/** GitLab's Reporter: a guest does not work on the repository. */
const REPORTER = 20;

const nodes = (v: unknown): Json[] => list(obj(v).nodes);
const person = (v: unknown): ForgePerson => ({ login: str(obj(v).username), name: str(obj(v).name) });
const digits = (id: unknown): string | undefined => /::Build\/(\d+)$/.exec(str(id))?.[1];
const pipelineId = (id: unknown): string | undefined => /\/(\d+)$/.exec(str(id))?.[1];

const JOB_PASSED = new Set(["SUCCESS"]);
const JOB_FAILED = new Set(["FAILED", "CANCELED"]);
const JOB_SKIPPED = new Set(["SKIPPED", "MANUAL"]);
const stateOf = (status: string, mayFail: boolean): ScmPrCheck["state"] =>
  JOB_PASSED.has(status) ? "passed" : JOB_SKIPPED.has(status) ? "skipped" : JOB_FAILED.has(status) ? (mayFail ? "skipped" : "failed") : "running";

/** A pipeline's jobs as checks (pure); what no job shown tells (a child pipeline, a long list) is one more. */
export const checksOf = (pipeline: unknown, origin: string): ScmPrCheck[] => {
  const p = obj(pipeline);
  const status = str(p.status);
  if (status === "") return [];
  const runId = pipelineId(p.id);
  const checks = nodes(p.jobs).map((j): ScmPrCheck => {
    const [stage, name, jobId] = [str(obj(j.stage).name), str(j.name) || "Job", digits(j.id)];
    const state = stateOf(str(j.status), j.allowFailure === true);
    return {
      name: stage === "" ? name : `${stage} / ${name}`,
      state,
      url: str(j.webPath) === "" ? "" : `${origin}${str(j.webPath)}`,
      ...(typeof j.duration === "number" && state !== "running" ? { seconds: Math.max(0, Math.round(j.duration)) } : {}),
      ...(runId === undefined || jobId === undefined ? {} : { runId, jobId }),
    };
  });
  const whole = stateOf(status, false);
  const told = whole === "failed" ? checks.some((c) => c.state === "failed") : whole === "running" ? checks.some((c) => c.state === "running") : checks.length > 0;
  return told ? checks : [...checks, { name: "Pipeline", state: whole, url: str(p.path) === "" ? "" : `${origin}${str(p.path)}`, ...(runId === undefined ? {} : { runId }) }];
};

const prState = (v: unknown): string => (str(v) === "merged" ? "MERGED" : str(v) === "closed" ? "CLOSED" : "OPEN");

const ASKS_FIRST = new Set(["NOT_APPROVED", "REQUESTED_CHANGES", "DISCUSSIONS_NOT_RESOLVED", "BLOCKED_STATUS", "POLICIES_DENIED", "SECURITY_POLICY_VIOLATIONS", "EXTERNAL_STATUS_CHECKS", "JIRA_ASSOCIATION", "LOCKED_PATHS", "LOCKED_LFS_FILES", "TITLE_NOT_MATCHING", "NEED_REBASE", "MERGE_TIME"]);
const WORKING = new Set(["UNCHECKED", "CHECKING", "PREPARING", "APPROVALS_SYNCING"]);
export const mergeableOf = (m: Json): { readonly mergeable: string; readonly blocked: boolean } => {
  const status = str(m.detailedMergeStatus);
  const conflicts = m.conflicts === true || status === "CONFLICT";
  return { mergeable: conflicts ? "CONFLICTING" : WORKING.has(status) ? "UNKNOWN" : "MERGEABLE", blocked: ASKS_FIRST.has(status) };
};

const REVIEW: Readonly<Record<string, string>> = { APPROVED: "APPROVED", REQUESTED_CHANGES: "CHANGES_REQUESTED", REVIEWED: "COMMENTED" };
/** Everyone asked or heard, with their latest word (pure). */
const reviewersOf = (m: Json): ForgePullView["reviewers"] => {
  const asked = nodes(m.reviewers).map((r) => ({ ...person(r), state: REVIEW[str(obj(r.mergeRequestInteraction).reviewState)] ?? "REQUESTED" }));
  const known = new Map(asked.map((r) => [r.login, r]));
  for (const a of nodes(m.approvedBy).map(person)) known.set(a.login, { ...a, state: "APPROVED" });
  return [...known.values()].sort((a, b) => Number(a.state === "REQUESTED") - Number(b.state === "REQUESTED"));
};
const decisionOf = (m: Json): string => {
  const said = reviewersOf(m).map((r) => r.state);
  if (said.includes("CHANGES_REQUESTED") || str(m.detailedMergeStatus) === "REQUESTED_CHANGES") return "CHANGES_REQUESTED";
  if (str(m.detailedMergeStatus) === "NOT_APPROVED") return "REVIEW_REQUIRED";
  return said.includes("APPROVED") ? "APPROVED" : "";
};

/** One row of the list (pure); `me`: the owner's name there. */
export const pullOf = (m: Json, me: string): ForgePull => {
  const reviewers = reviewersOf(m);
  const [author, stats, pipeline] = [person(m.author), obj(m.diffStatsSummary), obj(m.headPipeline)];
  const status = str(pipeline.status);
  const whole = status === "" ? null : stateOf(status, false);
  return {
    number: Number(str(m.iid)) || num(m.iid),
    url: webUrl(m.webUrl),
    title: str(m.title),
    head: str(m.sourceBranch),
    base: str(m.targetBranch),
    prState: prState(m.state),
    isDraft: m.draft === true,
    reviewDecision: decisionOf(m),
    mergeable: mergeableOf(m).mergeable,
    checks: whole === null ? "none" : whole === "failed" ? "failing" : whole === "running" ? "pending" : "passing",
    failing: whole === "failed" ? Math.max(1, num(obj(pipeline.jobs).count)) : 0,
    additions: num(stats.additions),
    deletions: num(stats.deletions),
    updatedAt: str(m.updatedAt),
    createdAt: str(m.createdAt),
    author: author.login,
    ...(author.name === "" ? {} : { authorName: author.name }),
    comments: num(m.userNotesCount),
    reviewers: reviewers.map((r) => r.login),
    reviewRequested: reviewers.some((r) => r.login === me && r.state === "REQUESTED"),
  };
};

const STATE_FIELDS = "iid state draft mergedAt conflicts detailedMergeStatus diffHeadSha";
const PIPELINE_FIELDS = `headPipeline { id status path jobs(first: ${PAGE}, retried: false) { nodes { id name status allowFailure duration webPath stage { name } } } }`;
const PEOPLE_FIELDS = "reviewers { nodes { username name mergeRequestInteraction { reviewState } } } approvedBy { nodes { username name } }";
const LIST_QUERY = `query($path: ID!, $state: MergeRequestState, $author: String) { project(fullPath: $path) { mergeRequests(state: $state, authorUsername: $author, first: ${LIST}, sort: UPDATED_DESC) { nodes {
  iid webUrl title state draft sourceBranch targetBranch updatedAt createdAt userNotesCount conflicts detailedMergeStatus author { username name } diffStatsSummary { additions deletions } ${PEOPLE_FIELDS}
  headPipeline { status jobs(statuses: [FAILED]) { count } } } } } }`;
const VIEW_QUERY = `query($path: ID!, $iid: String!) { project(fullPath: $path) { mergeRequest(iid: $iid) { ${STATE_FIELDS} webUrl title description createdAt sourceBranch targetBranch sourceProjectId targetProjectId author { username name }
  diffStatsSummary { fileCount } notes(first: ${PAGE}, filter: ONLY_COMMENTS) { nodes { body createdAt author { username name } } } commits(first: ${PAGE}) { nodes { sha title authorName authoredDate } } ${PEOPLE_FIELDS} ${PIPELINE_FIELDS} } } }`;
const STANDING_QUERY = `query($path: ID!, $iid: String!) { project(fullPath: $path) { mergeRequest(iid: $iid) { ${STATE_FIELDS} ${PIPELINE_FIELDS} } } }`;
const NEWS_QUERY = `query($path: ID!) { project(fullPath: $path) { mergeRequests(state: opened, first: ${NEWS}, sort: CREATED_DESC) { nodes {
  iid webUrl title description draft sourceBranch updatedAt createdAt diffHeadSha detailedMergeStatus author { username name } ${PEOPLE_FIELDS} headPipeline { status } } } } }`;

/** A pull request's page (pure). */
export const viewOf = (m: Json, methods: ReadonlyArray<ScmMergeMethod>, origin: string): ForgePullView => {
  const author = person(m.author);
  const opened: ScmPrRemark = { ...author, kind: "opened", body: str(m.description), at: str(m.createdAt) };
  return {
    number: Number(str(m.iid)),
    url: webUrl(m.webUrl),
    title: str(m.title),
    ...author,
    head: str(m.sourceBranch),
    base: str(m.targetBranch),
    headSha: str(m.diffHeadSha),
    fork: m.sourceProjectId !== m.targetProjectId,
    prState: prState(m.state),
    isDraft: m.draft === true,
    ...mergeableOf(m),
    createdAt: str(m.createdAt),
    remarks: [
      opened,
      ...nodes(m.notes)
        .map((n): ScmPrRemark => ({ ...person(n.author), kind: "comment", body: str(n.body), at: str(n.createdAt) }))
        .sort((a, b) => a.at.localeCompare(b.at)),
    ],
    checks: checksOf(m.headPipeline, origin),
    reviewers: reviewersOf(m),
    files: num(obj(m.diffStatsSummary).fileCount),
    // GitLab lists the newest first.
    commits: nodes(m.commits)
      .map((c) => ({ sha: str(c.sha), subject: str(c.title), author: str(c.authorName), at: str(c.authoredDate) }))
      .reverse(),
    methods: [...methods],
  };
};

/** The project's own way first (pure). A project's "merge method" decides what `merge` does there. */
export const methodsOf = (project: Json): ScmMergeMethod[] => {
  const squash = str(project.squash_option);
  return squash === "always" ? ["squash"] : squash === "never" ? ["merge"] : squash === "default_on" ? ["squash", "merge"] : ["merge", "squash"];
};

/** A job's log without the runner's colours and section marks (pure). */
export const plainLog = (text: string): string =>
  text
    // oxlint-disable-next-line no-control-regex -- a runner's marks
    .replace(/section_(?:start|end):\d+:[^\r\n]*\r(?:\x1b\[0K)?/g, "")
    // oxlint-disable-next-line no-control-regex -- a runner's colour codes
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    // Newer runners put a time and a stream before every line.
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE][ +]?/gm, "")
    .replace(/[^\n]*\r(?!\n)/g, "");

export const gitlab = (opts: { readonly client: Client; readonly host: string; readonly name: string; readonly origin: string; readonly path: string }): Forge => {
  const { client, host, name, origin, path } = opts;
  const root = `projects/${encodeURIComponent(path)}`;
  const get = async (at: string, query?: Record<string, string | number | undefined>) => jsonOf(name, await client(at, query === undefined ? {} : { query }));
  const ask = async (query: string, variables: Json): Promise<Json> => {
    const answer = obj(jsonOf(name, await client("graphql", { method: "POST", body: { query, variables: { path, ...variables } } })));
    const wrong = str(list(answer.errors)[0]?.message);
    if (wrong !== "") throw new ForgeError("refused", `${name}: ${firstLine(wrong)}`);
    const project = obj(answer.data).project;
    if (project === null || project === undefined) throw new ForgeError("access", `${name} does not show this to your account`);
    return obj(project);
  };
  const one = async (query: string, number: number): Promise<Json> => {
    const m = obj((await ask(query, { iid: String(number) })).mergeRequest);
    if (str(m.iid) !== String(number)) throw new ForgeError("access", `There is no pull request #${number} there`);
    return m;
  };
  const me = async (): Promise<Me> => {
    const u = obj(await get("user"));
    if (str(u.username) === "") throw new ForgeError("unreadable", `${name} answered something unreadable`);
    return { login: str(u.username), name: str(u.name), id: String(num(u.id)) };
  };
  const project = async () => obj(await get(root));
  const mr = (number: number) => `${root}/merge_requests/${number}`;
  const authorId = (a: unknown): string => str(obj(a).username);

  return {
    kind: "gitlab",
    host,
    name,
    path,
    me,
    pulls: async (state, mine) => {
      const self = await me();
      const found = nodes((await ask(LIST_QUERY, { state: state === "open" ? "opened" : state, author: mine ? self.login : null })).mergeRequests);
      return found.map((m) => pullOf(m, self.login));
    },
    issues: async (state, filter) => {
      const whose = filter === undefined ? undefined : (await me()).login;
      const found = list(
        await get(`${root}/issues`, {
          state: state === "open" ? "opened" : "closed",
          scope: "all",
          order_by: "updated_at",
          per_page: LIST,
          ...(filter === "assigned" ? { "assignee_username[]": whose } : filter === "created" ? { author_username: whose } : {}),
        }),
      );
      return found.map((i) => ({
        number: num(i.iid),
        url: webUrl(i.web_url),
        title: str(i.title),
        issueState: str(i.state) === "closed" ? "CLOSED" : "OPEN",
        author: person(i.author).login,
        assignees: list(i.assignees).map((a) => person(a).login),
        labels: Array.isArray(i.labels) ? i.labels.filter((l): l is string => typeof l === "string") : [],
        updatedAt: str(i.updated_at),
        createdAt: str(i.created_at),
        comments: num(i.user_notes_count),
      }));
    },
    issue: async (number) => {
      const i = obj(await get(`${root}/issues/${number}`));
      return { number: num(i.iid), url: webUrl(i.web_url), title: str(i.title), body: str(i.description) };
    },
    view: async (number) => {
      const [m, p] = await Promise.all([one(VIEW_QUERY, number), project()]);
      return viewOf(m, methodsOf(p), origin);
    },
    patch: async (number) => client(`${mr(number)}/raw_diffs`, { timeoutMs: MERGE_TIMEOUT_MS }),
    merge: async ({ number, headSha, method, deleteBranch }) => {
      const m = obj(
        jsonOf(
          name,
          await client(`${mr(number)}/merge`, {
            method: "PUT",
            act: true,
            timeoutMs: MERGE_TIMEOUT_MS,
            body: { sha: headSha, squash: method === "squash", should_remove_source_branch: deleteBranch },
          }),
        ),
      );
      if (str(m.state) !== "merged") return `#${number} merges as soon as ${name} is done with it`;
      return deleteBranch ? `Merged #${number}. ${name} deletes its branch` : `Merged #${number}`;
    },
    log: async (runId, jobId) => {
      const jobs = jobId !== undefined ? [jobId] : list(await get(`${root}/pipelines/${runId}/jobs`, { "scope[]": "failed", per_page: 20 })).map((j) => String(num(j.id)));
      const logs = await Promise.all(jobs.map((j) => client(`${root}/jobs/${j}/trace`, { timeoutMs: MERGE_TIMEOUT_MS })));
      return { text: logs.map((l) => plainLog(l.text)).join("\n\n"), cut: logs.some((l) => l.cut) };
    },
    rerun: async (runId) => {
      await client(`${root}/pipelines/${runId}/retry`, { method: "POST", act: true });
    },
    standing: async (number): Promise<ForgeStanding> => {
      const m = await one(STANDING_QUERY, number);
      const at = Date.parse(str(m.mergedAt));
      return { state: prState(m.state), headSha: str(m.diffHeadSha), ...mergeableOf(m), mergedAt: Number.isFinite(at) ? at : null, checks: checksOf(m.headPipeline, origin) };
    },
    methods: async () => methodsOf(await project()),
    defaultBranch: async () => str((await project()).default_branch) || "main",
    openPull: async (head) => {
      const found = list(await get(`${root}/merge_requests`, { state: "opened", source_branch: head, per_page: 20 })).find((m) => m.source_project_id === m.target_project_id);
      return found === undefined ? null : { number: num(found.iid), url: webUrl(found.web_url) };
    },
    people: async () => list(await get(`${root}/users`, { per_page: PAGE })).map(person),
    create: async (pull) => {
      const ids = await Promise.all(
        pull.reviewers.map(async (login) => {
          const found = list(await get("users", { username: login })).find((u) => str(u.username).toLowerCase() === login.toLowerCase());
          if (found === undefined) throw new ForgeError("refused", `${name} knows nobody called ${login}`);
          return num(found.id);
        }),
      );
      const m = obj(
        jsonOf(
          name,
          await client(`${root}/merge_requests`, {
            method: "POST",
            act: true,
            timeoutMs: MERGE_TIMEOUT_MS,
            body: {
              source_branch: pull.head,
              target_branch: pull.base,
              title: pull.draft && !/^(?:draft:|\[draft\]|\(draft\))/i.test(pull.title) ? `Draft: ${pull.title}` : pull.title,
              description: pull.body,
              ...(ids.length === 0 ? {} : { reviewer_ids: ids }),
            },
          }),
        ),
      );
      return { number: num(m.iid), url: webUrl(m.web_url) };
    },
    merged: async (number) => {
      const [m, commits] = await Promise.all([get(mr(number)).then(obj), get(`${mr(number)}/commits`, { per_page: PAGE }).then(list)]);
      // A project that fast-forwards makes no merge commit: the branch's own last commit is the tip.
      const tip = str(m.merge_commit_sha) || str(m.squash_commit_sha) || str(m.sha);
      return { title: str(m.title), base: str(m.target_branch), tip, subjects: commits.map((c) => str(c.title)).reverse(), whole: commits.length < PAGE };
    },
    labels: async () => list(await get(`${root}/labels`, { per_page: PAGE })).map((l) => str(l.name)),
    newIssues: async (label) =>
      list(await get(`${root}/issues`, { state: "opened", scope: "all", order_by: "created_at", per_page: NEWS, labels: label ?? undefined })).map((i) => ({
        number: num(i.iid),
        title: str(i.title),
        url: webUrl(i.web_url),
        body: str(i.description).slice(0, BODY_MAX),
        author: person(i.author).login,
        authorId: authorId(i.author),
        at: str(i.created_at),
        updatedAt: str(i.updated_at),
      })),
    newPulls: async () =>
      nodes((await ask(NEWS_QUERY, {})).mergeRequests).map((m) => ({
        number: Number(str(m.iid)),
        title: str(m.title),
        url: webUrl(m.webUrl),
        body: str(m.description).slice(0, BODY_MAX),
        author: person(m.author).login,
        authorId: authorId(m.author),
        at: str(m.createdAt),
        updatedAt: str(m.updatedAt),
        sha: str(m.diffHeadSha),
        branch: str(m.sourceBranch),
        isDraft: m.draft === true,
        failing: str(obj(m.headPipeline).status) === "FAILED",
        changesRequested: decisionOf(m) === "CHANGES_REQUESTED",
      })),
    // A user name is one person's there: nobody else can take it while they have it.
    isMember: async (login) =>
      login !== "" &&
      list(await get(`${root}/members/all`, { query: login, per_page: PAGE })).some((u) => str(u.username) === login && str(u.state) === "active" && num(u.access_level) >= REPORTER),
  };
};
