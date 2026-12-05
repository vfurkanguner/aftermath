import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { launchApp, type Launched } from "./launch";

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

/** Adds `repo` through the sidebar and waits for its row and the draft view. */
export async function addProject(launched: Launched, repo: string): Promise<void> {
  const { app, page } = launched;
  await stubFolderDialog(app, repo);
  await page.getByTestId("add-project").click();
  await expect(page.getByTestId("project-row").filter({ hasText: repoName(repo) })).toBeVisible({
    timeout: UI_TIMEOUT_MS,
  });
  await expect(page.getByTestId("draft-thread")).toBeVisible();
}

export async function send(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer-input").fill(text);
  await page.getByTestId("composer-send").click();
}

/** Hovers the status line and reads `pid: <n>` from its details. */
export async function serverPid(page: Page): Promise<number> {
  // The Settings modal's overlay covers the status line: close it first.
  const settings = page.getByTestId("settings-panel");
  if ((await settings.count()) > 0) {
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  }
  await page.getByTestId("server-status").hover();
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
