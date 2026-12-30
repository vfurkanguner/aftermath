import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { openBoardSettings } from "./helpers/board-settings";
import { launchApp, type Launched } from "./helpers/launch";
import { FAILED, fakeGithub, PASSED, RUNNING } from "./helpers/fake-github";
import { FIXTURES_DIR, openBoardIn, realPath, send, stubFolderDialog } from "./helpers/project";
import { createReporter } from "./helpers/report";
import { openSpotlight, typeQuery } from "./helpers/spotlight";

/*
 * Several repositories in one project: made from a folder that holds them, each thread changes the
 * ones it was given in a worktree of each, under one branch name, and its diff and undo show them apart.
 */

const { screenshot, record, writeReport } = createReporter("project-repos");
const UI_TIMEOUT_MS = 15_000;
const YEAR_S = 365 * 24 * 60 * 60;

let launched: Launched | undefined;
let root = "";
let shop = "";
let agent = "";
let github: ReturnType<typeof fakeGithub>;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid", ...args], { cwd, encoding: "utf8" });

/** The list of a folder's repositories is sorted by it. */
const lastChanged = (dir: string, ageS: number): void => {
  const at = Date.now() / 1000 - ageS;
  utimesSync(join(dir, ".git"), at, at);
};
const makeRepo = (name: string, files: Record<string, string>, ageS = 0): string => {
  const dir = join(shop, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  lastChanged(dir, ageS);
  return dir;
};

test.beforeEach(async () => {
  root = realPath(mkdtempSync(join(tmpdir(), "aftermath-repos-")));
  shop = join(root, "shop");
  mkdirSync(shop);
  makeRepo("shop-web", { "src/api.ts": "export const api = {};\n", "src/pages/profile.tsx": "export const Profile = () => null;\n" });
  makeRepo("shop-api", { "src/routes/index.ts": "export const routes = [];\n" }, 60);
  makeRepo("old-shop", { "index.php": "<?php\n" }, 2.2 * YEAR_S);
  agent = join(root, "agent");
  cpSync(join(FIXTURES_DIR, "echo.json"), join(agent, "echo.json"));
  github = fakeGithub(root, {
    "shop-web": { path: join(shop, "shop-web"), next: 212, checks: ["build", "types", "photo"].map(PASSED).concat(["e2e", "size"].map(RUNNING)) },
    "shop-api": { path: join(shop, "shop-api"), next: 84, checks: [PASSED("test")] },
  });
  lastChanged(join(shop, "shop-web"), 0);
  lastChanged(join(shop, "shop-api"), 60);
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: agent, AFTERMATH_TEST_SCHEDULER_TICK_MS: "500", ...github.env });
  await stubFolderDialog(launched.app, shop);
});

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (launched !== undefined && info.status !== "passed") await screenshot(launched.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await launched?.cleanup().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
  launched = undefined;
});
test.afterAll(() => writeReport());

/** Adds the folder: its repositories in use are picked, the old one is not. */
async function makeProject(page: Page): Promise<void> {
  await page.getByTestId("add-project").first().click();
  await expect(page.getByTestId("new-project-repo")).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  await page.getByTestId("new-project-create").click();
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-project")).toContainText("shop");
}

/** Checks count as all there a minute after a push (`CHECKS_SETTLE_MS`), at two looks; that there are none, after two. */
const SETTLED_MS = 200_000;

test("a-folder-of-repos-becomes-a-project", async () => {
  const { page, app } = launched!;
  await page.getByTestId("add-project").first().click();
  const dialog = page.getByTestId("new-project");
  await expect(dialog).toContainText("3 repos in this folder", { timeout: UI_TIMEOUT_MS });
  const row = (name: string) => dialog.locator(`[data-repo="${name}"]`);
  await expect(row("shop-web").getByRole("checkbox")).toBeChecked();
  await expect(row("shop-api").getByRole("checkbox")).toBeChecked();
  await expect(row("old-shop").getByRole("checkbox")).not.toBeChecked();
  await expect(row("old-shop")).toContainText("Last change 2 years ago");
  await row("shop-web").hover();
  await screenshot(page, "a-folder-of-repos-becomes-a-project", "found");
  await page.getByTestId("new-project-create").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_TIMEOUT_MS });

  // A new thread may change both; the project's own folder cannot be taken out.
  await page.getByTestId("composer-project").click();
  const repos = page.getByTestId("draft-repo");
  await expect(repos).toHaveCount(2);
  await expect(repos.nth(1)).toContainText("main", { timeout: UI_TIMEOUT_MS });
  await expect(repos.nth(0).getByRole("checkbox")).toBeDisabled();
  await expect(repos.nth(1).getByRole("checkbox")).toBeChecked();
  await screenshot(page, "a-folder-of-repos-becomes-a-project", "choose");
  await expect(page.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "true");
  await repos.nth(1).click();
  await expect(repos.nth(1).getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("draft-repos-change").click();
  await expect(page.getByTestId("composer-project-option")).toHaveCount(1);
  await page.keyboard.press("Escape");

  // Folders picked one by one.
  await openSpotlight(page);
  await typeQuery(page, "several folders");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveAttribute("data-kind", "folders", { timeout: UI_TIMEOUT_MS });
  await stubFolderDialog(app, join(shop, "old-shop"));
  await page.getByTestId("new-project-add").click();
  await expect(page.getByTestId("new-project-name")).toHaveValue("old-shop", { timeout: UI_TIMEOUT_MS });
  await stubFolderDialog(app, agent);
  await page.getByTestId("new-project-add").click();
  await expect(page.getByTestId("new-project-error")).toHaveText("That folder is not a Git repo.", { timeout: UI_TIMEOUT_MS });
  await stubFolderDialog(app, join(shop, "shop-api"));
  await page.getByTestId("new-project-add").click();
  await expect(page.getByTestId("new-project-repo")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await page.getByTestId("new-project-name").fill("legacy");
  await screenshot(page, "a-folder-of-repos-becomes-a-project", "folders");
  await page.getByTestId("new-project-create").click();
  await expect(page.getByTestId("composer-project")).toContainText("legacy", { timeout: UI_TIMEOUT_MS });
});

/** The thread's folder in a repository: the newest worktree there. */
const worktree = (name: string): { path: string; branch: string } => {
  const last = git(join(shop, name), "worktree", "list", "--porcelain").trim().split("\n\n").at(-1)!.split("\n");
  return { path: last[0]!.slice("worktree ".length), branch: last.find((l) => l.startsWith("branch "))!.slice("branch refs/heads/".length) };
};
const write = (path: string, text: string) => ({ type: "tool", name: "Write", input: { file_path: path }, output: "ok", apply: [{ op: "write", path, text }] });
const script = (word: string, ...steps: unknown[]) => writeFileSync(join(agent, `${word}.json`), JSON.stringify({ steps }));
const calls = 'export const api = {\n  async uploadPhoto(photo: File) {\n    return post("/avatar", { photo });\n  },\n};\n';

/** A thread that changed one file in shop-api and two in shop-web. */
async function changeBoth(page: Page) {
  await makeProject(page);
  await send(page, "Profile photos");
  await expect(page.getByText("You said: Profile photos")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const [web, api] = [worktree("shop-web"), worktree("shop-api")];
  const avatar = 'app.post("/avatar", signedIn, async (c) => {\n  const photo = await c.file("photo");\n  const url = await store(photo);\n  return c.json({ url });\n});\n';
  script(
    "Let",
    write(join(api.path, "src/routes/avatar.ts"), avatar),
    write(join(web.path, "src/api.ts"), calls),
    write(join(web.path, "src/pages/profile.tsx"), "export const Profile = () => <Photo />;\n"),
    { type: "text", text: "People can now add a photo to their profile." },
  );
  await send(page, "Let people add a profile photo.");
  await expect(page.getByTestId("turn-undo")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  return { web, api };
}

test("a-thread-changes-two-repos", async () => {
  const { page } = launched!;
  const { web, api } = await changeBoth(page);
  // A worktree in each, on a branch of the same name.
  expect(web.path).not.toBe(join(shop, "shop-web"));
  expect(api.path).not.toBe(join(shop, "shop-api"));
  expect(api.branch).toBe(web.branch);
  // The project's own checkouts stay as they were.
  expect(git(join(shop, "shop-api"), "status", "--porcelain")).toBe("");
  expect(git(join(shop, "shop-web"), "status", "--porcelain")).toBe("");

  await page.getByTestId("turn-review").click();
  const pane = page.getByTestId("review-pane");
  await expect(pane.getByTestId("review-totals")).toContainText("3 files changed", { timeout: UI_TIMEOUT_MS });
  await expect(pane.getByTestId("review-repo")).toHaveCount(2);
  await expect(pane.locator('[data-testid="review-repo"][data-repo="shop-api"] [data-testid="review-file"]')).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(pane.locator('[data-testid="review-repo"][data-repo="shop-web"] [data-testid="review-file"]')).toHaveCount(2);
  await expect(pane.locator('[data-testid="review-file-body"][data-mounted="true"]').first()).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await screenshot(page, "a-thread-changes-two-repos", "changes");

  await page.getByTestId("chat-worktree-menu").click();
  const branches = page.getByTestId("thread-repos");
  await expect(branches).toContainText(`${web.branch}, in 2 repos`);
  await expect(branches.locator('[data-repo="shop-web"]')).toContainText("2 files", { timeout: UI_TIMEOUT_MS });
  await expect(branches.locator('[data-repo="shop-api"]')).toContainText("from main");
  await screenshot(page, "a-thread-changes-two-repos", "branches");
  await page.keyboard.press("Escape");

  // Undone in one of them only.
  await page.getByTestId("turn-undo").click();
  const undo = page.getByTestId("undo-turn");
  await expect(undo.getByTestId("undo-turn-repo")).toHaveCount(2);
  await expect(page.getByTestId("undo-turn-confirm")).toHaveText("Undo in both");
  await screenshot(page, "a-thread-changes-two-repos", "undo");
  await undo.locator('[data-repo="shop-web"]').click();
  await expect(page.getByTestId("undo-turn-confirm")).toHaveText("Undo in shop-api");
  await page.getByTestId("undo-turn-confirm").click();
  await expect(page.getByTestId("turn-undone")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  expect(existsSync(join(api.path, "src/routes/avatar.ts"))).toBe(false);
  expect(readFileSync(join(web.path, "src/api.ts"), "utf8")).toBe(calls);
});

test("the-repos-of-a-project", async () => {
  const { page, app } = launched!;
  await makeProject(page);
  const projectId = await page.locator('[data-testid="sidebar-board"]').first().getAttribute("data-project-id");
  await openBoardIn(page, projectId!);
  await openBoardSettings(page, "repositories");
  const rows = page.getByTestId("repos-row");
  await expect(rows).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(rows.nth(1)).toContainText("main");
  await expect(page.getByTestId("repos-together")).toBeChecked();
  await page.getByTestId("repos-first").click();
  await page.getByTestId("repos-first-option").filter({ hasText: "shop-api" }).click();
  await expect(page.getByTestId("repos-first")).toHaveText("shop-api", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "the-repos-of-a-project", "settings");

  // Its folder was moved: the app is told where it is.
  renameSync(join(shop, "shop-api"), join(shop, "backend"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(rows.nth(1)).toContainText("any more", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "the-repos-of-a-project", "missing");
  await stubFolderDialog(app, join(shop, "backend"));
  await page.getByTestId("repos-find").click();
  await expect(rows.nth(1)).toContainText("main", { timeout: UI_TIMEOUT_MS });

  await stubFolderDialog(app, join(shop, "old-shop"));
  await page.getByTestId("repos-add").click();
  await expect(rows).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  await page.getByTestId("repos-add").click();
  await expect(page.getByTestId("repos-error")).toHaveText("That folder is in the project already.", { timeout: UI_TIMEOUT_MS });
  await rows.nth(2).getByTestId("repos-more").click();
  await page.getByTestId("repos-remove").click();
  await expect(page.getByTestId("repos-remove-confirm")).toContainText("Remove old-shop from shop?");
  await screenshot(page, "the-repos-of-a-project", "remove");
  await page.getByTestId("repos-remove-confirm-confirm").click();
  await expect(rows).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  expect(existsSync(join(shop, "old-shop", "index.php"))).toBe(true);
});

test("the-pull-requests-of-a-thread-merge-together", async () => {
  test.setTimeout(8 * 60_000);
  const { page } = launched!;
  const name = "the-pull-requests-of-a-thread-merge-together";
  const { web } = await changeBoth(page);
  const card = page.getByTestId("thread-pulls");
  const row = (repo: string) => card.locator(`[data-repo="${repo}"]`);

  await page.getByTestId("turn-open-pulls").click();
  const dialog = page.getByTestId("open-pulls");
  await expect(dialog).toContainText("They merge together once both pass.", { timeout: UI_TIMEOUT_MS });
  await expect(dialog.getByTestId("open-pulls-repo")).toHaveCount(2);
  await page.getByTestId("open-pulls-title").fill("Add profile photos");
  await page.getByTestId("open-pulls-title").hover();
  await screenshot(page, name, "open");
  await page.getByTestId("open-pulls-confirm").click();

  await expect(page.getByTestId("thread-pulls-headline")).toHaveText("Both are open. They merge together when the checks pass.", { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-open-pulls")).toHaveCount(0);
  await expect(row("shop-web")).toContainText("3 of 5 checks passed", { timeout: UI_TIMEOUT_MS });
  await expect(row("shop-api")).toContainText("Passed, waits for shop-web", { timeout: SETTLED_MS });
  expect(github.pulls("shop-web").map((p) => [p.title, p.head])).toEqual([["Add profile photos", web.branch]]);
  await screenshot(page, name, "waiting");

  // One fails: the agent repairs it, and what it changed is pushed by itself.
  github.change("shop-web", 212, { checks: [PASSED("build"), FAILED("the photo does not show")] });
  await expect(row("shop-web")).toContainText("Check failed: the photo does not show", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, name, "failed");
  script("The", write(join(web.path, "src/pages/profile.tsx"), "export const Profile = () => <Photo shown />;\n"), { type: "text", text: "The photo shows now." });
  await row("shop-web").getByTestId("thread-pulls-fix").click();
  await expect(page.getByText("The photo shows now.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("message-user-text").last()).toHaveText("Fix the check that failed on shop-web #212: the photo does not show");
  await expect.poll(() => git(join(root, "shop-web.git"), "show", `${web.branch}:src/pages/profile.tsx`), { timeout: UI_TIMEOUT_MS }).toContain("shown");
  expect(github.pulls("shop-api")[0]!.state).toBe("OPEN");

  github.change("shop-web", 212, { checks: [PASSED("build")] });
  await expect(page.getByTestId("thread-pulls-headline")).toHaveText("Both are merged.", { timeout: SETTLED_MS });
  const [api, site] = [github.pulls("shop-api")[0]!, github.pulls("shop-web")[0]!];
  expect([api.state, site.state]).toEqual(["MERGED", "MERGED"]);
  await screenshot(page, name, "merged");
  await page.getByTestId("thread-pulls-archive").click();
  await expect(page.getByTestId("thread-pulls-archive")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
});

test("only-one-pull-request-could-merge", async () => {
  test.setTimeout(8 * 60_000);
  const { page } = launched!;
  const name = "only-one-pull-request-could-merge";
  const { web } = await changeBoth(page);
  const card = page.getByTestId("thread-pulls");
  const row = (repo: string) => card.locator(`[data-repo="${repo}"]`);
  await page.getByTestId("turn-open-pulls").click();
  await expect(page.getByTestId("open-pulls-confirm")).toHaveText("Open both", { timeout: UI_TIMEOUT_MS });
  await page.getByTestId("open-pulls-confirm").click();
  await expect(card).toBeVisible({ timeout: UI_TIMEOUT_MS });

  // shop-api was merged by hand, and someone else changed the same lines of shop-web.
  const site = join(shop, "shop-web");
  writeFileSync(join(site, "src/api.ts"), "export const api = { base: 1 };\n");
  git(site, "commit", "-qam", "theirs");
  git(site, "push", "-q", "origin", "main");
  github.change("shop-api", 84, { state: "MERGED", mergedAt: new Date().toISOString() });
  github.change("shop-web", 212, { mergeable: "CONFLICTING" });
  await expect(page.getByTestId("thread-pulls-headline")).toContainText("shop-api is merged, but shop-web no longer fits.", { timeout: UI_TIMEOUT_MS });
  await expect(row("shop-web")).toContainText("Conflict in src/api.ts", { timeout: UI_TIMEOUT_MS });
  await row("shop-web").hover();
  await screenshot(page, name, "half-merged");

  await page.getByTestId("thread-pulls-back").click();
  await expect(row("shop-api")).toContainText("Taken back with #85", { timeout: SETTLED_MS });

  // The merge is begun in the thread's folder; the agent resolves it and the app finishes and pushes it.
  script("shop-web", write(join(web.path, "src/api.ts"), calls.replace("{\n", "{\n  base: 1,\n")), { type: "text", text: "Both changes are in." });
  await row("shop-web").getByTestId("thread-pulls-fix").click();
  await expect(page.getByText("Both changes are in.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect.poll(() => git(join(root, "shop-web.git"), "show", `${web.branch}:src/api.ts`), { timeout: UI_TIMEOUT_MS }).toContain("base: 1");
  github.change("shop-web", 212, { mergeable: "MERGEABLE", checks: [PASSED("build")] });
  // It was to go with the one that was taken back: the owner says when it merges.
  await page.getByTestId("thread-pulls-merge").click({ timeout: SETTLED_MS });
  await expect(row("shop-web")).toHaveAttribute("data-state", "merged", { timeout: UI_TIMEOUT_MS });
});

test("the-agent-asks-to-change-one-more-repo", async () => {
  const { page } = launched!;
  const name = "the-agent-asks-to-change-one-more-repo";
  await makeProject(page);
  await page.getByTestId("composer-project").click();
  await page.getByTestId("draft-repo").nth(1).click();
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-worktree-toggle").click();
  await send(page, "Profile photos");
  await expect(page.getByText("You said: Profile photos")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  const before = git(join(shop, "shop-api"), "worktree", "list");

  const ask = { type: "turnTool", server: "aftermath-repos", tool: "add_repo", input: { repo: "shop-api", why: "The photo is kept there" } };
  script("Let", ask, { type: "text", text: "Then I leave it." });
  await send(page, "Let people add a photo.");
  const card = page.getByTestId("approval-card");
  await expect(card.getByTestId("approval-title")).toContainText("Change shop-api too?", { timeout: UI_TIMEOUT_MS });
  await expect(card.getByTestId("approval-line")).toHaveText("The photo is kept there. It is not part of this thread yet.");
  await card.getByTestId("approval-title").hover();
  await screenshot(page, name, "ask");
  await card.getByTestId("approval-deny").click();
  await expect(page.getByText("Then I leave it.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  expect(git(join(shop, "shop-api"), "worktree", "list")).toBe(before);

  // Allowed: the same turn works there, and its changes count.
  const inApi = `d=$(git -C '${join(shop, "shop-api")}' worktree list --porcelain | sed -n 's/^worktree //p' | tail -1); echo 'export const avatar = 1;' > "$d/src/avatar.ts"`;
  script("Do", ask, { type: "exec", command: "/bin/sh", args: ["-c", inApi] }, { type: "text", text: "Kept there now." });
  await send(page, "Do it.");
  await card.getByTestId("approval-approve").click({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByText("Kept there now.")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-undo").last()).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-open-pulls")).toBeVisible();
  expect(worktree("shop-api").branch).toBe(worktree("shop-web").branch);
  await page.getByText("Kept there now.").hover();
  await screenshot(page, name, "allowed");
});
