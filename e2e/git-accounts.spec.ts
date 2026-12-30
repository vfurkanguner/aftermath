// Pull requests somewhere other than GitHub, on the real built app: a project on gitlab.com before
// anybody is signed in there, then an account at a stand-in Gitea (connected in Settings), its pull
// requests from "Push and open" to the merge, its issues, and the account taken away again.
//
// How this can fail (written before the code):
// - a list on another server says "GitHub", or asks to sign in with `gh`;
// - a refused token is kept, or its words do not say what was wrong;
// - the token is shown or readable again after it was saved;
// - a merge goes out without the commit the owner saw.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git } from "./helpers/board";
import { fakeGitea, GITEA_TOKEN } from "./helpers/fake-gitea";
import { openSettings } from "./helpers/phase9";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";
import { openScmFromSidebar } from "./helpers/scm";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
let gitea: Awaited<ReturnType<typeof fakeGitea>> | null = null;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
  await gitea?.close();
  gitea = null;
});
test.afterAll(() => writeReport());

const tab = (page: Page, id: string) => page.getByTestId(`scm-tab-${id}`).click({ timeout: UI_MS });
const holds = (dir: string, what: string): boolean =>
  readdirSync(dir).some((n) => {
    const p = join(dir, n);
    const s = statSync(p, { throwIfNoEntry: false });
    return s === undefined ? false : s.isDirectory() ? holds(p, what) : s.isFile() && s.size < 50_000_000 && readFileSync(p).includes(what);
  });

test("git-accounts", async () => {
  test.setTimeout(180_000);
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-gitea-")));
  const [bare, repo] = [join(parent, "remote.git"), join(parent, "beacon-api")];
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  gitea = await fakeGitea(bare);
  const { origin, address, merges, pulls } = gitea;
  // GitHub's row is a stand-in's too, never this machine's own account.
  const gh = join(parent, "gh");
  writeFileSync(gh, "#!/bin/sh\necho ada\n", { mode: 0o755 });
  const e = await setupP13(tr, { AFTERMATH_TEST_GH_BIN: gh, AFTERMATH_TEST_GIT_FILE_REMOTE: "on", AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000) }, () => {
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    for (const [k, v] of [["user.name", "Ada"], ["user.email", "ada@example.invalid"], ["commit.gpgsign", "false"], [`url.file://${bare}.insteadOf`, origin]] as const) git(repo, "config", k, v);
    writeFileSync(join(repo, "README.md"), "beacon\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "switch", "-q", "-c", "feature/login");
    writeFileSync(join(repo, "src", "login.ts"), "export const login = 1;\n");
    git(repo, "add", "src/login.ts");
    git(repo, "commit", "-q", "-m", "Add sign-in");
    git(repo, "remote", "set-url", "origin", "https://gitlab.com/acme/beacon-api.git");
    return repo;
  });
  const page = e.page;
  await openScmFromSidebar(page, e.projectId, UI_MS);

  // On gitlab.com, before anybody is signed in there.
  await tab(page, "pr");
  const missing = page.getByTestId("forge-not-connected");
  await expect(missing).toContainText("Connect GitLab to see pull requests", { timeout: UI_MS });
  await expect(missing).toContainText("lives on gitlab.com");
  await screenshot(page, "git-accounts", "not-connected");
  await missing.getByTestId("connect-forge-open").click();
  const dialog = page.getByTestId("connect-forge");
  await expect(dialog).toContainText("Connect GitLab");
  await screenshot(page, "git-accounts", "connect-gitlab");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Settings: a wrong token is refused and not kept, then the right one is.
  git(repo, "remote", "set-url", "origin", origin);
  const settings = await openSettings(page, "accounts");
  const row = (kind: string) => settings.locator(`[data-testid="git-account-row"][data-kind="${kind}"]`);
  await expect(row("gitlab")).toContainText("Not connected", { timeout: UI_MS });
  await expect(row("github")).toContainText("ada");
  await settings.getByTestId("git-account-connect-gitea").click();
  await dialog.getByTestId("connect-forge-address").fill(address);
  await dialog.getByTestId("connect-forge-token").fill("a-wrong-token");
  await dialog.getByTestId("connect-forge-submit").click();
  await expect(dialog.getByTestId("connect-forge-error")).toContainText("did not accept this token", { timeout: UI_MS });
  await screenshot(page, "git-accounts", "token-refused");
  await expect(row("gitea")).toContainText("Not connected");
  await dialog.getByTestId("connect-forge-token").fill(GITEA_TOKEN);
  await dialog.getByTestId("connect-forge-submit").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(row("gitea")).toContainText("ada · 127.0.0.1", { timeout: UI_MS });
  await row("gitea").scrollIntoViewIfNeeded();
  await screenshot(page, "git-accounts", "accounts");
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);

  // "Push and open" there, then its page.
  await page.getByTestId("pull-requests-merged").click();
  await page.getByTestId("pull-requests-open").click();
  await page.getByTestId("pull-requests-new").click();
  await expect(page.getByTestId("new-pull-request-title")).toHaveValue("Add sign-in", { timeout: UI_MS });
  await page.getByTestId("new-pull-request-body").fill("People sign in with a link.");
  await page.getByTestId("new-pull-request-open").click();
  const pr = page.getByTestId("pull-request");
  await expect(pr).toHaveAttribute("data-number", "12", { timeout: UI_MS });
  expect(git(bare, "rev-parse", "feature/login")).toBe(git(repo, "rev-parse", "feature/login"));
  expect(pulls[0]).toMatchObject({ head: "feature/login", title: "Add sign-in", body: expect.stringContaining("People sign in with a link.") as string });
  await expect(page.getByTestId("pull-request-status-row").first()).toContainText("Checks passed", { timeout: UI_MS });
  await screenshot(page, "git-accounts", "pull-request");
  await expect(pr).not.toContainText("GitHub");
  await page.getByTestId("pull-request-tab-files").click();
  await expect(page.getByTestId("pull-request-file")).toHaveAttribute("data-path", "src/login.ts", { timeout: UI_MS });

  // The list has it, with its check.
  await page.getByTestId("pull-request-back").click();
  await expect(page.locator('[data-testid="pull-requests-row"][data-number="12"]').getByTestId("pull-requests-checks")).toHaveText("Checks passed", { timeout: UI_MS });
  await tab(page, "issues");
  await expect(page.getByTestId("git-issues")).toContainText("Sign-in link expires too soon", { timeout: UI_MS });
  await tab(page, "pr");

  // The merge names the commit that was seen.
  await page.locator('[data-testid="pull-requests-row"][data-number="12"]').getByTestId("pull-requests-link").click();
  await page.getByTestId("pull-request-merge").click({ timeout: UI_MS });
  await expect(pr).toHaveAttribute("data-state", "merged", { timeout: UI_MS });
  expect(merges).toEqual([expect.objectContaining({ do: "squash", head_commit_id: git(repo, "rev-parse", "feature/login") })]);

  // The token is nowhere in the app's files as it was typed; Disconnect forgets the account.
  expect(holds(e.dataDir, GITEA_TOKEN)).toBe(false);
  await openSettings(page, "accounts");
  await row("gitea").getByTestId("git-account-menu").click();
  await page.getByTestId("git-account-disconnect").click();
  await expect(row("gitea")).toContainText("Not connected", { timeout: UI_MS });
});
