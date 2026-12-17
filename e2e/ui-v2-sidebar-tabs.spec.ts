// Sidebar tabs (owner request 2026-12-15, "Sidebar'i böyle tabli yapıya çevir", with a screenshot):
// the panel's session list is two tabs, Recents and Projects. On the real built app with the demo
// workspace (scripted agent).
//  - sidebar-tabs-recents-and-projects: the segmented control (Recents with a clock, Projects with a
//    folder) shows Recents first; Recents holds Pinned (with its count) above Recents, every row two
//    lines (the title, its project muted below) with the pin and the relative time on the right,
//    every project's chats mixed and newest activity first; a
//    chat whose last turn failed shows the ⊗ glyph. Projects holds the project accordions. The tab
//    chosen survives a relaunch. Screenshots of both tabs in the dark theme (Graphite, the one the
//    owner's reference `owner-refs/2026-12-15-sidebar-recents-projects-tabs.png` shows), and of
//    Projects after the relaunch.
//    AFT-577 (UI audit): exactly one landmark named "Projects" (the rail's), and a Tab into the tab
//    list after a stray mouse-down in it lands on the chosen tab, never on the bare list (no ring).
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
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

test("sidebar-tabs-recents-and-projects", async () => {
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
  const tabs = page.getByTestId("sidebar-tabs");
  const recentsTab = page.getByTestId("sidebar-tab-recents");
  const projectsTab = page.getByTestId("sidebar-tab-projects");

  // Recents first: the raised segment, a clock and a folder beside the words.
  await expect(tabs).toHaveAttribute("data-tab", "recents", { timeout: UI_MS });
  await expect(recentsTab).toHaveAttribute("aria-selected", "true");
  await expect(projectsTab).toHaveAttribute("aria-selected", "false");
  await expect(recentsTab).toHaveText("Recents");
  await expect(projectsTab).toHaveText("Projects");
  await expect(recentsTab.locator("svg")).toHaveCount(1);
  await expect(projectsTab.locator("svg")).toHaveCount(1);
  await expect(page.getByTestId("sidebar-projects")).toBeHidden();
  // The two segments share the track's width, the active one raised (its own fill), the other muted.
  const [recentsBox, projectsBox] = [await recentsTab.boundingBox(), await projectsTab.boundingBox()];
  expect(Math.abs(recentsBox!.width - projectsBox!.width)).toBeLessThanOrEqual(1);
  const fill = (tab: typeof recentsTab) => tab.evaluate((el) => getComputedStyle(el).backgroundColor);
  const color = (tab: typeof recentsTab) => tab.evaluate((el) => getComputedStyle(el).color);
  expect(await fill(recentsTab)).not.toBe(await fill(projectsTab));
  expect(await color(recentsTab)).not.toBe(await color(projectsTab));

  // Pinned with its count, then Recents; the pinned row: its project below, the pin and the time.
  await expect(page.getByTestId("sidebar-pinned-header")).toHaveText(/^Pinned\s*1$/, { timeout: UI_MS });
  const pinnedRow = page.getByTestId("sidebar-pinned").locator(`[data-testid="thread-row"][data-thread-id="${pinned}"]`);
  await expect(pinnedRow).toBeVisible();
  await expect(pinnedRow.getByTestId("thread-pinned-icon")).toHaveCount(1);
  await expect(pinnedRow.getByTestId("thread-row-project")).not.toHaveText("");
  await expect(pinnedRow.getByTestId("thread-time")).toHaveAttribute("data-time", /^(now|\d+[mhdw])$/);
  // The title on one line, cut with an ellipsis; the project below it, muted (another colour).
  const title = pinnedRow.getByTestId("thread-row-title");
  expect(await title.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  expect(await title.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("nowrap");
  const project = pinnedRow.getByTestId("thread-row-project");
  expect((await project.boundingBox())!.y).toBeGreaterThan((await title.boundingBox())!.y);
  expect(await project.evaluate((el) => getComputedStyle(el).color)).not.toBe(await title.evaluate((el) => getComputedStyle(el).color));
  expect((await page.getByTestId("sidebar-pinned").boundingBox())!.y).toBeLessThan((await page.getByTestId("sidebar-recent").boundingBox())!.y);

  // The chat whose last turn failed: ⊗.
  await expect(row(page, failed).locator('[data-status-glyph="failed"]')).toHaveCount(1, { timeout: UI_MS });
  await expect(row(page, failed)).toHaveAttribute("data-pinned", "false");

  // Recents mixes every project's chats: the rows' projects are more than one.
  const projectNames = await page
    .locator('[data-testid="thread-tree"][aria-label="Recent"] [data-testid="thread-row"][aria-level="1"] [data-testid="thread-row-project"]')
    .allTextContents();
  expect(new Set(projectNames).size).toBeGreaterThan(1);
  // Newest activity first across the projects (checked against the stored times).
  await expectRecentsNewestFirst(page, h.dataDir, UI_MS);
  await page.mouse.move(2, 2);
  await screenshot(page, "sidebar-tabs-recents-and-projects", "recents");

  // Projects: the accordions, one per project; the Recents rows hide.
  await showSidebarTab(page, "projects");
  await expect(projectsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("sidebar-projects")).toBeVisible();
  await expect(page.getByTestId("sidebar-project")).toHaveCount(Object.keys(seed.projectIds).length);
  await expect(page.getByTestId("sidebar-pinned")).toBeHidden();
  await expect(row(page, failed)).toBeHidden();
  await screenshot(page, "sidebar-tabs-recents-and-projects", "projects");

  // The tab chosen survives a relaunch.
  await closeApp(tr, { launched } as P10Env);
  const again = await launchTracked(tr, h);
  await expect(again.page.getByTestId("sidebar-tabs")).toHaveAttribute("data-tab", "projects", { timeout: UI_MS });
  await expect(again.page.getByTestId("sidebar-projects")).toBeVisible();
  await screenshot(again.page, "sidebar-tabs-recents-and-projects", "projects-after-relaunch");
  // And back: the keyboard moves between the two tabs too.
  await again.page.getByTestId("sidebar-tab-projects").focus();
  await again.page.keyboard.press("ArrowLeft");
  await expect(again.page.getByTestId("sidebar-tabs")).toHaveAttribute("data-tab", "recents");
  await expect(again.page.locator(`[data-testid="thread-row"][data-thread-id="${failed}"]`)).toBeVisible();

  // AFT-577 (UI audit, axe landmark-unique): one landmark named "Projects", the rail; the Projects
  // tab's section names none of its own.
  await showSidebarTab(again.page, "projects");
  const projectsLandmarks = await again.page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('nav, aside, section, [role="region"], [role="navigation"], [role="complementary"]')).filter(
      (el) => el.getAttribute("aria-label") === "Projects" && el.getClientRects().length > 0,
    ).length,
  );
  expect.soft(projectsLandmarks, "landmarks named Projects").toBe(1);

  // AFT-577 (UI audit, focus-invisible): a mouse-down in the tab list whose focus never reached a tab
  // left Radix thinking the next focus was a click, and Tab then stopped on the bare list (no ring).
  // Tabbing in now lands on the chosen tab. A stop placed just before the list (the walk from the
  // top of the window passes the rail's every tile first) is where the Tab starts.
  const list = again.page.locator('[data-testid="sidebar-tabs"] [role="tablist"]');
  await list.dispatchEvent("mousedown", { button: 0 });
  await list.evaluate((el) => {
    const before = document.createElement("button");
    before.dataset.testid = "aft577-before-tabs";
    before.textContent = "before";
    el.before(before);
    before.focus();
  });
  await again.page.keyboard.press("Tab");
  const reached = await again.page.evaluate(() => {
    const el = document.activeElement;
    document.querySelector('[data-testid="aft577-before-tabs"]')?.remove();
    return { role: el?.getAttribute("role") ?? el?.tagName ?? null, testId: el?.getAttribute("data-testid") ?? null };
  });
  expect(reached, "where Tab lands in the tab list").toEqual({ role: "tab", testId: "sidebar-tab-projects" });
  evidence("sidebar-tabs-recents-and-projects", { pinned, failed, projects: Object.keys(seed.projectIds).length, rememberedAcrossRelaunch: true });
});
