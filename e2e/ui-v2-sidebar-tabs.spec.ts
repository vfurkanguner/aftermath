// The sidebar's Threads: one list (it was two tabs until 2026-12-24), on the real built app with the
// demo workspace (scripted agent).
//  - sidebar-threads-one-list-grouped-by-project: Pinned (a folding heading) over Threads, every
//    project's threads mixed, the failed one first, then newest activity; the folder button groups
//    them by project, and the choice survives a relaunch.
//  - sidebar-threads-filter-sort-and-status-groups: the view menu's filters (with Clear all), sort by
//    name, and the Status groups' Done and Later, which the server keeps.
//  - sidebar-archive-and-show-archived: Archive in a row's menu, Show archived, Unarchive.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { rpcCard, workspace } from "./helpers/board";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";
import { expectRecentsNewestFirst, showSidebarTab } from "./helpers/sidebar-tab";

const { screenshot, evidence, record, writeReport } = createReporter("ui-v2-sidebar-tabs");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/**
 * Two of the demo's plain chats (no card, shown, top level), newest first: the first gets a pin,
 * the second a failed last turn. Written with the app closed, as the seed is.
 */
function pinAndFail(dataDir: string): { pinned: string; failed: string } {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    const rows = db
      .prepare(
        `SELECT id FROM threads WHERE parent_thread_id IS NULL AND hidden_at IS NULL
           AND id NOT IN (SELECT thread_id FROM cards WHERE thread_id IS NOT NULL)
           AND id NOT IN (SELECT thread_id FROM card_runs WHERE thread_id IS NOT NULL)
         ORDER BY updated_at DESC LIMIT 2`,
      )
      .all() as { id: string }[];
    const [pinned, failed] = rows.map((r) => r.id);
    if (pinned === undefined || failed === undefined) throw new Error("the demo seed has fewer than two plain chats");
    db.prepare("UPDATE threads SET pinned_at = ? WHERE id = ?").run(new Date().toISOString(), pinned);
    const { seq } = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE thread_id = ?").get(failed) as { seq: number };
    const turnId = randomUUID();
    const at = new Date().toISOString();
    const put = db.prepare("INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (?, ?, ?, ?, ?, ?)");
    put.run(failed, seq + 1, turnId, "user-message", JSON.stringify({ type: "user-message", text: "Packaged e2e on arm64" }), at);
    put.run(failed, seq + 2, turnId, "turn-started", JSON.stringify({ type: "turn-started", agent: "claude", model: "opus", permissionMode: "auto" }), at);
    put.run(failed, seq + 3, turnId, "turn-failed", JSON.stringify({ type: "turn-failed", message: "Simulated agent failure" }), at);
    return { pinned, failed };
  } finally {
    db.close();
  }
}

const row = (page: Page, id: string) => page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`);

test("sidebar-threads-one-list-grouped-by-project", async () => {
  test.setTimeout(150_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { pinned, failed } = pinAndFail(h.dataDir);
  const launched = await launchTracked(tr, h);
  const { page } = launched;
  // The owner's reference is in the dark theme.
  const dark = DS_THEMES.find((t) => t.id === "graphite")!;
  await applyTheme(page, dark);
  const list = page.getByTestId("sidebar-recent");
  const byProject = page.getByTestId("sidebar-group-project");

  // One list, plain at first: no tabs, a heading with the folder and the view buttons.
  await expect(list).toHaveAttribute("data-group-by", "none", { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-threads-header")).toHaveText("Threads");
  await expect(byProject).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("sidebar").getByRole("tab")).toHaveCount(0);
  await expect(page.getByTestId("sidebar-projects")).toHaveCount(0);

  // Pinned (a folding heading), then Threads; the pinned row: one line and the time, its
  // project on the hover line.
  await expect(page.getByTestId("sidebar-pinned-header")).toHaveText(/^Pinned$/, { timeout: UI_MS });
  const pinnedRow = page.getByTestId("sidebar-pinned").locator(`[data-testid="thread-row"][data-thread-id="${pinned}"]`);
  await expect(pinnedRow).toBeVisible();
  await expect(page.getByTestId("sidebar-pinned-header").locator('[data-icon="pin"]')).toHaveCount(1);
  await expect(pinnedRow).toHaveAttribute("title", /\n.+$/);
  await expect(pinnedRow.getByTestId("thread-time")).toHaveAttribute("data-time", /^(now|\d+[mhdw])$/);
  // The title on one line, cut with an ellipsis.
  const title = pinnedRow.getByTestId("thread-row-title");
  expect(await title.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  expect(await title.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("nowrap");
  expect((await page.getByTestId("sidebar-pinned").boundingBox())!.y).toBeLessThan((await page.getByTestId("sidebar-recent").boundingBox())!.y);
  // The heading folds Pinned away and opens it again.
  await page.getByTestId("sidebar-pinned-header").click();
  await expect(pinnedRow).toBeHidden();
  await expect(page.getByTestId("sidebar-pinned-header")).toHaveAttribute("aria-expanded", "false");
  await page.getByTestId("sidebar-pinned-header").click();
  await expect(pinnedRow).toBeVisible();

  // The chat whose last turn failed: ⊗.
  await expect(row(page, failed).locator('[data-status-glyph="failed"]')).toHaveCount(1, { timeout: UI_MS });
  await expect(row(page, failed)).toHaveAttribute("data-pinned", "false");

  // Recents mixes every project's chats: the rows' projects (their hover lines' last) are more than one.
  const projectNames = await page
    .locator('[data-testid="thread-tree"][aria-label="Recent"] [data-testid="thread-row"][aria-level="1"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute("title")?.split("\n").at(-1) ?? ""));
  expect(new Set(projectNames).size).toBeGreaterThan(1);
  // The failed chat first, then newest activity first across the projects (checked against the stored times).
  await expectRecentsNewestFirst(page, h.dataDir, UI_MS);
  await page.mouse.move(2, 2);
  await screenshot(page, "sidebar-threads-one-list-grouped-by-project", "recents");

  // One press on the folder: a group per project, each thread under its own.
  await byProject.click();
  await expect(byProject).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("sidebar-project")).not.toHaveCount(0);
  for (const id of Object.values(seed.projectIds)) await expect(page.locator(`[data-testid="sidebar-project"][data-project-id="${id}"]`)).toBeVisible();
  await expect(page.getByTestId("sidebar-pinned")).toBeVisible();
  await page.mouse.move(2, 2);
  await screenshot(page, "sidebar-threads-one-list-grouped-by-project", "by-project");

  // The choice survives a relaunch, and a second press goes back to the plain list.
  await closeApp(tr, { launched } as P10Env);
  const again = await launchTracked(tr, h);
  await expect(again.page.getByTestId("sidebar-recent")).toHaveAttribute("data-group-by", "project", { timeout: UI_MS });
  await again.page.getByTestId("sidebar-group-project").focus();
  await again.page.keyboard.press("Enter");
  await expect(again.page.getByTestId("sidebar-recent")).toHaveAttribute("data-group-by", "none");
  await expect(row(again.page, failed)).toBeVisible();
  evidence("sidebar-threads-one-list-grouped-by-project", { pinned, failed, projects: Object.keys(seed.projectIds).length, rememberedAcrossRelaunch: true });
});

/** The view menu's choice: opens the menu, its sub-menu, and picks. */
async function pick(page: Page, sub: string, item: string): Promise<void> {
  await page.getByTestId("sidebar-view").click();
  await page.getByTestId(sub).click();
  await page.getByTestId(item).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("sidebar-view-menu")).toHaveCount(0);
}

const rootRows = (page: Page) => page.locator('[data-testid="sidebar-recent"] [data-testid="thread-row"][aria-level="1"]');

test("sidebar-threads-filter-sort-and-status-groups", async () => {
  test.setTimeout(150_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { failed, pinned } = pinAndFail(h.dataDir);
  const launched = await launchTracked(tr, h);
  const { page } = launched;
  await expect(row(page, failed)).toBeVisible({ timeout: UI_MS });
  const all = await rootRows(page).count();
  expect(all).toBeGreaterThan(2);

  // Filter by status: only the failed thread is left, a dot says so, and Pinned is not filtered.
  await pick(page, "view-status", "view-status-failed");
  await expect(page.getByTestId("sidebar-view")).toHaveAttribute("data-filtered", "true");
  await expect(page.getByTestId("sidebar-view-dot")).toBeVisible();
  await expect(row(page, failed)).toBeVisible();
  expect(await rootRows(page).count()).toBeLessThan(all);
  await expect(row(page, pinned)).toBeVisible();
  await page.getByTestId("sidebar-view").click();
  await expect(page.getByTestId("view-status")).toContainText("Failed");
  await screenshot(page, "sidebar-threads-filter-sort-and-status-groups", "filtered-menu");
  await page.getByTestId("view-clear").click();
  await expect(page.getByTestId("view-clear")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(rootRows(page)).toHaveCount(all);

  // Nothing matches: it says so, with the way out.
  await pick(page, "view-status", "view-status-running");
  await expect(page.getByTestId("sidebar-no-match")).toContainText("No threads match these filters");
  await page.getByTestId("sidebar-no-match").getByRole("button", { name: "Clear all" }).click();
  await expect(rootRows(page)).toHaveCount(all);

  // By name.
  await pick(page, "view-sort", "view-sort-name");
  await page.mouse.move(2, 2);
  const titles = () => rootRows(page).getByTestId("thread-row-title").allTextContents();
  await expect.poll(async () => { const t = await titles(); return t.join("|") === [...t].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join("|"); }).toBe(true);
  await pick(page, "view-sort", "view-sort-activity");

  // By status: the failed one needs the owner; a thread is put away, finished and brought back.
  await pick(page, "view-group", "view-group-status");
  const group = (key: string) => page.locator(`[data-testid="sidebar-group"][data-group="${key}"]`);
  await expect(group("needs-you").locator(`[data-testid="thread-row"][data-thread-id="${failed}"]`)).toBeVisible();
  // The demo's threads are of the last days or older; any one of To read or Done will do.
  const inbox = group("to-read").locator('[data-testid="thread-row"][aria-level="1"]');
  await expect(inbox.first()).toBeVisible();
  const id = (await inbox.first().getAttribute("data-thread-id"))!;
  await row(page, id).hover();
  await screenshot(page, "sidebar-threads-filter-sort-and-status-groups", "by-status");
  await row(page, id).locator("..").getByTestId("thread-done").click();
  await expect(group("to-read").locator(`[data-testid="thread-row"][data-thread-id="${id}"]`)).toHaveCount(0, { timeout: UI_MS });
  await page.getByTestId("sidebar-group-done").click();
  await expect(group("done").locator(`[data-testid="thread-row"][data-thread-id="${id}"]`)).toBeVisible();
  await row(page, id).hover();
  await row(page, id).locator("..").getByTestId("thread-back").click();
  await expect(group("to-read").locator(`[data-testid="thread-row"][data-thread-id="${id}"]`)).toBeVisible({ timeout: UI_MS });
  await row(page, id).hover();
  await row(page, id).locator("..").getByTestId("thread-later").click();
  await screenshot(page, "sidebar-threads-filter-sort-and-status-groups", "later-menu");
  await page.getByTestId("thread-later-tomorrow").click();
  await expect(page.getByTestId("sidebar-group-later")).toHaveAttribute("aria-label", "Later, 1", { timeout: UI_MS });

  // The mark is the server's: it is there after a relaunch.
  await closeApp(tr, { launched } as P10Env);
  const again = await launchTracked(tr, h);
  await expect(again.page.getByTestId("sidebar-group-later")).toHaveAttribute("aria-label", "Later, 1", { timeout: UI_MS });
});

test("sidebar-archive-and-show-archived", async () => {
  test.setTimeout(120_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { failed } = pinAndFail(h.dataDir);
  const { page } = await launchTracked(tr, h);
  await row(page, failed).click({ button: "right" });
  await screenshot(page, "sidebar-archive-and-show-archived", "row-menu");
  await page.getByTestId("thread-menu-archive").click();
  await expect(row(page, failed)).toHaveCount(0, { timeout: UI_MS });
  await page.getByTestId("sidebar-view").click();
  await page.getByTestId("view-archived").click();
  await page.keyboard.press("Escape");
  await expect(row(page, failed).getByTestId("thread-archived-glyph")).toBeVisible({ timeout: UI_MS });
  await row(page, failed).click({ button: "right" });
  await expect(page.getByTestId("thread-menu-archive")).toHaveText("Unarchive");
  await page.getByTestId("thread-menu-archive").click();
  await expect(row(page, failed).getByTestId("thread-archived-glyph")).toHaveCount(0, { timeout: UI_MS });
});

/** Puts two of the demo's plain threads under a third: one just finished, one that never ran. */
function nest(dataDir: string): { parent: string; children: string[] } {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    const ids = (
      db
        .prepare(
          `SELECT id FROM threads WHERE parent_thread_id IS NULL AND hidden_at IS NULL AND pinned_at IS NULL
             AND id NOT IN (SELECT thread_id FROM cards WHERE thread_id IS NOT NULL) ORDER BY updated_at DESC LIMIT 3`,
        )
        .all() as { id: string }[]
    ).map((r) => r.id);
    const [parent, ...children] = ids;
    for (const id of children) db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(parent!, id);
    // Under a thread, the oldest comes first.
    const inOrder = (db.prepare("SELECT id FROM threads WHERE parent_thread_id = ? ORDER BY created_at").all(parent!) as { id: string }[]).map((r) => r.id);
    return { parent: parent!, children: inOrder };
  } finally {
    db.close();
  }
}

test("sidebar-sub-threads-line-up-under-their-thread", async () => {
  test.setTimeout(120_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { parent, children } = nest(h.dataDir);
  const { page } = await launchTracked(tr, h);
  await expect(row(page, parent)).toBeVisible({ timeout: UI_MS });
  await expect(row(page, children[0]!)).toBeHidden();
  await row(page, parent).focus();
  await page.keyboard.press("ArrowRight");
  for (const id of children) await expect(row(page, id)).toBeVisible();
  // A child's words start 20 px in from its thread's.
  const left = async (id: string) => (await row(page, id).locator("span.truncate, [data-testid=thread-row-title]").first().boundingBox())!.x;
  expect(Math.round((await left(children[0]!)) - (await left(parent)))).toBe(20);
  await page.keyboard.press("ArrowDown");
  await expect(row(page, children[0]!)).toBeFocused();
  await page.mouse.move(2, 2);
  await screenshot(page, "sidebar-sub-threads-line-up-under-their-thread", "open");
});

test("sidebar-project-menu-settings-and-remove", async () => {
  test.setTimeout(150_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  await showSidebarTab(page, "projects", UI_MS);
  const id = seed.projectIds.comet!;
  await rpcCard(page, id, "Goes with its project", { column: "backlog" });
  const heading = page.locator(`[data-testid="sidebar-project-header"][data-project-id="${id}"]`);
  const menu = page.getByTestId("project-menu");
  await heading.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["New thread", "Open board", "Open Git", "Show in Finder", "Project settings", "Remove from Aftermath…"]);
  await screenshot(page, "sidebar-project-menu-settings-and-remove", "menu");
  await menu.getByTestId("project-menu-settings").click();
  await expect(page.getByTestId("board-settings-sheet")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");

  // Cancel keeps it; removing it takes its threads, its board and its panels, and leaves the folder.
  const path = (await workspace(page)).projects.find((p) => p.project.id === id)!.project.path;
  await heading.click({ button: "right" });
  await menu.getByTestId("project-menu-remove").click();
  const dialog = page.getByTestId("project-remove");
  await expect(dialog.getByTestId("project-remove-deleted")).toContainText(/threads? and \d+ cards?/, { timeout: UI_MS });
  await screenshot(page, "sidebar-project-menu-settings-and-remove", "remove");
  await dialog.getByTestId("project-remove-cancel").click();
  await expect(heading).toBeVisible();
  await heading.click({ button: "right" });
  await menu.getByTestId("project-menu-remove").click();
  await dialog.getByTestId("project-remove-keep").check();
  await screenshot(page, "sidebar-project-menu-settings-and-remove", "keep");
  await dialog.getByTestId("project-remove-confirm").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(heading).toHaveCount(0);
  await expect(page.locator(`[data-testid="dock-tab"][data-project-id="${id}"]`)).toHaveCount(0);
  await expect(page.locator('[data-testid="sidebar-project"]').filter({ hasText: "Daily threads" })).toBeVisible();
  expect(existsSync(path)).toBe(true);
});
