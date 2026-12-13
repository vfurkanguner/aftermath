// UI 10 (owner request 2026-12-12): the sidebar is easy to scan. On the real built app with the
// demo workspace (scripted agent), one chat running and one waiting for approval.
//  - ui10-sidebar-details: chat rows show their status as a tinted icon (running, needs you), a
//    short relative time, and a hover line with the agent; the "Needs you" badge counts the waiting
//    chat and opens it, the running badge counts the running one; the chat menu leads with Open and
//    Open in a split, as the dock tab menu leads with what the tab does. Sidebar panel v2
//    (2026-12-13): All projects reads "All projects · N projects · N running" with no Board button,
//    Recent is one flat list (no project rows), a Running row's second line is the project then
//    what the chat does; a project's view has its header and Board, its Running rows the activity only.
//  - ui10-sidebar-keyboard: arrows move along the flat Recent list, Enter opens the focused chat;
//    the focused row draws a visible ring.
//  - ui10-sidebar-themes: the sidebar (an inset card) in every theme, All projects and a project's
//    view, at the default size and at the compact width.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent; the running turn is
// interrupted before the app closes.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace, type DemoSeed } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import {
  closeApp,
  createThread,
  disposeTracker,
  homeOf,
  launchTracked,
  newTracker,
  setContentSize,
  UI_MS,
  type P10Env,
} from "./helpers/phase10";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("ui-10");
const tr = newTracker();

const TURN_MS = 30_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const row = (page: Page, threadId: string): Locator => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const runningRow = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="running-row"][data-thread-id="${threadId}"]`);

/** The demo workspace, launched; one chat running (`hang`) and one waiting for approval (`ask`). */
async function setup(): Promise<{ page: Page; seed: DemoSeed; running: string; waiting: string; app: P10Env["app"] }> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { page, app } = await launchTracked(tr, h);
  const projectId = seed.projectIds.comet!;
  const start = async (title: string, mode: "auto" | "ask", text: string): Promise<string> => {
    const t = await createThread(page, projectId, title, { permissionMode: mode });
    await expect(row(page, t.id)).toBeVisible({ timeout: UI_MS });
    await row(page, t.id).click();
    const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${t.id}"]`);
    await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
    await panel.getByTestId("composer-input").fill(text);
    await panel.getByTestId("composer-send").click();
    return t.id;
  };
  const running = await start("UI 10 running chat", "auto", "hang streaming demo");
  const waiting = await start("UI 10 waiting chat", "ask", "ask approval demo");
  await expect(row(page, running)).toHaveAttribute("data-status", "running", { timeout: TURN_MS });
  await expect(row(page, waiting)).toHaveAttribute("data-status", "awaiting-approval", { timeout: TURN_MS });
  return { page, seed, running, waiting, app };
}

const stop = async (page: Page, threadId: string): Promise<void> => {
  await rawRpc(page, "InterruptTurn", { threadId }).catch(() => undefined);
};

test("ui10-sidebar-details", async () => {
  test.setTimeout(180_000);
  const { page, seed, running, waiting } = await setup();
  try {
    const projects = Object.values(seed.projectIds);
    const cometName = (await page.locator(`[data-testid="rail-project"][data-project-id="${seed.projectIds.comet!}"]`).getAttribute("data-project-name"))!;
    // All projects: its own header, no Board button, and no project rows: Recent is a flat list.
    await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
    await expect(page.getByTestId("sidebar-all-name")).toHaveText("All projects");
    await expect(page.getByTestId("sidebar-all-count")).toHaveText(`${projects.length} projects · 2 running`);
    await expect(page.getByTestId("sidebar-board")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-project-header")).toHaveCount(0);
    await expect(page.getByTestId("project-row")).toHaveCount(0);
    await expect(page.getByTestId("sidebar").getByTestId("open-from-terminal")).toHaveCount(0);
    // A Running row's second line: the project, then what the chat does.
    await expect(runningRow(page, running).getByTestId("running-row-activity")).toHaveText(`${cometName} · Working`);
    await expect(runningRow(page, waiting).getByTestId("running-row-activity")).toHaveText(`${cometName} · Waiting for you`);
    // Chat status as tinted icons, with the time on the right and the agent on hover.
    await expect(row(page, running).locator('[data-run-icon="running"]')).toHaveCount(1);
    await expect(row(page, waiting).locator('[data-run-icon="needs-you"]')).toHaveCount(1);
    await expect(row(page, waiting).getByTestId("thread-time")).toHaveAttribute("data-time", /^(now|\d+[mhdw])$/);
    // Drawn as generated content: the row's own text stays its title.
    await expect(row(page, waiting)).toHaveText("UI 10 waiting chat");
    await expect(row(page, waiting)).toHaveAttribute("title", /UI 10 waiting chat · Waiting for you · Claude/);
    const idle = page.locator('[data-testid="thread-row"][data-status="idle"]').first();
    await expect(idle.locator('[data-run-icon="idle"]')).toHaveCount(1);
    // The summary: the waiting chat and the running one, counted.
    await expect(page.getByTestId("sidebar-needs-you")).toHaveAttribute("data-count", "1");
    await expect(page.getByTestId("sidebar-running")).toHaveAttribute("data-count", "1");
    await screenshot(page, "ui10-sidebar-details", "summary");
    // Needs you opens the chat that waits.
    await row(page, running).click();
    await page.getByTestId("sidebar-needs-you").click();
    await expect(row(page, waiting)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
    // A project's view: its header and Board button, its Running rows the activity alone.
    await page.locator(`[data-testid="rail-project"][data-project-id="${seed.projectIds.comet!}"]`).click();
    await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "project");
    await expect(page.getByTestId("sidebar-project-name")).toHaveText(cometName);
    await expect(page.locator(`[data-testid="sidebar-board"][data-project-id="${seed.projectIds.comet!}"]`)).toBeVisible();
    await expect(runningRow(page, running).getByTestId("running-row-activity")).toHaveText("Working");
    await screenshot(page, "ui10-sidebar-details", "project-view");
    await page.getByTestId("rail-all").click();
    await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
    // The chat menu leads with Open / Open in a split.
    await row(page, running).click({ button: "right" });
    await expect(page.getByTestId("thread-menu-open")).toBeVisible({ timeout: UI_MS });
    await expect(page.getByTestId("thread-menu-split")).toBeVisible();
    await expect(page.getByTestId("thread-menu-pin")).toBeVisible();
    await screenshot(page, "ui10-sidebar-details", "menu");
    await page.keyboard.press("Escape");
    evidence("ui10-sidebar-details", { projects: projects.length, needsYou: 1, running: 1 });
  } finally {
    await stop(page, running);
    await stop(page, waiting);
  }
});

test("ui10-sidebar-keyboard", async () => {
  test.setTimeout(180_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  const rows = page.locator('[data-testid="thread-tree"][aria-label="Recent"]').getByTestId("thread-row");
  await expect(rows.nth(1)).toBeVisible({ timeout: UI_MS });
  const focusedTestId = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? null);
  const focusedThread = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.threadId ?? null);
  const t0 = (await rows.nth(0).getAttribute("data-thread-id"))!;
  const t1 = (await rows.nth(1).getAttribute("data-thread-id"))!;
  // Down goes to the next chat of the flat list, Up back.
  await rows.nth(0).focus();
  await page.keyboard.press("ArrowDown");
  // The next row of the flat list: the next chat, or a card chat under the first when it is open.
  const next = await focusedThread();
  expect(next).not.toBeNull();
  expect(next).not.toBe(t0);
  if ((await page.locator(`[role="group"][id="thread-children-${t0}"]:not([hidden])`).count()) === 0) expect(next).toBe(t1);
  await page.keyboard.press("ArrowUp");
  expect(await focusedThread()).toBe(t0);
  expect(await focusedTestId()).toBe("thread-row");
  // The ring is drawn on the focused row (a keyboard focus).
  const ring = await page.evaluate(() => getComputedStyle(document.activeElement!).boxShadow);
  expect(ring).not.toBe("none");
  await screenshot(page, "ui10-sidebar-keyboard", "chat-focused");
  // Enter opens the focused chat.
  await page.keyboard.press("Enter");
  await expect(row(page, t0)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
  evidence("ui10-sidebar-keyboard", { walked: true });
});

test("ui10-sidebar-themes", async () => {
  test.setTimeout(240_000);
  const { page, app, seed, running, waiting } = await setup();
  try {
    const sidebar = page.getByTestId("sidebar");
    for (const size of [
      { name: "default", width: 1440, height: 900 },
      { name: "compact", width: 1024, height: 680 },
    ]) {
      await setContentSize(app, page, size.width, size.height);
      for (const theme of DS_THEMES) {
        for (const view of ["all", "project"] as const) {
        await page.locator(view === "all" ? '[data-testid="rail-all"]' : `[data-testid="rail-project"][data-project-id="${seed.projectIds.comet!}"]`).click();
        await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", view);
        await applyTheme(page, theme);
        await page.mouse.move(2, 2);
        // Let the theme's colour transitions end before the picture.
        await page.evaluate(async () => {
          for (const el of document.querySelectorAll('[data-testid="sidebar"] *')) void getComputedStyle(el).color;
          await Promise.all(
            document
              .getAnimations()
              .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)))
              .map((a) => a.finished.catch(() => undefined)),
          );
        });
        await expect(sidebar).toBeVisible();
        // Nothing in the sidebar runs past its width at either size.
        const overflow = await sidebar.evaluate((el) => {
          const inner = el.firstElementChild as HTMLElement;
          return inner.scrollWidth - inner.clientWidth;
        });
        expect(overflow, `${theme.id} at ${size.name}`).toBeLessThanOrEqual(1);
        // The panel is an inset card: radius 14, an 8 px margin right and below.
        const card = await page.getByTestId("sidebar-panel").evaluate((el) => {
          const st = getComputedStyle(el);
          return { radius: st.borderTopLeftRadius, right: st.marginRight, bottom: st.marginBottom };
        });
        expect(card, `${theme.id} card`).toEqual({ radius: "14px", right: "8px", bottom: "8px" });
        await screenshot(page, "ui10-sidebar-themes", `${theme.id}--${view}--${size.name}`);
        }
      }
    }
    evidence("ui10-sidebar-themes", { themes: DS_THEMES.length, views: 2, sizes: 2 });
  } finally {
    await stop(page, running);
    await stop(page, waiting);
  }
});
