import { rmSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { writeFixtureSession } from "../packages/server/src/test-support/outside-session-fixture";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { p14 } from "./helpers/phase14";
import { addProject, FIXTURES_DIR, makeGitRepo, realPath } from "./helpers/project";

/*
 * UI 1 (owner request 2026-12-08): Scheduled tasks and From terminal are one entry each in the
 * sidebar's global section, right under Usage, instead of a row under every project. Each opens a
 * dock panel that groups by project inside. On the real built app (scripted agent), two projects.
 *  - ui1-scheduled-global-entry: Scheduled and From terminal sit right after Usage, and no project
 *    group holds them any more; New task asks for the project; the panel shows one collapsible
 *    section per project holding only its tasks; the sidebar counts the tasks with a next run (not
 *    a by-hand task), and the count follows the enable switch.
 *  - ui1-from-terminal-grouped: sessions of two projects are grouped by project, the project with
 *    the newest session first and each project's sessions newest first; the sidebar counts them all;
 *    selecting one shows its preview beside the list, Close hides it.
 */

const { screenshot, record, writeReport } = p14;

const CONNECT_MS = 20_000;
const UI_MS = 15_000;

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.cleanup().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const r of roots) removeTempRoot(r);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});
test.afterAll(() => writeReport());

/** A launched app on a scratch home with two projects (A added first). */
const setup = async () => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const home = join(root, "home");
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR }, { dataDir, home });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repos = [makeGitRepo(), makeGitRepo()];
  for (const repo of repos) {
    dirs.push(dirname(repo));
    await addProject(launched, repo);
  }
  const ids: string[] = [];
  for (const repo of repos) {
    const id = await launched.page.getByTestId("project-row").filter({ hasText: basename(repo) }).getAttribute("data-project-id");
    ids.push(id as string);
  }
  return {
    page: launched.page,
    configDir: join(home, ".claude"),
    a: { id: ids[0] as string, name: basename(repos[0] as string), cwd: realPath(repos[0] as string) },
    b: { id: ids[1] as string, name: basename(repos[1] as string), cwd: realPath(repos[1] as string) },
  };
};

/** Creates a task through the panel's New task, which asks for the project. */
const newTask = async (page: Page, projectId: string, title: string, manual = false) => {
  await page.getByTestId("scheduled-new").first().click();
  await page.locator(`[data-testid="scheduled-new-project"][data-project-id="${projectId}"]`).click();
  const dialog = page.getByTestId("scheduled-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("scheduled-title").fill(title);
  await dialog.getByTestId("scheduled-prompt").fill(`echo ${title}`);
  if (manual) await dialog.getByTestId("scheduled-trigger").locator('[data-value="manual"]').click();
  await dialog.getByTestId("scheduled-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
};

// How it could fail: the rows are still repeated under every project, or the entries sit
// elsewhere; New task makes the task in the wrong project; the panel mixes projects' tasks; the
// count includes by-hand tasks or never moves.
test("ui1-scheduled-global-entry", async () => {
  test.setTimeout(120_000);
  const t = "ui1-scheduled-global-entry";
  const { page, a, b } = await setup();

  // Right under Usage, in this order; nothing per project.
  const global = page.locator('[data-testid="open-usage"], [data-testid="open-scheduled"], [data-testid="open-from-terminal"]');
  await expect(global).toHaveCount(3);
  expect(await global.evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")))).toEqual([
    "open-usage",
    "open-scheduled",
    "open-from-terminal",
  ]);
  await expect(page.getByTestId("open-usage").locator("xpath=following-sibling::*[1]")).toHaveAttribute("data-testid", "open-scheduled");
  await expect(page.getByTestId("project-group").locator('[data-testid="scheduled-toggle"], [data-testid="from-terminal-toggle"], [data-testid="scheduled-tasks"]')).toHaveCount(0);
  await expect(page.getByTestId("scheduled-count")).toHaveCount(0);

  await page.getByTestId("open-scheduled").click();
  const panel = page.getByTestId("scheduled-panel");
  await expect(panel.getByTestId("scheduled-empty")).toBeVisible({ timeout: UI_MS });
  await screenshot(page, t, "empty");

  await newTask(page, a.id, "Alpha daily");
  await newTask(page, b.id, "Beta daily");
  await newTask(page, b.id, "Beta by hand", true);

  const groupA = panel.locator(`[data-testid="scheduled-group"][data-project-id="${a.id}"]`);
  const groupB = panel.locator(`[data-testid="scheduled-group"][data-project-id="${b.id}"]`);
  await expect(panel.getByTestId("scheduled-group")).toHaveCount(2, { timeout: UI_MS });
  await expect(groupA).toContainText(a.name);
  await expect(groupA.getByTestId("scheduled-row")).toHaveText([/Alpha daily/]);
  await expect(groupB.getByTestId("scheduled-row")).toHaveCount(2);
  await expect(groupB).not.toContainText("Alpha daily");
  await expect(groupA.getByTestId("scheduled-row").getByTestId("scheduled-row-when")).toContainText("next in");

  // Two tasks with a next run; the by-hand one has none.
  await expect(page.getByTestId("scheduled-count")).toHaveText("2", { timeout: UI_MS });
  await screenshot(page, t, "grouped");

  // A section folds its rows away and opens again.
  const toggleA = groupA.locator('[data-slot="section-toggle"]');
  await toggleA.click();
  await expect(toggleA).toHaveAttribute("aria-expanded", "false");
  await expect(groupA.getByTestId("scheduled-row")).toBeHidden();
  await toggleA.click();
  await expect(groupA.getByTestId("scheduled-row")).toBeVisible();

  // Off: no next run, the count follows.
  const alpha = groupA.getByTestId("scheduled-row").first();
  await alpha.getByTestId("scheduled-enabled").click();
  await expect(alpha.getByTestId("scheduled-enabled")).toHaveAttribute("aria-checked", "false", { timeout: UI_MS });
  await expect(page.getByTestId("scheduled-count")).toHaveText("1", { timeout: UI_MS });
  await expect(alpha.getByTestId("scheduled-row-when")).toContainText("off");
  await screenshot(page, t, "switched-off");
});

// How it could fail: sessions show under the wrong project or in one flat list; the order is not
// newest first; the count misses a project; the preview opens in a dialog or never shows.
test("ui1-from-terminal-grouped", async () => {
  test.setTimeout(120_000);
  const t = "ui1-from-terminal-grouped";
  const { page, configDir, a, b } = await setup();
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const write = (cwd: string, sessionId: string, prompt: string, minutesAgo: number) => {
    const file = writeFixtureSession({ configDir, cwd, sessionId, prompt, reply: "Ok.", branch: "main" });
    utimesSync(file, at(minutesAgo), at(minutesAgo));
  };
  // A's newest is older than B's newest: B's section comes first.
  write(a.cwd, "6a000000-0000-4000-8000-000000000001", "Alpha old work", 300);
  write(a.cwd, "6a000000-0000-4000-8000-000000000002", "Alpha newer work", 120);
  write(b.cwd, "6b000000-0000-4000-8000-000000000001", "Beta fresh work", 60);
  // The lists were first read when the projects were added (before these files), the server keeps
  // a project's list for 10 s (`LIST_CACHE_MS`) and the sidebar reads again every 30 s: reload until
  // a read past the cache sees all three.
  const count = page.getByTestId("from-terminal-count");
  await expect
    .poll(
      async () => {
        if ((await count.textContent({ timeout: 1_000 }).catch(() => null)) === "3") return "3";
        await page.reload();
        await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
        return (await count.textContent({ timeout: 2_000 }).catch(() => null)) ?? "none";
      },
      { timeout: 40_000, intervals: [3_000] },
    )
    .toBe("3");
  await expect(count).toHaveText("3", { timeout: UI_MS });
  await page.getByTestId("open-from-terminal").click();
  const panel = page.getByTestId("from-terminal-panel");
  const groups = panel.getByTestId("from-terminal-group");
  await expect(groups).toHaveCount(2, { timeout: UI_MS });
  expect(await groups.evaluateAll((els) => els.map((el) => el.getAttribute("data-project-id")))).toEqual([b.id, a.id]);
  const groupA = panel.locator(`[data-testid="from-terminal-group"][data-project-id="${a.id}"]`);
  await expect(groupA.getByTestId("from-terminal-row")).toHaveText([/Alpha newer work/, /Alpha old work/]);
  await expect(groupA.getByTestId("from-terminal-row").first()).toContainText("main");
  await expect(panel.getByTestId("from-terminal-pick")).toBeVisible();
  await screenshot(page, t, "grouped");

  // Selecting a row shows its preview beside the list (no dialog), Close hides it.
  const row = groupA.getByTestId("from-terminal-row").first();
  await row.click();
  await expect(row).toHaveAttribute("data-selected", "true");
  const preview = panel.getByTestId("from-terminal-preview");
  await expect(preview.getByTestId("preview-user")).toContainText("Alpha newer work", { timeout: UI_MS });
  await expect(preview.getByTestId("from-terminal-continue")).toBeEnabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await screenshot(page, t, "preview");
  await preview.getByTestId("from-terminal-preview-cancel").click();
  await expect(preview).toHaveCount(0);
  await expect(panel.getByTestId("from-terminal-pick")).toBeVisible();
});
