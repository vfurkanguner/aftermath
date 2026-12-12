// UI 10 (owner request 2026-12-12): the sidebar is easy to scan. On the real built app with the
// demo workspace (scripted agent), one chat running and one waiting for approval.
//  - ui10-sidebar-details: each project row has its own hue (a tinted folder tile); chat rows show
//    their status as a tinted icon (running, needs you), a short relative time, and a hover line
//    with the agent; the "Needs you" badge counts the waiting chat and opens it, the running badge
//    counts the running one; a folded project still shows what moves inside it; the chat menu
//    leads with Open and Open in a split, as the dock tab menu leads with what the tab does.
//  - ui10-sidebar-keyboard: arrows move across project rows and their chats (Down past a project's
//    last chat lands on the next project), Right opens a folded project and steps in, Left goes back
//    up and folds, Enter opens the focused chat; the focused row draws a visible ring.
//  - ui10-sidebar-themes: the sidebar in every theme at the default size and at the compact width.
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

const HUES = ["blue", "teal", "green", "amber", "orange", "red", "pink", "violet"];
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
const projectRow = (page: Page, projectId: string): Locator =>
  page.locator(`[data-testid="project-row"][data-project-id="${projectId}"]`);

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
    // Every project: a tinted folder tile in its own, stable hue.
    const projects = Object.values(seed.projectIds);
    for (const id of projects) {
      const r = projectRow(page, id);
      expect(HUES).toContain(await r.getAttribute("data-hue"));
      await expect(r.getByTestId("project-mark")).toHaveAttribute("data-hue", (await r.getAttribute("data-hue"))!);
      await expect(r).toHaveAttribute("title", /\n\//);
    }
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
    // Folded, the project still says what moves inside it.
    const comet = projectRow(page, seed.projectIds.comet!);
    await comet.click();
    await expect(comet).toHaveAttribute("data-open", "false");
    await expect(comet.getByTestId("project-activity")).toHaveText("2");
    await expect(comet.getByTestId("project-activity")).toHaveAttribute("aria-label", "1 running, 1 waiting for you");
    await expect(comet.getByTestId("project-activity").locator('[data-run-icon="needs-you"]')).toHaveCount(1);
    await screenshot(page, "ui10-sidebar-details", "folded");
    await comet.click();
    await expect(comet).toHaveAttribute("data-open", "true");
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
  const rows = page.getByTestId("project-row");
  await expect(rows.nth(1)).toBeVisible({ timeout: UI_MS });
  const focusedTestId = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? null);
  const focusedProject = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.projectId ?? null);
  const p0 = (await rows.nth(0).getAttribute("data-project-id"))!;
  const p1 = (await rows.nth(1).getAttribute("data-project-id"))!;
  // Fold the first project, then walk: Down goes to the next project row, Up back.
  await rows.nth(0).focus();
  if ((await rows.nth(0).getAttribute("data-open")) === "true") await page.keyboard.press("ArrowLeft");
  await expect(rows.nth(0)).toHaveAttribute("data-open", "false");
  await page.keyboard.press("ArrowDown");
  expect(await focusedProject()).toBe(p1);
  await page.keyboard.press("ArrowUp");
  expect(await focusedProject()).toBe(p0);
  // The ring is drawn on the focused row (a keyboard focus).
  const ring = await page.evaluate(() => getComputedStyle(document.activeElement!).boxShadow);
  expect(ring).not.toBe("none");
  // Right opens, Right again steps into the first chat; Left goes back up to the project.
  await page.keyboard.press("ArrowRight");
  await expect(rows.nth(0)).toHaveAttribute("data-open", "true");
  await page.keyboard.press("ArrowRight");
  expect(await focusedTestId()).toBe("thread-row");
  await screenshot(page, "ui10-sidebar-keyboard", "chat-focused");
  const chatId = await page.evaluate(() => (document.activeElement as HTMLElement).dataset.threadId!);
  // Enter opens the focused chat.
  await page.keyboard.press("Enter");
  await expect(row(page, chatId)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
  await row(page, chatId).focus();
  await page.keyboard.press("ArrowLeft");
  expect(await focusedProject()).toBe(p0);
  // End of the first project's chats: Down goes on to the next project's row.
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowDown");
  expect(await focusedProject()).toBe(p1);
  expect(await focusedTestId()).toBe("project-row");
  evidence("ui10-sidebar-keyboard", { walked: true });
});

test("ui10-sidebar-themes", async () => {
  test.setTimeout(240_000);
  const { page, app, running, waiting } = await setup();
  try {
    const sidebar = page.getByTestId("sidebar");
    for (const size of [
      { name: "default", width: 1440, height: 900 },
      { name: "compact", width: 1024, height: 680 },
    ]) {
      await setContentSize(app, page, size.width, size.height);
      for (const theme of DS_THEMES) {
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
        await screenshot(page, "ui10-sidebar-themes", `${theme.id}--${size.name}`);
      }
    }
    evidence("ui10-sidebar-themes", { themes: DS_THEMES.length, sizes: 2 });
  } finally {
    await stop(page, running);
    await stop(page, waiting);
  }
});
