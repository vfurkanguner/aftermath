import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import type { ScmIssueListItem, ScmPr, ScmPrCheck, ScmPrListItem } from "@aftermath/contracts";
import { Effect } from "effect";
import { childPathDirs } from "../login-path.js";
import { killGroup } from "./remote.js";

/*
 * Git panel part 2 §S5: the GitHub CLI, run by the server only (never from a card turn; no board
 * tool reaches it). The token stays inside `gh`. No prompts, no update notice, no colour; its own
 * process group, a timeout and an output cap. A missing or signed-out `gh` is a hint, never a
 * block.
 */

const TIMEOUT_MS = 20_000;
const CREATE_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 1024 * 1024;
const EXTRA_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];
const NOT_SIGNED_IN = /gh auth login|not logged in|authentication required|HTTP 401|GH_TOKEN/i;
const NO_PR = /no (?:pull requests|open pull requests) found|could not find pull request|no pull request found/i;

export const GH_HINTS = {
  "no-gh": "Install the GitHub CLI (gh) to see and open pull requests",
  "no-auth": "Run `gh auth login` in a terminal to see and open pull requests",
} as const;

export type GhResult =
  | { readonly ok: true; readonly stdout: string; readonly exitCode: number }
  | { readonly ok: false; readonly failure: "missing" | "timeout" | "overflow" | "exit"; readonly stdout: string; readonly stderr: string; readonly exitCode: number | null };

const executable = async (path: string) =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

/**
 * `gh`'s absolute path: the test switch (`AFTERMATH_TEST_GH_BIN`, honoured only with the scripted
 * agent or under vitest, as C2's e2e switches), the login PATH, then Homebrew's usual places.
 */
export const resolveGh = async (): Promise<string | null> => {
  const forced = process.env.AFTERMATH_TEST_GH_BIN;
  const testing = process.env.AFTERMATH_TEST_SCRIPTED_AGENT !== undefined || process.env.VITEST !== undefined;
  if (testing && forced !== undefined && forced !== "") return (await executable(forced)) ? forced : null;
  for (const dir of [...childPathDirs(), ...EXTRA_DIRS]) {
    if (dir === "" || !dir.startsWith("/")) continue;
    const path = join(dir, "gh");
    if (await executable(path)) return path;
  }
  return null;
};

const ghEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("AFTERMATH_")) env[k] = v;
  return {
    ...env,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
    CLICOLOR: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
};

/** Runs `gh <args>` in `cwd`; never fails (the result says what happened). */
export const runGh = (
  cwd: string,
  args: readonly string[],
  opts: { readonly stdin?: string; readonly timeoutMs?: number; readonly acceptExit?: readonly number[] } = {},
): Effect.Effect<GhResult> =>
  Effect.promise(() => resolveGh()).pipe(
    Effect.flatMap((gh) =>
      gh === null
        ? Effect.succeed<GhResult>({ ok: false, failure: "missing", stdout: "", stderr: "", exitCode: null })
        : Effect.callback<GhResult>((resume) => {
            const child = spawn(gh, [...args], {
              cwd,
              env: ghEnv(),
              detached: true,
              windowsHide: true,
              stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
            });
            if (opts.stdin !== undefined && child.stdin !== null) {
              child.stdin.on("error", () => undefined);
              child.stdin.end(opts.stdin);
            }
            const out: Buffer[] = [];
            const err: Buffer[] = [];
            let size = 0;
            let failure: "timeout" | "overflow" | null = null;
            const stop = (why: "timeout" | "overflow") => {
              failure ??= why;
              killGroup(child.pid, "SIGKILL");
            };
            const timer = setTimeout(() => stop("timeout"), opts.timeoutMs ?? TIMEOUT_MS);
            const take = (into: Buffer[]) => (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_OUTPUT) stop("overflow");
              else into.push(chunk);
            };
            child.stdout?.on("data", take(out));
            child.stderr?.on("data", take(err));
            child.on("error", () => {
              clearTimeout(timer);
              resume(Effect.succeed({ ok: false, failure: "missing", stdout: "", stderr: "", exitCode: null }));
            });
            child.on("close", (code) => {
              clearTimeout(timer);
              const stdout = Buffer.concat(out).toString("utf8");
              const stderr = Buffer.concat(err).toString("utf8");
              if (failure !== null) resume(Effect.succeed({ ok: false, failure, stdout, stderr, exitCode: code }));
              else if (code === 0 || (code !== null && (opts.acceptExit ?? []).includes(code))) {
                resume(Effect.succeed({ ok: true, stdout, exitCode: code ?? 0 }));
              } else resume(Effect.succeed({ ok: false, failure: "exit", stdout, stderr, exitCode: code }));
            });
            return Effect.sync(() => {
              clearTimeout(timer);
              killGroup(child.pid, "SIGKILL");
            });
          }),
    ),
  );

/** Why a failed `gh` call is not a PR answer, for the owner. */
export const unavailable = (r: Extract<GhResult, { ok: false }>): Extract<ScmPr, { state: "unavailable" }> =>
  r.failure === "missing"
    ? { state: "unavailable", reason: "no-gh", hint: GH_HINTS["no-gh"] }
    : NOT_SIGNED_IN.test(r.stderr) || r.exitCode === 4
      ? { state: "unavailable", reason: "no-auth", hint: GH_HINTS["no-auth"] }
      : { state: "unavailable", reason: "error", hint: r.failure === "timeout" ? "gh did not answer in time" : firstLine(r.stderr) || "gh failed" };

const firstLine = (s: string) => (s.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 300);

export const isNoPr = (r: GhResult): boolean => !r.ok && r.failure === "exit" && NO_PR.test(r.stderr);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** `gh pr view --json …` (pure). */
export const parsePrView = (text: string) => {
  const j = JSON.parse(text) as Record<string, unknown>;
  return {
    number: typeof j.number === "number" ? j.number : 0,
    url: str(j.url),
    title: str(j.title),
    prState: str(j.state),
    isDraft: j.isDraft === true,
    reviewDecision: str(j.reviewDecision),
    mergeable: str(j.mergeable),
    mergeStateStatus: str(j.mergeStateStatus),
    headRefOid: str(j.headRefOid),
    baseRefName: str(j.baseRefName),
  };
};

/** `gh pr checks --json name,state,bucket,link,workflow` (pure); not a list → none. */
export const parseChecks = (text: string): ScmPrCheck[] => {
  if (text.trim() === "") return [];
  const j = JSON.parse(text) as unknown;
  if (!Array.isArray(j)) return [];
  return j.map((c: Record<string, unknown>) => ({ name: str(c.name), bucket: str(c.bucket) || str(c.state).toLowerCase(), link: str(c.link), workflow: str(c.workflow) }));
};

export const PR_LIST_FIELDS =
  "number,url,title,state,isDraft,reviewDecision,mergeable,headRefName,baseRefName,additions,deletions,updatedAt,createdAt,statusCheckRollup,author,comments,reviewRequests,latestReviews";
/**
 * Git page: gh's `comments` is every comment in full and `latestReviews` every review's body; only
 * the comment count and the reviewers' logins are kept (and read).
 */
export const PR_LIST_JQ =
  'map(.comments |= (if type == "array" then length else . end) | .latestReviews |= (if type == "array" then map({author: {login: (.author.login // "")}}) else . end))';

/** A comment count: a number, or a list of comments (pure); absent when gh gives neither. */
const commentCount = (v: unknown): number | undefined =>
  Array.isArray(v) ? v.length : typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;

/** Who was asked for a review and who reviewed (pure): logins in order, once each; teams by name. */
const reviewersOf = (requests: unknown, reviews: unknown): string[] => {
  const out: string[] = [];
  const add = (l: string) => {
    if (l !== "" && !out.includes(l)) out.push(l);
  };
  if (Array.isArray(reviews)) for (const r of reviews as Array<Record<string, unknown> | null>) add(str((r?.author as Record<string, unknown> | null | undefined)?.login));
  if (Array.isArray(requests)) for (const r of requests as Array<Record<string, unknown> | null>) add(str(r?.login) || str(r?.name) || str(r?.slug));
  return out;
};

const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * A PR's `statusCheckRollup` in one word: a check run carries `status` and `conclusion`, a commit
 * status a `state`. Any failure wins over a running check, which wins over a pass.
 */
export const rollupOf = (v: unknown): { readonly checks: "none" | "passing" | "failing" | "pending"; readonly failing: number } => {
  if (!Array.isArray(v) || v.length === 0) return { checks: "none", failing: 0 };
  let failing = 0;
  let pending = 0;
  for (const raw of v as Array<Record<string, unknown>>) {
    const outcome = str(raw.conclusion) || str(raw.state);
    const done = raw.status === undefined || str(raw.status) === "COMPLETED";
    if (FAILED.has(outcome)) failing += 1;
    else if (!done || !PASSED.has(outcome)) pending += 1;
  }
  return failing > 0 ? { checks: "failing", failing } : pending > 0 ? { checks: "pending", failing: 0 } : { checks: "passing", failing: 0 };
};

/** `gh pr list --json PR_LIST_FIELDS` (pure); `agentBranches`: the project's card branches. */
export const parsePrList = (
  text: string,
  project: { readonly id: string; readonly name: string },
  agentBranches: ReadonlySet<string>,
): ScmPrListItem[] => {
  const j = JSON.parse(text) as unknown;
  if (!Array.isArray(j)) return [];
  return (j as Array<Record<string, unknown>>).map((p) => {
    const head = str(p.headRefName);
    const comments = commentCount(p.comments);
    const reviewers = p.reviewRequests === undefined && p.latestReviews === undefined ? undefined : reviewersOf(p.reviewRequests, p.latestReviews);
    return {
      ...(comments === undefined ? {} : { comments }),
      ...(reviewers === undefined ? {} : { reviewers }),
      projectId: project.id,
      projectName: project.name,
      number: count(p.number),
      url: str(p.url),
      title: str(p.title),
      head,
      base: str(p.baseRefName),
      prState: str(p.state),
      isDraft: p.isDraft === true,
      reviewDecision: str(p.reviewDecision),
      mergeable: str(p.mergeable),
      ...rollupOf(p.statusCheckRollup),
      additions: count(p.additions),
      deletions: count(p.deletions),
      updatedAt: str(p.updatedAt),
      createdAt: str(p.createdAt),
      byAgent: agentBranches.has(head),
      author: str((p.author as Record<string, unknown> | null | undefined)?.login),
    };
  });
};

export const ISSUE_LIST_FIELDS = "number,url,title,state,author,assignees,labels,updatedAt,createdAt,comments";
/** P8b: gh's `comments` is every comment in full; only their count is kept (and read). */
export const ISSUE_LIST_JQ = "map(.comments |= (if type == \"array\" then length else . end))";

const logins = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => str((x as Record<string, unknown> | null)?.login)).filter((l) => l !== "") : [];

/** `gh issue list --json ISSUE_LIST_FIELDS` (pure). */
export const parseIssueList = (text: string, project: { readonly id: string; readonly name: string }): ScmIssueListItem[] => {
  const j = JSON.parse(text) as unknown;
  if (!Array.isArray(j)) return [];
  return (j as Array<Record<string, unknown>>).map((i) => {
    const comments = commentCount(i.comments);
    return {
      projectId: project.id,
      projectName: project.name,
      number: count(i.number),
      url: str(i.url),
      title: str(i.title),
      issueState: str(i.state),
      author: str((i.author as Record<string, unknown> | null | undefined)?.login),
      assignees: logins(i.assignees),
      labels: Array.isArray(i.labels) ? i.labels.map((l) => str((l as Record<string, unknown> | null)?.name)).filter((n) => n !== "") : [],
      updatedAt: str(i.updatedAt),
      createdAt: str(i.createdAt),
      ...(comments === undefined ? {} : { comments }),
    };
  });
};

export const ISSUE_VIEW_FIELDS = "number,url,title,body,state";

/** `gh issue view --json ISSUE_VIEW_FIELDS` (pure); null when it is not an issue. */
export const parseIssueView = (text: string): { number: number; url: string; title: string; body: string } | null => {
  const j = JSON.parse(text) as unknown;
  if (j === null || typeof j !== "object" || Array.isArray(j)) return null;
  const i = j as Record<string, unknown>;
  const number = count(i.number);
  const url = str(i.url);
  if (number === 0 || !/^https?:\/\//.test(url)) return null;
  return { number, url, title: str(i.title), body: str(i.body) };
};

export const PR_VIEW_FIELDS ="number,url,state,title,isDraft,reviewDecision,mergeable,mergeStateStatus,headRefOid,baseRefName";
export const PR_CHECK_FIELDS = "name,state,bucket,link,workflow";
/** `gh pr checks` exits 8 while checks are pending; its JSON is still complete. */
export const CHECKS_PENDING_EXIT = 8;
/** `gh pr checks` also exits 1 when the PR has no checks at all (and for real errors). */
export const CHECKS_NONE_EXIT = 1;
const NO_CHECKS = /no checks reported/i;

/**
 * `gh pr checks`' answer: its list, or null when the fetch failed. Exit 1 counts only with a JSON
 * list or gh's "no checks reported", since gh also exits 1 for network and rate-limit errors.
 */
export const checksFrom = (r: GhResult): ScmPrCheck[] | null => {
  const list = (): ScmPrCheck[] | null => {
    try {
      const j = JSON.parse(r.stdout) as unknown;
      return Array.isArray(j) ? parseChecks(r.stdout) : null;
    } catch {
      return null;
    }
  };
  if (r.ok) return r.stdout.trim() === "" ? [] : list();
  if (r.failure !== "exit" || r.exitCode !== CHECKS_NONE_EXIT) return null;
  return list() ?? (NO_CHECKS.test(r.stderr) ? [] : null);
};
export const PR_CREATE_TIMEOUT_MS = CREATE_TIMEOUT_MS;
