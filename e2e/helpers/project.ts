import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { launchApp, type Launched } from "./launch";
import { showSidebarTab } from "./sidebar-tab";

export { showSidebarTab };

const here = dirname(fileURLToPath(import.meta.url));
/** Absolute fixtures dir of the scripted fake agent. */
export const FIXTURES_DIR = resolve(here, "../fixtures/agent");
const UI_TIMEOUT_MS = 10_000;
/** An empty spot of the chat column, far from the sidebar status line. */
const POINTER_PARK = { x: 900, y: 500 };
const GIT_IDENTITY = ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid"];

/**
 * A temp git repo with `src/app.ts` and one commit. It sits one level inside its own
 * temp dir, so `<repo>/../outside.txt` never lands in the shared system temp dir.
 */
export function makeGitRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-repo-"));
  const repo = mkdtempSync(join(parent, "proj-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/app.ts"), "export const a = 1;\n");
  const git = (...args: string[]) => execFileSync("git", [...GIT_IDENTITY, ...args], { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return repo;
}

/** The folder the project row shows: the repo's basename. */
export const repoName = (repo: string): string => basename(repo);

/** The canonical path the server stores (macOS temp dirs resolve to /private/var/...). */
export const realPath = (path: string): string => realpathSync(path);

/** Replaces the native folder picker in the main process; `null` simulates Cancel. */
export async function stubFolderDialog(app: ElectronApplication, path: string | null): Promise<void> {
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = (async () =>
      p ? { canceled: false, filePaths: [p] } : { canceled: true, filePaths: [] }) as never;
  }, path);
}

export const launchChat = (opts: { dataDir?: string } = {}): Promise<Launched> =>
  launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR }, opts);

/**
 * A project's accordion under the sidebar panel's Projects, by name (owner 2026-12-15: the rail has
 * no project tiles; projects live only in the panel's accordions).
 */
export const projectTile = (page: Page, name: string): Locator =>
  page.locator(`[data-testid="sidebar-project"][data-project-name="${name}"]`);

/** A project's accordion, by id. */
export const projectTileById = (page: Page, projectId: string): Locator =>
  page.locator(`[data-testid="sidebar-project"][data-project-id="${projectId}"]`);

/** Every project's accordion (one per project in the current workspace). */
export const projectTiles = (page: Page): Locator => page.getByTestId("sidebar-project");

/** Opens `projectId`'s accordion under Projects (its caret row), when it is not open already. */
export async function openProjectAccordion(page: Page, projectId: string, timeout = UI_TIMEOUT_MS): Promise<void> {
  await showSidebarTab(page, "projects", timeout);
  const accordion = projectTileById(page, projectId);
  await expect(accordion).toBeVisible({ timeout });
  if ((await accordion.getAttribute("data-open")) !== "true") await accordion.getByTestId("sidebar-project-toggle").click({ timeout });
  await expect(accordion).toHaveAttribute("data-open", "true", { timeout });
}

/** A new chat in `projectId`: its accordion row's right-click menu, New chat. */
export async function newChatIn(page: Page, projectId: string): Promise<void> {
  await showSidebarTab(page, "projects");
  await page.locator(`[data-testid="sidebar-project-header"][data-project-id="${projectId}"]`).click({ button: "right" });
  await page.locator(`[data-testid="project-menu"][data-project-id="${projectId}"]`).getByTestId("project-menu-new-chat").click();
  // Back to Recents, where the chats' rows are.
  await showSidebarTab(page, "recents");
}

/** The Boards menu's row for `projectId`'s board (the Board card's caret opens the menu). */
export const boardOption = (page: Page, projectId: string): Locator =>
  page.locator(`[data-testid="sidebar-board-option"][data-project-id="${projectId}"]`);

/** The Board card's main part: opens the board the card names. */
export const boardCardOpen = (page: Page): Locator => page.getByTestId("sidebar-board-open");
/** The Board card's caret part: opens the Boards menu. */
export const boardCardSwitch = (page: Page): Locator => page.getByTestId("sidebar-board-switch");

/** Picks `projectId`'s board from the sidebar's Board card: the caret, then the board's row in its Boards menu (which opens it). */
export async function openBoardFromCard(page: Page, projectId: string): Promise<void> {
  await boardCardSwitch(page).click();
  await boardOption(page, projectId).click();
}

/**
 * Opens `projectId`'s board from the sidebar: the Board card's main part when the card already
 * names it, else picked from the caret's Boards menu (every board of the workspace).
 */
export async function openBoardIn(page: Page, projectId: string): Promise<void> {
  const named = page.locator(`[data-testid="sidebar-board"][data-project-id="${projectId}"]`);
  if ((await named.count()) > 0) await boardCardOpen(page).click();
  else await openBoardFromCard(page, projectId);
}

/** Adds `repo` through the sidebar and waits for its accordion under Projects and the draft view. */
export async function addProject(launched: Launched, repo: string): Promise<void> {
  const { app, page } = launched;
  await stubFolderDialog(app, repo);
  // With no project yet the empty state holds "+" (no tabs); after that it sits under Projects.
  if ((await page.getByTestId("sidebar-tabs").count()) > 0) await showSidebarTab(page, "projects");
  await page.getByTestId("add-project").click();
  // Attached: the first project shows the remembered tab (Recents by default), its accordion hidden.
  await expect(projectTile(page, repoName(repo))).toBeAttached({
    timeout: UI_TIMEOUT_MS,
  });
  await expect(page.getByTestId("draft-thread")).toBeVisible();
  // Back to Recents (the tab specs read chat rows from), as a fresh launch shows it.
  await showSidebarTab(page, "recents");
}

export async function send(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer-input").fill(text);
  await page.getByTestId("composer-send").click();
}

/** Hovers the account button and reads `pid: <n>` from its tooltip's server details. */
export async function serverPid(page: Page): Promise<number> {
  // The Settings modal's overlay covers the status line: close it first.
  const settings = page.getByTestId("settings-panel");
  if ((await settings.count()) > 0) {
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  }
  await page.getByTestId("sidebar-account").hover();
  const details = page.getByTestId("server-status-details");
  await expect(details).toContainText(/pid: \d+/);
  const pid = Number(/pid: (\d+)/.exec((await details.textContent()) ?? "")?.[1]);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  // Move off the status line so the tooltip (data dir path) never covers later screenshots.
  await page.mouse.move(POINTER_PARK.x, POINTER_PARK.y, { steps: 5 });
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  return pid;
}
