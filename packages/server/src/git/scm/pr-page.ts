import {
  DIFF_FILE_MAX_BYTES,
  DIFF_MAX_FILES,
  type DiffFile,
  SCM_CHECK_LOG_MAX,
  SCM_DRAFT_DIFF_MAX,
  SCM_MERGE_METHODS,
  type ScmMergeMethod,
  type ScmPrCheck,
  type ScmPrDetail,
  type ScmPrRemark,
  type ScmPrStart,
  ScmRefused,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { FAILED, type GhResult, PASSED, runGh, unavailable } from "../gh.js";
import { asking, askingScm, unavailableAt } from "../forge/index.js";
import { revertBy } from "../forge/revert.js";
import type { RemoteRunError } from "../remote.js";
import { isPlainBranchName } from "./paths.js";
import { forgeOf } from "./pr.js";
import { branchDetails } from "./scm-p8b.js";
import { capPatch, scmRead, scmReadValue, type ScmRepo, scmToRefused, toDiffFile } from "./scm-service.js";

/*
 * The Git page's pull request page and "New pull request", through `gh` on the project checkout, or
 * for a repository that lives elsewhere through that place (`../forge`).
 * `merge`, `rerun` and `create` change what is there: each runs only from the owner's own click (its RPC),
 * never from a poll or an agent.
 */

const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });
const MERGE_TIMEOUT_MS = 60_000;
const RUN_URL = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/;
const DIGITS = /^\d{1,20}$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A GitHub login, or a team as `org/team`. */
const REVIEWER = /^[A-Za-z0-9](?:[A-Za-z0-9-]*)(?:\/[A-Za-z0-9._-]+)?$/;

type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const person = (v: unknown) => ({ login: str(obj(v).login) || str(obj(v).slug), name: str(obj(v).name) });

const answered = (r: GhResult): Effect.Effect<string, ScmRefused> => (r.ok ? Effect.succeed(r.stdout) : Effect.fail(refused("gh", unavailable(r).hint)));

export const PR_VIEW_FIELDS =
  "number,url,title,body,state,isDraft,author,headRefName,baseRefName,headRefOid,isCrossRepository,mergeable,mergeStateStatus,createdAt,comments,reviews,latestReviews,reviewRequests,statusCheckRollup,changedFiles,commits";

const seconds = (from: string, to: string): number | undefined => {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : undefined;
};

/** `statusCheckRollup` as the page's checks (pure): a check run, or an older commit status. */
export const checksOf = (rollup: unknown): ScmPrCheck[] =>
  list(rollup).map((c) => {
    const outcome = str(c.conclusion) || str(c.state);
    const done = c.status === undefined || str(c.status) === "COMPLETED";
    const url = str(c.detailsUrl) || str(c.targetUrl);
    const run = RUN_URL.exec(url);
    const took = done ? seconds(str(c.startedAt), str(c.completedAt)) : undefined;
    const name = str(c.name) || str(c.context) || "Check";
    const workflow = str(c.workflowName);
    return {
      name: workflow === "" ? name : `${workflow} / ${name}`,
      state: FAILED.has(outcome) ? "failed" : !done || !PASSED.has(outcome) ? "running" : outcome === "SUCCESS" ? "passed" : "skipped",
      url: /^https?:\/\//.test(url) ? url : "",
      ...(took === undefined ? {} : { seconds: took }),
      ...(run?.[1] === undefined ? {} : { runId: run[1] }),
      ...(run?.[2] === undefined ? {} : { jobId: run[2] }),
    };
  });

/** The conversation, oldest first (pure). A review that says nothing beyond "commented" is left out. */
const remarksOf = (p: Json): ScmPrRemark[] => {
  const opened: ScmPrRemark = { ...person(p.author), kind: "opened", body: str(p.body), at: str(p.createdAt) };
  const comments = list(p.comments).map((c): ScmPrRemark => ({ ...person(c.author), kind: "comment", body: str(c.body), at: str(c.createdAt) }));
  const reviews = list(p.reviews)
    .filter((r) => str(r.body) !== "" || str(r.state) === "APPROVED" || str(r.state) === "CHANGES_REQUESTED")
    .map((r): ScmPrRemark => ({ ...person(r.author), kind: "review", review: str(r.state), body: str(r.body), at: str(r.submittedAt) }));
  return [opened, ...[...comments, ...reviews].sort((a, b) => a.at.localeCompare(b.at))];
};

const reviewersOf = (p: Json): ScmPrDetail["reviewers"] => {
  const asked = list(p.reviewRequests).map((r) => ({ ...person(r), state: "REQUESTED" }));
  const names = new Set(asked.map((r) => r.login));
  const said = list(p.latestReviews)
    .map((r) => ({ ...person(r.author), state: str(r.state) }))
    .filter((r) => !names.has(r.login) && r.state !== "DISMISSED" && r.state !== "PENDING");
  return [...said, ...asked];
};

/** The repository's merge methods, squash first when it is allowed (pure). */
export const methodsOf = (repo: unknown): ScmMergeMethod[] => {
  const r = obj(repo);
  const allowed = { squash: r.squashMergeAllowed !== false, merge: r.mergeCommitAllowed !== false, rebase: r.rebaseMergeAllowed !== false };
  return SCM_MERGE_METHODS.filter((m) => allowed[m]);
};

/** `gh pr view --json PR_VIEW_FIELDS` (pure); null when it is not a pull request. */
export const parsePrView = (text: string, methods: readonly ScmMergeMethod[], agentBranches: ReadonlySet<string>): ScmPrDetail | null => {
  const p = obj(JSON.parse(text) as unknown);
  if (num(p.number) === 0) return null;
  const url = str(p.url);
  return {
    number: num(p.number),
    url: /^https?:\/\//.test(url) ? url : "",
    title: str(p.title),
    ...person(p.author),
    head: str(p.headRefName),
    base: str(p.baseRefName),
    headSha: str(p.headRefOid),
    fork: p.isCrossRepository === true,
    byAgent: agentBranches.has(str(p.headRefName)),
    prState: str(p.state),
    isDraft: p.isDraft === true,
    mergeable: str(p.mergeable),
    blocked: str(p.mergeStateStatus) === "BLOCKED",
    createdAt: str(p.createdAt),
    remarks: remarksOf(p),
    checks: checksOf(p.statusCheckRollup),
    reviewers: reviewersOf(p),
    files: num(p.changedFiles),
    commits: list(p.commits).map((c) => {
      const by = list(c.authors)[0] ?? {};
      return { sha: str(c.oid), subject: str(c.messageHeadline), author: str(by.name) || str(by.login), at: str(c.committedDate) || str(c.authoredDate) };
    }),
    methods,
  };
};

const unreadable = () => refused("gh", "gh answered something unreadable");

export const prView = (repo: ScmRepo, number: number, agentBranches: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      const seen = yield* askingScm(() => forge.view(number));
      return { ...seen, byAgent: agentBranches.has(seen.head) } satisfies ScmPrDetail;
    }
    const [view, settings] = yield* Effect.all(
      [
        runGh(repo.dir, ["pr", "view", String(number), "--json", PR_VIEW_FIELDS]),
        runGh(repo.dir, ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]),
      ],
      { concurrency: 2 },
    );
    const text = yield* answered(view);
    const detail = yield* Effect.try({ try: () => parsePrView(text, methodsOf(settings.ok ? JSON.parse(settings.stdout) : {}), agentBranches), catch: unreadable });
    return detail === null ? yield* Effect.fail(unreadable()) : detail;
  });

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p);

/** A whole `git diff` as the page's files (pure); `cut`: its last file is not whole. */
export const parsePatch = (patch: string, cut: boolean): { files: DiffFile[]; truncated: boolean } => {
  const chunks = patch.split(/^(?=diff --git )/m).filter((c) => c.startsWith("diff --git "));
  const whole = cut ? chunks.slice(0, -1) : chunks;
  const files = whole.slice(0, DIFF_MAX_FILES).map((c) => {
    const head = c.split(/^@@ /m)[0] ?? "";
    const at = (re: RegExp) => {
      const m = re.exec(head)?.[1];
      return m === undefined || m === "/dev/null" ? undefined : unquote(m);
    };
    const side = (p: string | undefined) => p?.replace(/^[ab]\//, "");
    const path =
      at(/^rename to (.+)$/m) ?? side(at(/^\+\+\+ (.+?)\t?$/m)) ?? side(at(/^--- (.+?)\t?$/m)) ?? /^diff --git a\/(.+) b\/\1$/m.exec(head)?.[1] ?? /^diff --git (.+)$/m.exec(head)?.[1] ?? "";
    return toDiffFile(path, at(/^rename from (.+)$/m), c.length > DIFF_FILE_MAX_BYTES ? null : c, c.length > DIFF_FILE_MAX_BYTES);
  });
  return { files, truncated: cut || whole.length > files.length };
};

export const prFiles = (repo: ScmRepo, number: number) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      const patch = yield* askingScm(() => forge.patch(number));
      return parsePatch(patch.text, patch.cut);
    }
    const r = yield* runGh(repo.dir, ["pr", "diff", String(number), "--color", "never"], { timeoutMs: MERGE_TIMEOUT_MS });
    if (!r.ok && r.failure === "overflow") return parsePatch(r.stdout, true);
    return parsePatch(yield* answered(r), false);
  });

/**
 * Merges on GitHub. `--match-head-commit`: refused there once someone pushed after the page was read.
 * The branch is deleted on GitHub alone: gh's own `--delete-branch` also switches and deletes in the
 * owner's checkout.
 */
export const prMerge = (
  repo: ScmRepo,
  opts: { readonly number: number; readonly headSha: string; readonly method: ScmMergeMethod; readonly deleteBranch: boolean },
) =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(opts.headSha)) return yield* Effect.fail(refused("changed", "The pull request changed; open it again"));
    const forge = yield* forgeOf(repo);
    if (forge !== null) return { message: yield* askingScm(() => forge.merge(opts)) };
    const before = yield* answered(yield* runGh(repo.dir, ["pr", "view", String(opts.number), "--json", "headRefName,isCrossRepository,state"]));
    const pr = yield* Effect.try({ try: () => obj(JSON.parse(before) as unknown), catch: unreadable });
    yield* answered(
      yield* runGh(repo.dir, ["pr", "merge", String(opts.number), `--${opts.method}`, "--match-head-commit", opts.headSha], { timeoutMs: MERGE_TIMEOUT_MS }),
    );
    const merged = `Merged #${opts.number}`;
    const head = str(pr.headRefName);
    if (!opts.deleteBranch || pr.isCrossRepository === true || !isPlainBranchName(head)) return { message: merged };
    // A repository with a merge queue takes the pull request without merging it yet: its branch stays.
    const after = yield* runGh(repo.dir, ["pr", "view", String(opts.number), "--json", "state", "--jq", ".state"]);
    if (!after.ok || after.stdout.trim() !== "MERGED") return { message: `Added #${opts.number} to the merge queue` };
    const path = head.split("/").map(encodeURIComponent).join("/");
    const gone = yield* runGh(repo.dir, ["api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${path}`]);
    // GitHub may have deleted it by itself (a repository setting).
    return gone.ok || /Reference does not exist/i.test(`${gone.stdout}${gone.stderr}`)
      ? { message: `${merged} and deleted ${head}` }
      : { message: `${merged}. ${head} could not be deleted: ${unavailable(gone).hint}` };
  });

export const checkLog = (repo: ScmRepo, runId: string, jobId: string | undefined) =>
  Effect.gen(function* () {
    if (!DIGITS.test(runId) || (jobId !== undefined && !DIGITS.test(jobId))) return yield* Effect.fail(refused("not-allowed", "Not a check run"));
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      const { text: said, cut: short } = yield* askingScm(() => forge.log(runId, jobId));
      const words = said.trim();
      return { log: words.slice(-SCM_CHECK_LOG_MAX), truncated: short || words.length > SCM_CHECK_LOG_MAX };
    }
    const r = yield* runGh(repo.dir, ["run", "view", runId, ...(jobId === undefined ? [] : ["--job", jobId]), "--log-failed"], { timeoutMs: MERGE_TIMEOUT_MS });
    const cut = !r.ok && r.failure === "overflow";
    const text = cut ? r.stdout : yield* answered(r);
    // Each line starts with the job, the step and a time: the step's own words are enough.
    // oxlint-disable-next-line no-control-regex -- a runner's colour codes
    const log = text.replace(/\x1b\[[0-9;]*m/g, "").replace(/^[^\t\n]*\t[^\t\n]*\t(?:\uFEFF)?(?:\d{4}-\d\d-\d\dT[\d:.]+Z ?)?/gm, "").trim();
    return { log: log.slice(-SCM_CHECK_LOG_MAX), truncated: cut || log.length > SCM_CHECK_LOG_MAX };
  });

export const rerun = (repo: ScmRepo, runIds: readonly string[]) =>
  Effect.gen(function* () {
    const ids = [...new Set(runIds)];
    if (ids.length === 0 || !ids.every((id) => DIGITS.test(id))) return yield* Effect.fail(refused("not-allowed", "These checks can't be run again from here"));
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      for (const id of ids) yield* askingScm(() => forge.rerun(id));
      return { message: "The failed checks run again" };
    }
    for (const id of ids) yield* answered(yield* runGh(repo.dir, ["run", "rerun", id, "--failed"]));
    return { message: "The failed checks run again" };
  });

/** A ref's commit; "" when there is no such ref. */
const commitOf = (repo: ScmRepo, ref: string) => scmReadValue(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);

/** A pull request's two ends: both existing branches of plain names, and their commits. */
const ends = (repo: ScmRepo, head: string, base: string) =>
  Effect.gen(function* () {
    if (!isPlainBranchName(head) || !isPlainBranchName(base)) return yield* Effect.fail(refused("not-allowed", "That is not a valid branch name"));
    if (head === base) return yield* Effect.fail(refused("not-allowed", "Pick another branch: these two are the same"));
    const remote = (yield* scmReadValue(repo, ["remote"])).split("\n").filter((r) => r !== "");
    const from = remote.includes("origin") ? "origin" : (remote[0] ?? "");
    const headSha = yield* commitOf(repo, `refs/heads/${head}`);
    if (headSha === "") return yield* Effect.fail(refused("changed", `There is no local branch ${head}`));
    const baseSha = (from === "" ? "" : yield* commitOf(repo, `refs/remotes/${from}/${base}`)) || (yield* commitOf(repo, `refs/heads/${base}`));
    if (baseSha === "") return yield* Effect.fail(refused("changed", `There is no branch ${base}`));
    return { headSha, baseSha };
  });

export const prStart = (repo: ScmRepo, want: { readonly head?: string; readonly base?: string }): Effect.Effect<ScmPrStart, ScmRefused> =>
  Effect.gen(function* () {
    const details = yield* branchDetails(repo);
    const locals = details.branches.filter((b) => !b.remote && !b.name.startsWith("aftermath/"));
    const current = details.branches.find((b) => b.current)?.name ?? "";
    const short = (name: string) => name.slice(name.indexOf("/") + 1);
    const remotes = [...new Set(details.branches.filter((b) => b.remote && !b.name.endsWith("/HEAD")).map((b) => short(b.name)))].filter((b) => !b.startsWith("aftermath/"));
    const home = details.branches.find((b) => b.name === details.base);
    const base = want.base ?? (home === undefined ? "main" : home.remote ? short(home.name) : home.name);
    // On the base itself: the newest other branch is the likely one.
    const head = want.head ?? (current !== "" && current !== base ? current : (locals.find((b) => b.name !== base)?.name ?? current));
    const heads = [...new Set([...(head === "" ? [] : [head]), ...locals.map((b) => b.name)])];
    const bases = [...new Set([base, ...remotes])];
    const none = { head, base, heads, bases, commits: 0, files: 0, subject: "" };
    const both = head === "" || head === base ? null : yield* ends(repo, head, base).pipe(Effect.catch(() => Effect.succeed(null)));
    const [commits, names, subject] =
      both === null
        ? ["0", "", ""]
        : yield* Effect.all([
            scmReadValue(repo, ["rev-list", "--count", `${both.baseSha}..${both.headSha}`]),
            scmRead(repo, ["diff", "--name-only", "-z", `${both.baseSha}...${both.headSha}`, "--"]).pipe(Effect.catch(() => Effect.succeed(""))),
            scmReadValue(repo, ["show", "-s", "--format=%s", both.headSha, "--"]),
          ]);
    const forge = yield* forgeOf(repo);
    const here = { ...none, commits: Number(commits) || 0, files: names.split("\0").filter((n) => n !== "").length, subject };
    if (forge !== null) {
      const [there, known, self] = yield* Effect.all(
        [
          (head === "" ? Effect.succeed(null) : asking(() => forge.openPull(head))).pipe(
            Effect.map((pr) => (pr === null ? {} : { existing: pr.number })),
            Effect.catch((e) => Effect.succeed(unavailableAt(e))),
          ),
          asking(forge.people).pipe(Effect.orElseSucceed(() => undefined)),
          asking(forge.me).pipe(Effect.map((m) => m.login), Effect.orElseSucceed(() => "")),
        ],
        { concurrency: 3 },
      );
      return { ...here, ...there, place: forge.name, ...(known === undefined ? {} : { people: known.filter((p) => p.login !== "" && p.login !== self) }) };
    }
    const [open, people, me] = yield* Effect.all(
      [
        head === "" ? Effect.succeed<GhResult>({ ok: true, stdout: "[]", exitCode: 0 }) : runGh(repo.dir, ["pr", "list", "--head", head, "--state", "open", "--limit", "1", "--json", "number"]),
        runGh(repo.dir, ["repo", "view", "--json", "assignableUsers"]),
        runGh(repo.dir, ["api", "user", "--jq", ".login"]),
      ],
      { concurrency: 3 },
    );
    const parsed = <A>(r: GhResult, read: (v: unknown) => A): A | undefined => {
      if (!r.ok) return undefined;
      try {
        return read(JSON.parse(r.stdout) as unknown);
      } catch {
        return undefined;
      }
    };
    const existing = parsed(open, (v) => num(list(v)[0]?.number)) ?? 0;
    const self = me.ok ? me.stdout.trim() : "";
    const asked = parsed(people, (v) => list(obj(v).assignableUsers).map(person).filter((p) => p.login !== "" && p.login !== self));
    return {
      ...here,
      ...(asked === undefined ? {} : { people: asked }),
      ...(existing === 0 ? {} : { existing }),
      ...(open.ok ? {} : { hint: unavailable(open).hint }),
    };
  });

export const PR_DRAFT_SYSTEM =
  "You write pull requests. Reply with the title on the first line (at most 72 characters, imperative, no trailing period), a blank line, " +
  "then a short description in plain words: what changes for the people who use it and why, in one to three short paragraphs. " +
  "No headings, no checklists, no code fences, no preamble. Say only what the commits and the diff show.";

/** The branch's commits and diff as the draft's prompt. */
export const prDraftPrompt = (repo: ScmRepo, head: string, base: string) =>
  Effect.gen(function* () {
    const { headSha, baseSha } = yield* ends(repo, head, base);
    const failed = scmToRefused(repo, "git could not read the branch");
    const log = yield* scmRead(repo, ["log", "--no-color", "--max-count=50", "--format=- %s%n%w(0,2,2)%b", `${baseSha}..${headSha}`, "--"]).pipe(Effect.mapError(failed));
    if (log.trim() === "") return yield* Effect.fail(refused("not-allowed", `${head} has no commits that ${base} does not have`));
    const range = `${baseSha}...${headSha}`;
    const stat = yield* scmRead(repo, ["diff", "--no-color", "--stat=120", "-M", range, "--"]).pipe(Effect.mapError(failed));
    const patch = yield* scmRead(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", range, "--"], { maxBuffer: 8 * 1024 * 1024 }).pipe(
      Effect.catchIf(
        (e: RemoteRunError) => e.failure === "overflow",
        () => Effect.succeed(""),
      ),
      Effect.mapError(failed),
    );
    return `Write the pull request that merges ${head} into ${base}.\n\nCommits:\n${log.trim().slice(0, 10_000)}\n\n${stat.trim()}\n\n${capPatch(patch, SCM_DRAFT_DIFF_MAX)}`;
  });

/** The model's reply as title and text (pure). */
export const splitPrDraft = (text: string): { title: string; body: string } => {
  const [first = "", ...rest] = text.trim().split("\n");
  return { title: first.replace(/^(?:#+\s*|title:\s*)/i, "").trim().slice(0, 256), body: rest.join("\n").trim() };
};

/** The commit a new pull request's branch is at (read under the lock, then pushed by its sha). */
export const headOf = (repo: ScmRepo, head: string, base: string) => ends(repo, head, base).pipe(Effect.map((e) => ({ branch: head, sha: e.headSha })));

/** `gh pr create` for a branch that was just pushed. */
export const prCreate = (
  repo: ScmRepo,
  opts: { readonly head: string; readonly base: string; readonly title: string; readonly body: string; readonly reviewers: readonly string[]; readonly draft: boolean },
) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) {
      return yield* asking(() => forge.create({ ...opts, title: opts.title.trim() })).pipe(
        Effect.mapError((e) => refused("gh", `${opts.head} is pushed, but the pull request could not be opened: ${e.message}`)),
      );
    }
    const r = yield* runGh(
      repo.dir,
      [
        "pr",
        "create",
        `--head=${opts.head}`,
        `--base=${opts.base}`,
        `--title=${opts.title.trim()}`,
        "--body-file=-",
        ...opts.reviewers.map((p) => `--reviewer=${p}`),
        ...(opts.draft ? ["--draft"] : []),
      ],
      { stdin: opts.body, timeoutMs: MERGE_TIMEOUT_MS },
    );
    if (!r.ok) return yield* Effect.fail(refused("gh", `${opts.head} is pushed, but the pull request could not be opened: ${unavailable(r).hint}`));
    const url = /https?:\/\/\S+\/pull\/(\d+)/.exec(r.stdout);
    return url === null ? yield* Effect.fail(unreadable()) : { number: Number(url[1]), url: url[0] };
  });

/** Where a pull request stands, in one cheap call (it is asked again and again). */
export const prStanding = (repo: ScmRepo, number: number) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) return yield* askingScm(() => forge.standing(number));
    const text = yield* answered(yield* runGh(repo.dir, ["pr", "view", String(number), "--json", "number,state,headRefOid,mergeable,mergeStateStatus,mergedAt,statusCheckRollup"]));
    const p = yield* Effect.try({ try: () => obj(JSON.parse(text) as unknown), catch: unreadable });
    if (num(p.number) !== number) return yield* Effect.fail(unreadable());
    const mergedAt = Date.parse(str(p.mergedAt));
    return {
      state: str(p.state),
      headSha: str(p.headRefOid),
      mergeable: str(p.mergeable),
      blocked: str(p.mergeStateStatus) === "BLOCKED",
      mergedAt: Number.isFinite(mergedAt) ? mergedAt : null,
      checks: checksOf(p.statusCheckRollup),
    };
  });

export const mergeMethods = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) return yield* askingScm(forge.methods);
    const text = yield* answered(yield* runGh(repo.dir, ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]));
    return yield* Effect.try({ try: (): readonly ScmMergeMethod[] => methodsOf(JSON.parse(text)), catch: unreadable });
  });

/** The branch pull requests go into when nothing else says it. */
export const defaultBranch = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) return yield* askingScm(forge.defaultBranch);
    return (yield* answered(yield* runGh(repo.dir, ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]))).trim() || "main";
  });

/** The open pull request of a branch of this repository; null when there is none. */
export const openPrOf = (repo: ScmRepo, head: string) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) return yield* askingScm(() => forge.openPull(head));
    const text = yield* answered(yield* runGh(repo.dir, ["pr", "list", "--head", head, "--state", "open", "--limit", "1", "--json", "number,url,isCrossRepository"]));
    const found = yield* Effect.try({ try: () => list(JSON.parse(text)), catch: unreadable });
    const pr = found.find((p) => p.isCrossRepository !== true);
    return pr === undefined || num(pr.number) === 0 ? null : { number: num(pr.number), url: str(pr.url) };
  });

/** GitHub's own "Revert" of a merged pull request: a new one that undoes it. */
export const prRevert = (repo: ScmRepo, number: number) =>
  Effect.gen(function* () {
    const forge = yield* forgeOf(repo);
    if (forge !== null) return yield* revertBy(repo, forge, number);
    const id = (yield* answered(yield* runGh(repo.dir, ["pr", "view", String(number), "--json", "id", "--jq", ".id"]))).trim();
    const made = yield* answered(
      yield* runGh(
        repo.dir,
        ["api", "graphql", "-f", "query=mutation($id: ID!) { revertPullRequest(input: { pullRequestId: $id }) { revertPullRequest { number url } } }", "-f", `id=${id}`, "--jq", ".data.revertPullRequest.revertPullRequest"],
        { timeoutMs: MERGE_TIMEOUT_MS },
      ),
    );
    const pr = yield* Effect.try({ try: () => obj(JSON.parse(made) as unknown), catch: unreadable });
    return num(pr.number) === 0 ? yield* Effect.fail(unreadable()) : { number: num(pr.number), url: str(pr.url) };
  });

/** `elsewhere`: names are that place's own, which it checks itself. */
export const checkNewPr = (opts: { readonly title: string; readonly reviewers: readonly string[] }, elsewhere = false) =>
  opts.title.trim() === ""
    ? Effect.fail(refused("not-allowed", "Give the pull request a title first"))
    : opts.reviewers.every((r) => (elsewhere ? r.trim() !== "" && r.length <= 200 : REVIEWER.test(r)))
      ? Effect.void
      : Effect.fail(refused("not-allowed", "One of the reviewers is not a GitHub name"));
