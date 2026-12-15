import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { closeSettings, openSettings } from "./helpers/phase9";
import { FIXTURES_DIR } from "./helpers/project";

/*
 * Self-update (owner decision 2026-12-06): Settings › General › Self-update shows the running
 * build's commit and takes the app's own source repo (off while empty). With the launch facts the
 * packaged desktop hands its server (build sha, bundle, pid), the server writes the healthy marker
 * at boot and, when the repo is set, reports where it stands; the rail's self-update tile (and the
 * status bar's update chip) show a dot only while that line says a new build is coming. The build and the bundle swap itself
 * (osascript, mv, ditto, open) are not driven here: they replace the running app.
 */

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const SHOTS = join(import.meta.dirname, "artifacts", "self-update");

let app: Launched | null = null;
const scratch: string[] = [];
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `aftermath-self-update-${name}-`));
  scratch.push(dir);
  return dir;
};

const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();

/** A one-commit repo; returns its path and HEAD. */
const makeRepo = () => {
  const repo = tempDir("repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "self-update e2e\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "first");
  return { repo, head: git(repo, "rev-parse", "HEAD") };
};

test("self-update-settings", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  app = await launchApp({
    AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
    // Whatever the runner's env holds: no launch facts, so no self-update.
    AFTERMATH_BUILD_SHA: "",
    AFTERMATH_APP_BUNDLE: "",
    AFTERMATH_APP_PID: "",
  });
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  let settings = await openSettings(page);
  const section = settings.getByTestId("settings-self-update");
  await expect(section).toBeVisible({ timeout: UI_MS });
  // A dev run is not a packaged build: no commit, and self-update stays off.
  await expect(section.getByTestId("self-update-build-sha")).toHaveText("Not a packaged build");
  const input = section.getByTestId("self-update-repo-path");
  const save = section.getByTestId("self-update-save");
  await expect(input).toHaveValue("");
  await expect(save).toBeDisabled();
  await expect(section.getByTestId("self-update-status")).toHaveCount(0);

  // A relative path is refused.
  await input.fill("relative/aftermath");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(section.getByTestId("settings-error")).toHaveText("Could not save. Use an absolute path, or leave it empty.", {
    timeout: UI_MS,
  });

  // An absolute one is kept, and survives closing Settings.
  const repo = tempDir("plain");
  await input.fill(repo);
  await save.click();
  await expect(section.getByTestId("settings-error")).toHaveCount(0, { timeout: UI_MS });
  await expect(save).toBeDisabled({ timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "set.png") });
  await closeSettings(page);
  settings = await openSettings(page);
  await expect(settings.getByTestId("self-update-repo-path")).toHaveValue(repo);

  // Emptied: off again.
  await settings.getByTestId("self-update-repo-path").fill("");
  await settings.getByTestId("self-update-save").click();
  await expect(settings.getByTestId("self-update-save")).toBeDisabled({ timeout: UI_MS });
  await closeSettings(page);
  settings = await openSettings(page);
  await expect(settings.getByTestId("self-update-repo-path")).toHaveValue("");
});

test("self-update-status", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  const { repo, head } = makeRepo();
  const bundle = join(tempDir("bundle"), "Aftermath.app");
  app = await launchApp({
    AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
    // What the packaged desktop hands its server.
    AFTERMATH_BUILD_SHA: head,
    AFTERMATH_APP_BUNDLE: bundle,
    AFTERMATH_APP_PID: String(process.pid),
  });
  const { page, dataDir } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  // Booted: the healthy marker holds this build's commit (what a swap script waits for).
  const marker = join(dataDir, "self-update", "healthy");
  await expect.poll(() => (existsSync(marker) ? readFileSync(marker, "utf8") : null), { timeout: UI_MS }).toBe(head);

  const settings = await openSettings(page);
  const section = settings.getByTestId("settings-self-update");
  await expect(section.getByTestId("self-update-build-sha")).toHaveText(head.slice(0, 12));
  await expect(section.getByTestId("self-update-build-sha")).toHaveAttribute("title", head);

  // The repo at the build's commit: up to date.
  const status = section.getByTestId("self-update-status");
  await section.getByTestId("self-update-repo-path").fill(repo);
  await section.getByTestId("self-update-save").click();
  await expect(status).toHaveText("Up to date", { timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "up-to-date.png") });
  // Up to date is no update: the rail's self-update tile has no dot nor update label, and the
  // status bar has no update chip.
  await expect(page.getByTestId("rail-self-update")).toHaveAttribute("data-update", "false");
  await expect(page.getByTestId("rail-self-update-dot")).toHaveCount(0);
  await expect(page.getByTestId("rail-self-update")).toHaveAttribute("aria-label", "Self-update");
  await expect(page.getByTestId("status-update")).toHaveCount(0);

  // A path git cannot read (missing: a temp folder may itself sit inside a repo, the card's worktree).
  const notRepo = join(tempDir("not-a-repo"), "missing");
  await section.getByTestId("self-update-repo-path").fill(notRepo);
  await section.getByTestId("self-update-save").click();
  await expect(status).toHaveText(`Cannot read HEAD of ${notRepo}`, { timeout: UI_MS });

  // The repo moved on: the new commit waits for the board to have been idle for 2 minutes.
  writeFileSync(join(repo, "README.md"), "self-update e2e, moved on\n");
  git(repo, "commit", "-q", "-am", "second");
  const moved = git(repo, "rev-parse", "HEAD");
  await section.getByTestId("self-update-repo-path").fill(repo);
  await section.getByTestId("self-update-save").click();
  await expect(status).toHaveText(`${moved.slice(0, 7)} waits for the board to be idle`, { timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "waiting.png") });

  // The rail's self-update tile reads that very line (the server's own wording, shared through
  // @aftermath/contracts): a new build is coming, so the dot and the update label show, and the
  // status bar's update chip with them. The tile opens Settings › General's self-update section.
  await closeSettings(page);
  const tile = page.getByTestId("rail").getByTestId("rail-self-update");
  await expect(tile).toHaveAttribute("data-update", "true", { timeout: UI_MS });
  await expect(tile.getByTestId("rail-self-update-dot")).toBeVisible();
  await expect(tile).toHaveAttribute("aria-label", "Update Aftermath: new build on main");
  await expect(page.getByTestId("status-update")).toBeVisible({ timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "rail-dot.png") });
  await tile.click();
  const reopened = page.getByTestId("settings-self-update");
  await expect(reopened).toBeVisible({ timeout: UI_MS });
  await expect(reopened.getByTestId("self-update-status")).toHaveText(`${moved.slice(0, 7)} waits for the board to be idle`);

  // Off: the status line goes, and the rail's dot with it.
  await reopened.getByTestId("self-update-repo-path").fill("");
  await reopened.getByTestId("self-update-save").click();
  await expect(reopened.getByTestId("self-update-status")).toHaveCount(0, { timeout: UI_MS });
  await closeSettings(page);
  await expect(tile).toHaveAttribute("data-update", "false", { timeout: UI_MS });
  await expect(tile.getByTestId("rail-self-update-dot")).toHaveCount(0);
  await expect(tile).toHaveAttribute("aria-label", "Self-update");
  await expect(page.getByTestId("status-update")).toHaveCount(0);
});
