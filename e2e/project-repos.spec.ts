import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { openBoardSettings } from "./helpers/board-settings";
import { launchApp, type Launched } from "./helpers/launch";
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

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid", ...args], { cwd, encoding: "utf8" });

const makeRepo = (name: string, files: Record<string, string>, ageS = 0): string => {
  const dir = join(shop, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  const at = Date.now() / 1000 - ageS;
  utimesSync(join(dir, ".git"), at, at);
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
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: agent });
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

test("a-thread-changes-two-repos", async () => {
  const { page } = launched!;
  await makeProject(page);
  await send(page, "Profile photos");
  await expect(page.getByText("You said: Profile photos")).toBeVisible({ timeout: UI_TIMEOUT_MS });

  // A worktree in each, on a branch of the same name.
  const worktree = (name: string): { path: string; branch: string } => {
    const last = git(join(shop, name), "worktree", "list", "--porcelain").trim().split("\n\n").at(-1)!.split("\n");
    return { path: last[0]!.slice("worktree ".length), branch: last.find((l) => l.startsWith("branch "))!.slice("branch refs/heads/".length) };
  };
  const web = worktree("shop-web");
  const api = worktree("shop-api");
  expect(web.path).not.toBe(join(shop, "shop-web"));
  expect(api.path).not.toBe(join(shop, "shop-api"));
  expect(api.branch).toBe(web.branch);

  const avatar = 'app.post("/avatar", signedIn, async (c) => {\n  const photo = await c.file("photo");\n  const url = await store(photo);\n  return c.json({ url });\n});\n';
  const calls = 'export const api = {\n  async uploadPhoto(photo: File) {\n    return post("/avatar", { photo });\n  },\n};\n';
  const write = (path: string, text: string) => ({ type: "tool", name: "Write", input: { file_path: path }, output: "ok", apply: [{ op: "write", path, text }] });
  writeFileSync(
    join(agent, "Let.json"),
    JSON.stringify({ steps: [write(join(api.path, "src/routes/avatar.ts"), avatar), write(join(web.path, "src/api.ts"), calls), write(join(web.path, "src/pages/profile.tsx"), "export const Profile = () => <Photo />;\n"), { type: "text", text: "People can now add a photo to their profile." }] }),
  );
  await send(page, "Let people add a profile photo.");
  await expect(page.getByTestId("turn-undo")).toBeVisible({ timeout: UI_TIMEOUT_MS });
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
