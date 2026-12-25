// The Git page's flows, on the real built app with the scripted agent, a local bare remote and a
// stand-in `gh` (`AFTERMATH_TEST_GH_BIN`): pull when behind, a push the remote turns away, a remote
// that cannot be reached, a merge resolved conflict by conflict, and pull requests from the list to
// the merge and "Push and open".
//
// How this can fail (written before the code):
// - "Pull and push" forces, loses a commit of either side, or pushes past a conflict;
// - "Try now" (or coming back online) pushes instead of fetching;
// - a side picked in the merge screen writes the other one, or Finish runs with conflicts left;
// - a pull request is merged, or its branch pushed, before the owner's click, or with other options
//   than the ones shown.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git } from "./helpers/board";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";
import { openScmFromSidebar } from "./helpers/scm";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
const ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000),
};

const SERVER = `import { createServer } from "node:http";
import { app } from "./app";

const port = 8080;
const host = "0.0.0.0";

const server = createServer(app);
server.keepAliveTimeout = 5000;

server.listen(port, host, () => {
  console.log("ready");
});
`;
const commitAll = (dir: string, message: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
};
const configure = (dir: string, name: string) => {
  git(dir, "config", "user.name", name);
  git(dir, "config", "user.email", `${name.toLowerCase()}@example.invalid`);
  git(dir, "config", "commit.gpgsign", "false");
};

/** A clone (`beacon-api`) of a bare `main`, and a teammate's clone beside it. */
function makeRepo(): { repo: string; mate: string; bare: string } {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-flow-")));
  const bare = join(parent, "remote.git");
  const mate = join(parent, "mate");
  const repo = join(parent, "beacon-api");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(join(mate, "src"), { recursive: true });
  git(mate, "init", "-q", "-b", "main");
  configure(mate, "Mert");
  writeFileSync(join(mate, "src", "server.ts"), SERVER);
  writeFileSync(join(mate, "src", "routes.ts"), 'export const routes = ["/"];\n');
  writeFileSync(join(mate, "package.json"), '{ "name": "beacon-api" }\n');
  commitAll(mate, "init");
  git(mate, "remote", "add", "origin", bare);
  git(mate, "push", "-q", "-u", "origin", "main");
  git(parent, "clone", "-q", bare, repo);
  configure(repo, "Ada");
  return { repo, mate, bare };
}

/** `n` commits of the teammate, pushed. */
const mateCommits = (mate: string, n: number, tag: string) => {
  git(mate, "pull", "-q", "--rebase");
  for (let i = 1; i <= n; i += 1) {
    writeFileSync(join(mate, `${tag}-${i}.txt`), "x\n");
    commitAll(mate, `${tag} ${i}`);
  }
  git(mate, "push", "-q");
};
const subjects = (dir: string, ref = "main") => git(dir, "log", "--format=%s", ref).split("\n");

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const tab = (page: Page, id: string) => page.getByTestId(`scm-tab-${id}`).click({ timeout: UI_MS });

test("git-flow-sync", async () => {
  test.setTimeout(180_000);
  let made: ReturnType<typeof makeRepo> | null = null;
  const e = await setupP13(tr, ENV, () => {
    made = makeRepo();
    return made.repo;
  });
  const { repo, mate, bare } = made as unknown as ReturnType<typeof makeRepo>;
  const page = e.page;
  const panel = await openScmFromSidebar(page, e.projectId, UI_MS);

  // Behind: Fetch finds the teammate's commits, the same button then pulls them.
  mateCommits(mate, 3, "mate");
  await page.getByTestId("scm-fetch").click({ timeout: UI_MS });
  // The app's own sync fetch fast-forwards a clean checkout; a changed one waits for Pull.
  await expect.poll(() => subjects(repo, "origin/main")[0], { timeout: UI_MS }).toBe("mate 3");
  await expect.poll(() => subjects(repo)[0], { timeout: UI_MS }).toBe("mate 3");
  writeFileSync(join(repo, "src", "server.ts"), SERVER.replace("8080", "Number(env.PORT ?? 8080)"));
  writeFileSync(join(repo, "NOTES.md"), "notes\n");
  mateCommits(mate, 3, "later");
  await page.getByTestId("scm-fetch").click({ timeout: UI_MS });
  const pull = page.getByTestId("scm-pull");
  await expect(pull).toContainText("Pull origin", { timeout: UI_MS });
  await expect(pull).toContainText("3 new commits");
  await expect(page.getByTestId("scm-behind")).toHaveText("3");
  await screenshot(page, "ui-v3-git-flow", "pull");
  await pull.click();
  await expect.poll(() => subjects(repo)[0], { timeout: UI_MS }).toBe("later 3");
  await expect(page.getByTestId("scm-fetch")).toBeVisible({ timeout: UI_MS });

  // Changes: letters, the plain diff, side by side, the author's initial, then two commits.
  await expect(panel.getByTestId("scm-changes-count")).toHaveText("2");
  await page.locator('[data-testid="scm-row"][data-path="src/server.ts"]').getByTestId("scm-row-open").click();
  await expect(page.getByTestId("scm-diff")).toHaveAttribute("data-path", "src/server.ts", { timeout: UI_MS });
  await expect(page.getByTestId("scm-hunk")).toHaveCount(0);
  await page.locator('[data-testid="scm-row"][data-path="src/server.ts"]').getByTestId("scm-row-stage").click();
  await page.getByTestId("scm-message").fill("Read port from env");
  await expect(page.getByTestId("scm-commit")).toHaveText("Commit 1 file to main", { timeout: UI_MS });
  await screenshot(page, "ui-v3-git-flow", "changes");
  await page.getByTestId("scm-side-by-side").click();
  await expect(page.getByTestId("scm-side-by-side")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("scm-commit").click();
  await expect(page.getByTestId("scm-notice")).toContainText("Committed", { timeout: UI_MS });
  await page.getByTestId("scm-stage-all").click();
  await page.getByTestId("scm-message").fill("Add notes");
  await page.getByTestId("scm-commit").click();
  await expect(page.getByTestId("scm-ahead")).toHaveText("2", { timeout: UI_MS });
  await expect(page.getByTestId("scm-clean")).toContainText("Nothing to commit");
  await page.getByTestId("scm-left-history").click();
  await expect(page.locator('[data-testid="scm-log-row"][data-unpushed="true"]')).toHaveCount(2, { timeout: UI_MS });
  await expect(page.getByTestId("scm-commit-detail")).toContainText("Add notes", { timeout: UI_MS });
  await screenshot(page, "ui-v3-git-flow", "history");

  // The remote moved meanwhile: the push is turned away, the banner says by how much and git's words.
  mateCommits(mate, 3, "race");
  await page.getByTestId("scm-push").click();
  const banner = page.getByTestId("scm-behind-banner");
  await expect(banner).toContainText("Origin has 3 commits you don’t have", { timeout: UI_MS });
  await expect(banner).toContainText("Pull them first, then your 2 commits go on top.");
  await expect(page.getByTestId("scm-push")).toContainText("Last push failed");
  await screenshot(page, "ui-v3-git-flow", "push-failed");
  await page.getByTestId("scm-push-details").click();
  await expect(page.getByTestId("scm-banner-detail")).not.toHaveText("");
  expect(subjects(bare)[0]).toBe("race 3");
  await page.getByTestId("scm-pull-push").click();
  await expect(banner).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(() => subjects(bare).slice(0, 5), { timeout: UI_MS }).toEqual(["Add notes", "Read port from env", "race 3", "race 2", "race 1"]);

  // Unreachable: the commit stays here; Try now fetches, and once it answers still pushes nothing.
  writeFileSync(join(repo, "offline.txt"), "x\n");
  commitAll(repo, "Made offline");
  const url = git(repo, "remote", "get-url", "origin");
  // An ssh that answers as one without a network: nothing leaves this machine.
  const ssh = join(repo, "..", "no-network-ssh");
  writeFileSync(ssh, '#!/bin/sh\necho "ssh: connect to host github.com port 22: Network is unreachable" >&2\nexit 255\n');
  chmodSync(ssh, 0o755);
  git(repo, "config", "core.sshCommand", ssh);
  git(repo, "remote", "set-url", "origin", "ssh://git@github.com/acme/beacon-api.git");
  await expect(page.getByTestId("scm-ahead")).toHaveText("1", { timeout: UI_MS });
  await page.getByTestId("scm-push").click();
  const offline = page.getByTestId("scm-offline");
  await expect(offline).toContainText("Can’t reach github.com", { timeout: UI_MS });
  await expect(offline).toContainText("Your commit is safe on this Mac.");
  await expect(page.getByTestId("scm-push")).toContainText("Can’t reach origin");
  await screenshot(page, "ui-v3-git-flow", "offline");
  await page.getByTestId("scm-offline-retry").click();
  await expect(panel).not.toHaveAttribute("data-busy", /.+/, { timeout: UI_MS });
  await expect(offline).toBeVisible();
  git(repo, "remote", "set-url", "origin", url);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(offline).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("scm-ahead")).toHaveText("1");
  expect(subjects(bare)[0]).toBe("Add notes");
});

test("git-flow-merge", async () => {
  test.setTimeout(180_000);
  let made: ReturnType<typeof makeRepo> | null = null;
  const e = await setupP13(tr, ENV, () => {
    made = makeRepo();
    const { repo } = made;
    git(repo, "switch", "-q", "-c", "feature/login");
    writeFileSync(join(repo, "src", "server.ts"), SERVER.replace("const port = 8080;", "const port = config.port;").replace('console.log("ready")', 'logger.info("listening", { port })'));
    writeFileSync(join(repo, "src", "routes.ts"), 'export const routes = ["/", "/login"];\n');
    writeFileSync(join(repo, "package.json"), '{ "name": "beacon-api", "version": "2" }\n');
    commitAll(repo, "Add sign-in");
    git(repo, "switch", "-q", "main");
    writeFileSync(join(repo, "src", "server.ts"), SERVER.replace("8080", "Number(env.PORT ?? 8082)").replace('"ready"', "`ready on ${port}`"));
    writeFileSync(join(repo, "src", "routes.ts"), 'export const routes = ["/", "/health"];\n');
    writeFileSync(join(repo, "package.json"), '{ "name": "beacon-api", "version": "3" }\n');
    commitAll(repo, "Read port from env");
    return repo;
  });
  const { repo } = made as unknown as ReturnType<typeof makeRepo>;
  const page = e.page;
  const before = git(repo, "rev-parse", "HEAD");
  const merge = () => {
    try {
      git(repo, "merge", "feature/login");
    } catch {
      // Stops at the conflicts.
    }
  };
  merge();
  await openScmFromSidebar(page, e.projectId, UI_MS);
  const screen = page.getByTestId("scm-merge");
  await expect(screen).toContainText("Merging feature/login", { timeout: UI_MS });
  await expect(page.getByTestId("scm-merge-left")).toHaveText("3 of 3 files need you");
  await expect(page.getByTestId("scm-merging")).toContainText("Merge in progress");
  await expect(page.getByTestId("scm-merge-finish")).toBeDisabled();

  // Cancel asks, then the branch is as it was.
  await page.getByTestId("scm-merge-cancel").click();
  await page.getByTestId("scm-merge-cancel-confirm-confirm").click();
  await expect(screen).toHaveCount(0, { timeout: UI_MS });
  expect(git(repo, "status", "--porcelain")).toBe("");
  merge();
  await expect(screen).toBeVisible({ timeout: UI_MS });

  const file = (path: string) => page.locator(`[data-testid="scm-conflict-file"][data-path="${path}"]`);
  const region = (i: number) => page.getByTestId("scm-conflict-region").nth(i);
  // package.json: theirs. Its only conflict is chosen, so the file is done and the next one opens.
  await file("package.json").click();
  await region(0).getByTestId("scm-region-theirs").click();
  await expect(page.getByTestId("scm-merge-left")).toHaveText("2 of 3 files need you", { timeout: UI_MS });
  expect(readFileSync(join(repo, "package.json"), "utf8")).toContain('"version": "2"');
  // server.ts: yours in the first, the owner's own lines in the second.
  await file("src/server.ts").click();
  await expect(page.getByTestId("scm-conflict-left")).toHaveText("2 of 2 left", { timeout: UI_MS });
  await expect(region(0).locator('[data-side="ours"]')).toContainText("Yours");
  await expect(region(0).locator('[data-side="ours"]')).toContainText("Number(env.PORT ?? 8082)");
  await region(0).getByTestId("scm-region-ours").click();
  await expect(page.getByTestId("scm-conflict-left")).toHaveText("1 of 2 left");
  expect(readFileSync(join(repo, "src", "server.ts"), "utf8")).toContain("<<<<<<<");
  await screenshot(page, "ui-v3-git-flow", "conflicts");
  await region(1).getByTestId("scm-region-edit").click();
  await page.getByTestId("scm-region-text").fill('  logger.info("ready", { port });');
  await page.getByTestId("scm-region-use").click();
  await expect(page.getByTestId("scm-merge-left")).toHaveText("1 of 3 files need you", { timeout: UI_MS });
  const server = readFileSync(join(repo, "src", "server.ts"), "utf8");
  expect(server).toBe(SERVER.replace("8080", "Number(env.PORT ?? 8082)").replace('console.log("ready")', 'logger.info("ready", { port })'));
  // routes.ts: both.
  await expect(page.getByTestId("scm-conflict-editor")).toHaveAttribute("data-path", "src/routes.ts", { timeout: UI_MS });
  await region(0).getByTestId("scm-region-both").click();
  await expect(page.getByTestId("scm-merge-left")).toHaveText("All 3 files are done", { timeout: UI_MS });
  expect(git(repo, "rev-parse", "HEAD")).toBe(before);
  await screenshot(page, "ui-v3-git-flow", "conflicts-done");
  await page.getByTestId("scm-merge-finish").click();
  await expect(screen).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("scm-notice")).toContainText("Merge finished", { timeout: UI_MS });
  expect(git(repo, "log", "-1", "--format=%s %P")).toBe(`Merge branch 'feature/login' ${before} ${git(repo, "rev-parse", "feature/login")}`);
  expect(readFileSync(join(repo, "src", "routes.ts"), "utf8")).toBe('export const routes = ["/", "/health"];\nexport const routes = ["/", "/login"];\n');
});

/** A `gh` with two open pull requests: #128 ready to merge (merged once asked to), #125 with a failed check. */
function fakeGh(): { bin: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  const log = join(dir, "calls");
  const merged = join(dir, "merged");
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const check = (workflowName: string, name: string, conclusion: string) => ({
    __typename: "CheckRun",
    workflowName,
    name,
    status: "COMPLETED",
    conclusion,
    startedAt: ago(13),
    completedAt: ago(10),
    detailsUrl: "https://github.com/acme/beacon-api/actions/runs/77/job/88",
  });
  const passed = ["lint", "types", "unit"].map((n) => check("ci", n, "SUCCESS"));
  const row = (number: number, title: string, headRefName: string, login: string, over: object) => ({
    number,
    url: `https://github.com/acme/beacon-api/pull/${number}`,
    title,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefName,
    baseRefName: "main",
    additions: 1,
    deletions: 0,
    updatedAt: ago(8),
    createdAt: ago(20),
    reviewDecision: "",
    statusCheckRollup: passed,
    author: { login, name: login === "ada" ? "Ada" : "Mert" },
    ...over,
  });
  const commits = [{ oid: "1".repeat(40), messageHeadline: "Send the link", authors: [{ name: "Ada", login: "ada" }], committedDate: ago(30) }];
  const login = {
    ...row(128, "Add sign-in", "feature/login", "ada", { reviewDecision: "APPROVED", statusCheckRollup: [...passed, check("e2e", "sign-in", "SUCCESS")] }),
    body: "People sign in with a link sent to their email. Links work once and expire after 15 minutes.",
    headRefOid: "a".repeat(40),
    isCrossRepository: false,
    mergeStateStatus: "CLEAN",
    comments: [],
    reviews: [{ author: { login: "mert", name: "Mert" }, state: "APPROVED", body: "Approved. The expired link page reads well.", submittedAt: ago(8) }],
    latestReviews: [{ author: { login: "mert", name: "Mert" }, state: "APPROVED" }],
    reviewRequests: [],
    changedFiles: 1,
    commits,
  };
  const limit = {
    ...row(125, "Limit requests per user", "rate-limit", "mert", { reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [check("e2e", "sign-in", "FAILURE"), ...passed], createdAt: ago(26 * 60) }),
    body: "Limits each user.",
    headRefOid: "b".repeat(40),
    isCrossRepository: false,
    mergeStateStatus: "UNSTABLE",
    comments: [{ author: { login: "ada", name: "Ada" }, body: "Can you add a test for the expired link?", createdAt: ago(8) }],
    reviews: [],
    latestReviews: [],
    reviewRequests: [{ __typename: "User", login: "lena", name: "Lena" }],
    changedFiles: 1,
    commits,
  };
  const diff = "diff --git a/src/login.ts b/src/login.ts\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/login.ts\n@@ -0,0 +1 @@\n+export const login = 1;\n";
  const bin = join(dir, "gh");
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(log)}, args + "\\n");
const login = ${JSON.stringify(login)};
const limit = ${JSON.stringify(limit)};
const merged = ${JSON.stringify(merged)};
if (fs.existsSync(merged)) login.state = "MERGED";
const say = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (args.includes("--jq .state")) say(login.state);
else if (args.startsWith("pr merge 128")) fs.writeFileSync(merged, "");
else if (args.startsWith("pr create")) { fs.readFileSync(0); say("https://github.com/acme/beacon-api/pull/125\\n"); }
else if (args.startsWith("pr list --head")) say([]);
else if (args.startsWith("pr list") && args.includes("--state open")) say([login, limit].filter((p) => p.state === "OPEN"));
else if (args.startsWith("pr list")) say([]);
else if (args.startsWith("pr view 128")) say(login);
else if (args.startsWith("pr view 125")) say(limit);
else if (args.startsWith("pr diff")) say(${JSON.stringify(diff)});
else if (args.startsWith("run view")) say("sign-in\\tRun tests\\t2026-01-01T00:00:00.0000000Z Error: the link did not expire\\n");
else if (args.startsWith("repo view")) say({ squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true, assignableUsers: [{ login: "ada", name: "Ada" }, { login: "mert", name: "Mert Kaya" }] });
else if (args.startsWith("api user")) say("ada\\n");
else if (args.startsWith("issue list")) say([]);
`,
  );
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("git-flow-pull-requests", async () => {
  test.setTimeout(180_000);
  const gh = fakeGh();
  let made: ReturnType<typeof makeRepo> | null = null;
  const e = await setupP13(tr, { ...ENV, AFTERMATH_TEST_GH_BIN: gh.bin }, () => {
    made = makeRepo();
    const { repo } = made;
    git(repo, "switch", "-q", "-c", "feature/login");
    writeFileSync(join(repo, "src", "login.ts"), "export const login = 1;\n");
    commitAll(repo, "Add sign-in");
    return repo;
  });
  const { bare, repo } = made as unknown as ReturnType<typeof makeRepo>;
  const page = e.page;
  await openScmFromSidebar(page, e.projectId, UI_MS);
  await tab(page, "pr");

  // The list: who and when, the checks, the review; the search narrows it.
  const row = (n: number) => page.locator(`[data-testid="pull-requests-row"][data-number="${n}"]`);
  await expect(row(128)).toContainText("Ada, 20 min ago", { timeout: UI_MS });
  await expect(row(128).getByTestId("pull-requests-checks")).toHaveText("Checks passed");
  await expect(row(128).getByTestId("pull-requests-review")).toHaveText("Approved");
  await expect(row(125).getByTestId("pull-requests-checks")).toHaveText("1 check failed");
  await expect(row(125).getByTestId("pull-requests-review")).toHaveText("Changes requested");
  await expect(page.getByTestId("pull-requests-open")).toHaveText("Open 2");
  await screenshot(page, "ui-v3-git-flow", "pull-requests");
  await page.getByTestId("pull-requests-search-open").click();
  await page.getByTestId("pull-requests-search").fill("limit");
  await expect(row(128)).toHaveCount(0);
  await expect(row(125)).toHaveCount(1);

  // A failed check: its log, Run again; no merge button.
  await row(125).getByTestId("pull-requests-link").click();
  const pr = page.getByTestId("pull-request");
  const status = page.getByTestId("pull-request-status-row");
  await expect(status).toHaveText(["e2e / sign-inFailed after 3m", "3 other checks passed", "Waiting for Lena’s review"], { timeout: UI_MS });
  await expect(page.getByTestId("pull-request-merge")).toHaveCount(0);
  await expect(page.getByTestId("pull-request-fix")).toBeVisible();
  await screenshot(page, "ui-v3-git-flow", "pull-request-checks-failed");
  await page.getByTestId("pull-request-log-toggle").click();
  await expect(page.getByTestId("pull-request-log")).toHaveText("Error: the link did not expire", { timeout: UI_MS });
  await page.getByTestId("pull-request-rerun").click();
  await expect(page.getByTestId("pull-request-notice")).toHaveAttribute("data-kind", "ok", { timeout: UI_MS });
  expect(gh.calls()).toContain("run rerun 77 --failed");

  // Ready: the conversation, the files, then Squash and merge with the branch deleted on GitHub.
  await page.getByTestId("pull-request-back").click();
  await row(128).getByTestId("pull-requests-link").click();
  await expect(status).toHaveText(["Checks passed4 of 4", "Mert approved", "No conflicts with main"], { timeout: UI_MS });
  await expect(page.getByTestId("pull-request-remark")).toHaveCount(2);
  await expect(page.getByTestId("pull-request-remark").nth(1)).toContainText("The expired link page reads well.");
  await expect(page.getByTestId("pull-request-delete-branch")).toBeChecked();
  await screenshot(page, "ui-v3-git-flow", "pull-request");
  await page.getByTestId("pull-request-tab-files").click();
  await expect(page.getByTestId("pull-request-file")).toHaveAttribute("data-path", "src/login.ts", { timeout: UI_MS });
  await page.getByTestId("pull-request-tab-talk").click();
  expect(gh.calls().filter((c) => c.startsWith("pr merge"))).toHaveLength(0);
  await page.getByTestId("pull-request-merge").click();
  await expect(pr).toHaveAttribute("data-state", "merged", { timeout: UI_MS });
  await expect(page.getByTestId("pull-request-merge")).toHaveCount(0);
  expect(gh.calls().filter((c) => c.startsWith("pr merge"))).toEqual([`pr merge 128 --squash --match-head-commit ${"a".repeat(40)}`]);
  expect(gh.calls().filter((c) => c.startsWith("api -X DELETE"))).toEqual(["api -X DELETE repos/{owner}/{repo}/git/refs/heads/feature/login"]);

  // New pull request: nothing is pushed before "Push and open"; then the branch is, and gh is asked.
  await page.getByTestId("pull-request-back").click();
  await page.getByTestId("pull-requests-new").click();
  await expect(page.getByTestId("new-pull-request-size")).toHaveText("1 commit, 1 file", { timeout: UI_MS });
  await expect(page.getByTestId("new-pull-request-title")).toHaveValue("Add sign-in");
  await page.getByTestId("new-pull-request-body").fill("People sign in with a link sent to their email.");
  await page.getByTestId("new-pull-request-add-reviewer").click();
  await page.locator('[data-testid="new-pull-request-person"][data-login="mert"]').click();
  await expect(page.getByTestId("new-pull-request-reviewer")).toHaveText("Mert Kaya");
  await screenshot(page, "ui-v3-git-flow", "new-pull-request");
  expect(git(bare, "branch", "--list", "feature/login")).toBe("");
  await page.getByTestId("new-pull-request-draft").check();
  await page.getByTestId("new-pull-request-open").click();
  await expect(pr).toHaveAttribute("data-number", "125", { timeout: UI_MS });
  expect(git(bare, "rev-parse", "feature/login")).toBe(git(repo, "rev-parse", "feature/login"));
  const create = gh.calls().find((c) => c.startsWith("pr create")) ?? "";
  for (const part of ["feature/login", "main", "Add sign-in", "mert", "--draft"]) expect(create).toContain(part);
});
