import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScmRefused } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { gitTest as test } from "../../test-support/git-test.js";
import * as Page from "./pr-page.js";
import * as Scm from "./scm-service.js";

/** The pull request page and "New pull request" with a stand-in `gh` and a local bare remote. */

let dir = "";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-pr-page-")));
});
afterEach(() => {
  delete process.env.AFTERMATH_TEST_GH_BIN;
  rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();
const run = <A>(e: Effect.Effect<A, ScmRefused>) => Effect.runPromise(e);
const refusal = async (e: Effect.Effect<unknown, ScmRefused>) => {
  const exit = await Effect.runPromiseExit(e);
  if (Exit.isSuccess(exit)) throw new Error("expected a refusal");
  return JSON.stringify(exit.cause);
};

/** `gh` answering by the start of its arguments; every call is logged, with its stdin when it has one. */
const fakeGh = (answers: Record<string, unknown>, fails: Record<string, string> = {}) => {
  const bin = join(dir, "gh");
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, args + "\\n");
if (args.includes("--body-file=-")) fs.writeFileSync(${JSON.stringify(join(dir, "stdin"))}, fs.readFileSync(0));
const pick = (o) => Object.keys(o).find((k) => args.startsWith(k));
const fails = ${JSON.stringify(fails)};
const answers = ${JSON.stringify(answers)};
const f = pick(fails);
if (f !== undefined) { process.stderr.write(fails[f] + "\\n"); process.exit(1); }
const a = answers[pick(answers)];
process.stdout.write(a === undefined ? "" : typeof a === "string" ? a : JSON.stringify(a));
`,
    { mode: 0o755 },
  );
  process.env.AFTERMATH_TEST_GH_BIN = bin;
};
const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);

const SHA = "a".repeat(40);
const repoAt = (path: string): Scm.ScmRepo => ({ projectId: "p", dir: path, isProject: true, testAllowFileProtocol: true });

/** A clone of a bare remote: `main` pushed, `feature/login` with two commits and three files on top. */
const project = () => {
  const bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const path = join(dir, "proj");
  git(dir, "clone", "-q", bare, path);
  git(path, "checkout", "-q", "-B", "main");
  const commit = (message: string, ...files: string[]) => {
    for (const f of files) writeFileSync(join(path, f), `${message}\n`);
    git(path, "add", ".");
    git(path, "commit", "-q", "-m", message);
  };
  commit("init", "a.txt");
  git(path, "push", "-q", "-u", "origin", "main");
  git(path, "checkout", "-q", "-b", "feature/login");
  commit("Add the form", "form.ts", "link.ts");
  commit("Expire old links", "expire.ts");
  return { bare, path, repo: repoAt(path) };
};

test("one pull request: conversation in order, checks, reviewers and merge methods", async () => {
  fakeGh({
    "pr view 128": {
      number: 128,
      url: "https://github.com/acme/beacon/pull/128",
      title: "Add sign-in",
      body: "People sign in with a link.",
      state: "OPEN",
      author: { login: "ada", name: "Ada Lin" },
      headRefName: "feature/login",
      baseRefName: "main",
      headRefOid: SHA,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      createdAt: "2026-12-20T10:00:00Z",
      comments: [{ author: { login: "zoe" }, body: "Nice", createdAt: "2026-12-20T12:00:00Z" }],
      reviews: [
        { author: { login: "mert", name: "Mert Kaya" }, body: "Reads well.", state: "APPROVED", submittedAt: "2026-12-20T11:00:00Z" },
        { author: { login: "zoe" }, body: "", state: "COMMENTED", submittedAt: "2026-12-20T11:30:00Z" },
      ],
      latestReviews: [{ author: { login: "mert", name: "Mert Kaya" }, state: "APPROVED" }],
      reviewRequests: [{ login: "bo", name: "" }],
      changedFiles: 6,
      commits: [{ oid: SHA, messageHeadline: "Add the form", committedDate: "2026-12-20T09:00:00Z", authors: [{ login: "ada", name: "Ada Lin" }] }],
      statusCheckRollup: [
        {
          name: "sign-in",
          workflowName: "e2e",
          status: "COMPLETED",
          conclusion: "FAILURE",
          startedAt: "2026-12-20T10:00:00Z",
          completedAt: "2026-12-20T10:03:00Z",
          detailsUrl: "https://github.com/acme/beacon/actions/runs/77/job/88",
        },
        { name: "unit", status: "IN_PROGRESS", conclusion: "", detailsUrl: "https://github.com/acme/beacon/actions/runs/78/job/89" },
        { context: "deploy", state: "SUCCESS", targetUrl: "https://example.com/d" },
      ],
    },
    "repo view": { squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true },
  });
  const pr = await run(Page.prView(repoAt(dir), 128, new Set(["feature/login"])));
  expect(pr).toMatchObject({ number: 128, name: "Ada Lin", head: "feature/login", headSha: SHA, byAgent: true, fork: false, blocked: false, files: 6, methods: ["squash", "rebase"] });
  expect(pr.remarks.map((r) => [r.kind, r.login, r.review ?? "", r.body])).toEqual([
    ["opened", "ada", "", "People sign in with a link."],
    ["review", "mert", "APPROVED", "Reads well."],
    ["comment", "zoe", "", "Nice"],
  ]);
  expect(pr.reviewers.map((r) => [r.login, r.state])).toEqual([
    ["mert", "APPROVED"],
    ["bo", "REQUESTED"],
  ]);
  expect(pr.checks).toEqual([
    { name: "e2e / sign-in", state: "failed", url: "https://github.com/acme/beacon/actions/runs/77/job/88", seconds: 180, runId: "77", jobId: "88" },
    { name: "unit", state: "running", url: "https://github.com/acme/beacon/actions/runs/78/job/89", runId: "78", jobId: "89" },
    { name: "deploy", state: "passed", url: "https://example.com/d" },
  ]);
  fakeGh({ "pr view": "not json" });
  expect(await refusal(Page.prView(repoAt(dir), 1, new Set()))).toContain("unreadable");
});

test("merge: pinned to the commit the page showed; the branch is deleted on GitHub only, and never a fork's", async () => {
  const merge = (deleteBranch: boolean) => Page.prMerge(repoAt(dir), { number: 128, headSha: SHA, method: "squash", deleteBranch });
  const view = (fork: boolean) => ({ "pr view 128 --json headRefName": { headRefName: "feature/login", isCrossRepository: fork }, "pr view 128 --json state": "MERGED\n" });
  fakeGh(view(false));
  expect(await run(merge(true))).toEqual({ message: "Merged #128 and deleted feature/login" });
  expect(calls()).toContain(`pr merge 128 --squash --match-head-commit ${SHA}`);
  expect(calls()).toContain("api -X DELETE repos/{owner}/{repo}/git/refs/heads/feature/login");
  expect(calls().join("\n")).not.toContain("--delete-branch");

  rmSync(join(dir, "calls"));
  fakeGh(view(true));
  expect(await run(merge(true))).toEqual({ message: "Merged #128" });
  fakeGh(view(false));
  expect(await run(merge(false))).toEqual({ message: "Merged #128" });
  expect(calls().join("\n")).not.toContain("DELETE");

  // A merge queue takes it without merging it yet: the branch stays.
  fakeGh({ ...view(false), "pr view 128 --json state": "OPEN\n" });
  expect(await run(merge(true))).toEqual({ message: "Added #128 to the merge queue" });
  expect(calls().join("\n")).not.toContain("DELETE");

  fakeGh(view(false), { "pr merge": "Head branch was modified. Review and try the merge again." });
  expect(await refusal(merge(true))).toContain("Head branch was modified");
  expect(calls().join("\n")).not.toContain("DELETE");
  expect(await refusal(Page.prMerge(repoAt(dir), { number: 1, headSha: "--admin", method: "squash", deleteBranch: false }))).toContain("open it again");
});

test("a failed check: its log without the runner's prefixes, and the failed jobs run again once each", async () => {
  fakeGh({ "run view": "sign-in\tRun tests\t2026-12-20T10:00:01.1234567Z \u001b[31mError:\u001b[0m no link\nsign-in\tRun tests\t2026-12-20T10:00:02.1Z   at a.ts:3\n" });
  expect(await run(Page.checkLog(repoAt(dir), "77", "88"))).toEqual({ log: "Error: no link\n  at a.ts:3", truncated: false });
  expect(calls()).toEqual(["run view 77 --job 88 --log-failed"]);
  await run(Page.rerun(repoAt(dir), ["77", "77", "78"]));
  expect(calls().slice(1)).toEqual(["run rerun 77 --failed", "run rerun 78 --failed"]);
  expect(await refusal(Page.rerun(repoAt(dir), ["--all"]))).toContain("can't be run again");
  expect(await refusal(Page.checkLog(repoAt(dir), "7 7", undefined))).toContain("Not a check run");
});

test("a new pull request starts from the branch: what it holds, who can review, one already open", async () => {
  const { path, repo } = project();
  fakeGh({
    "repo view --json assignableUsers": { assignableUsers: [{ login: "ada", name: "Ada" }, { login: "mert", name: "Mert Kaya" }] },
    "api user": "ada\n",
    "pr list": [],
  });
  const start = await run(Page.prStart(repo, {}));
  expect(start).toMatchObject({ head: "feature/login", base: "main", commits: 2, files: 3, subject: "Expire old links", people: [{ login: "mert", name: "Mert Kaya" }] });
  expect([...start.heads].sort()).toEqual(["feature/login", "main"]);
  expect(start.bases).toEqual(["main"]);
  expect(start.existing).toBeUndefined();
  // From the base itself the other branch is offered; one already open is named.
  git(path, "checkout", "-q", "main");
  fakeGh({ "pr list": [{ number: 128 }] }, { "repo view": "HTTP 500" });
  const other = await run(Page.prStart(repo, {}));
  expect(other).toMatchObject({ head: "feature/login", existing: 128 });
  expect(other.people).toBeUndefined();
  fakeGh({}, { "": "gh auth login" });
  expect((await run(Page.prStart(repo, {}))).hint).toContain("gh auth login");

  const prompt = await run(Page.prDraftPrompt(repo, "feature/login", "main"));
  expect(prompt).toContain("- Expire old links");
  expect(prompt).toContain("+++ b/expire.ts");
  expect(await refusal(Page.prDraftPrompt(repo, "main", "main"))).toContain("the same");
  expect(Page.splitPrDraft("# Add sign-in\n\nPeople sign in.\n")).toEqual({ title: "Add sign-in", body: "People sign in." });
});

test("push and open: the text goes in by stdin, options never read as flags, and a refusal says the branch is pushed", async () => {
  const { bare, repo } = project();
  fakeGh({ "pr create": "https://github.com/acme/beacon/pull/129\n" });
  const pr = { head: "feature/login", base: "main", title: "--web", body: "People sign in.\n`x`", reviewers: ["mert", "acme/web"], draft: true };
  await run(Page.checkNewPr(pr));
  await run(Scm.push(repo, await run(Page.headOf(repo, pr.head, pr.base))));
  expect(git(bare, "log", "--format=%s", "feature/login")).toBe("Expire old links\nAdd the form\ninit");
  expect(await run(Page.prCreate(repo, pr))).toEqual({ number: 129, url: "https://github.com/acme/beacon/pull/129" });
  expect(calls()).toEqual(["pr create --head=feature/login --base=main --title=--web --body-file=- --reviewer=mert --reviewer=acme/web --draft"]);
  expect(readFileSync(join(dir, "stdin"), "utf8")).toBe(pr.body);
  fakeGh({}, { "pr create": "GraphQL: No commits between main and feature/login" });
  expect(await refusal(Page.prCreate(repo, pr))).toContain("feature/login is pushed, but the pull request could not be opened: GraphQL");
  expect(await refusal(Page.checkNewPr({ title: " ", reviewers: [] }))).toContain("title");
  expect(await refusal(Page.checkNewPr({ title: "x", reviewers: ["-x"] }))).toContain("not a GitHub name");
});

test("the diff of a pull request, file by file; a cut one drops its half file", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
    "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n",
  ].join("");
  const { files, truncated } = Page.parsePatch(patch, false);
  expect(truncated).toBe(false);
  expect(files.map((f) => [f.path, f.oldPath ?? "", f.status, f.additions, f.deletions])).toEqual([
    ["src/a.ts", "", "modified", 1, 1],
    ["new.ts", "old.ts", "renamed", 0, 0],
    ["gone.ts", "", "deleted", 0, 1],
  ]);
  expect(Page.parsePatch(patch, true)).toMatchObject({ truncated: true, files: { length: 2 } });
});
