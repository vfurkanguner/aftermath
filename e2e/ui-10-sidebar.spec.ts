// UI 10 (owner request 2026-12-12): the sidebar is easy to scan. On the real built app with the
// demo workspace (scripted agent), one chat running and one waiting for approval.
//  - ui10-sidebar-details: chat rows show their status as a glyph (spinner running, needs you,
//    hollow dot idle), a short relative time, and a hover line with the agent; the "Needs you"
//    badge counts the waiting chat and opens it (no running count badge); the chat menu leads with
//    Open and Open in a split, as the dock tab menu leads with what the tab does. Sidebar panel v2
//    (2026-12-13): the header reads the workspace ("Personal · N projects · N running"; the rail
//    picks no project since 2026-12-15, so the panel always shows the whole workspace and each
//    project is an accordion under Projects, a busy one with its running icon; Reveal in sidebar
//    on a chat's dock tab opens its project's accordion). Design sync
//    2026-12-14: the Board card (56 px) sits between the header and New chat in both views and
//    names the selected board; its Boards menu lists one row per project board with its counts,
//    ticks the selected one and ends with Connect a tracker; picking a board opens it in the dock.
//    Owner 2026-12-15: the card is split in two, its main part opens the named board in one click,
//    its caret opens the Boards menu; each part lights on its own on hover.
//    Owner 2026-12-14: no Running section. Owner 2026-12-15 (two tabs): Recents is one flat list,
//    every project's chats newest activity first; no row moves while the pointer is on the list.
//    UI v3 (SidebarSlack.dc.html): rows are one roomy 36 px line (the project is on the hover
//    line), the card's summary line reads "N open · …", the divider always shows, the Boards menu
//    ends with New board, Pinned (a folding heading, no count) sits above the Chats | Projects tabs.
//  - ui10-sidebar-keyboard: arrows move along the flat Recent list, Enter opens the focused chat;
//    the focused row draws a visible ring.
//  - ui10-sidebar-themes: the sidebar (an inset card) in every theme, on the Recents tab and on
//    the Projects tab with a project's accordion closed and open, at the default size and at the
//    compact width.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent; the running turn is
// interrupted before the app closes.
import { expectRecentsNewestFirst, showSidebarTab } from "./helpers/sidebar-tab";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace, type DemoSeed } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { FRAME_GAP, FRAME_RADIUS, measureWindowFrame, STATUS_ROW_HEIGHT, TOP_ROW_HEIGHT } from "./helpers/window-frame";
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
import { openProjectAccordion } from "./helpers/project";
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
/** Recent's root rows, top to bottom. */
const recentOrder = (page: Page): Promise<(string | null)[]> =>
  page
    .locator('[data-testid="thread-tree"][aria-label="Recent"] [data-testid="thread-row"][aria-level="1"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-thread-id")));

/** The demo workspace, launched; one chat running (`hang`) and one waiting for approval (`ask`). */
async function setup(): Promise<{ page: Page; seed: DemoSeed; running: string; waiting: string; app: P10Env["app"]; dataDir: string }> {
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
  return { page, seed, running, waiting, app, dataDir: h.dataDir };
}

/** Opens or closes `projectId`'s accordion under Projects. */
const setProjectOpen = async (page: Page, projectId: string, open: boolean): Promise<void> => {
  // The accordions live under the Projects tab (owner 2026-12-15).
  await showSidebarTab(page, "projects");
  const accordion = page.locator(`[data-testid="sidebar-project"][data-project-id="${projectId}"]`);
  if (((await accordion.getAttribute("data-open")) === "true") !== open) await accordion.getByTestId("sidebar-project-toggle").click();
  await expect(accordion).toHaveAttribute("data-open", open ? "true" : "false", { timeout: UI_MS });
};

const stop = async (page: Page, threadId: string): Promise<void> => {
  await rawRpc(page, "InterruptTurn", { threadId }).catch(() => undefined);
};

test("ui10-sidebar-details", async () => {
  test.setTimeout(180_000);
  const { page, seed, running, waiting, dataDir } = await setup();
  try {
    const projects = Object.values(seed.projectIds);
    const cometName = (await page.locator(`[data-testid="sidebar-project"][data-project-id="${seed.projectIds.comet!}"]`).getAttribute("data-project-name"))!;
    // The workspace: its own header, the Board card, Recents as a flat list, then the Projects accordions.
    await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
    await expect(page.getByTestId("sidebar-all-name")).toHaveText("Personal");
    await expect(page.getByTestId("sidebar-all-count")).toHaveText(`${projects.length} projects · 2 running`);
    // The Board card sits between the header and New chat (Sidebar.dc.html, design sync 2026-12-14).
    await expect(page.getByTestId("sidebar-board")).toHaveCount(1);
    const order = await page
      .getByTestId("sidebar-panel-top")
      .evaluate((top) => [...top.querySelectorAll('[data-testid="sidebar-all-header"], [data-testid="sidebar-board"], [data-testid="new-chat"]')].map((el) => (el as HTMLElement).dataset.testid));
    expect(order).toEqual(["sidebar-all-header", "sidebar-board", "new-chat"]);
    const cardHeight = Math.round((await page.getByTestId("sidebar-board").boundingBox())!.height);
    expect(cardHeight).toBeGreaterThanOrEqual(52);
    expect(cardHeight).toBeLessThanOrEqual(64);
    await expect(page.getByTestId("sidebar-board-summary")).toHaveText(/^\d+ open( · \d+ running)?( · \d+ need you)?$/, { timeout: UI_MS });
    await expect(page.getByTestId("sidebar-project-header")).toHaveCount(projects.length);
    await expect(page.getByTestId("project-row")).toHaveCount(0);
    await expect(page.getByTestId("sidebar").getByTestId("open-from-terminal")).toHaveCount(0);
    // No Running section: Recents is the one list, newest activity first.
    await expect(page.getByTestId("sidebar-running-list")).toHaveCount(0);
    await expect(page.getByTestId("running-row")).toHaveCount(0);
    await page.mouse.move(2, 2);
    await expect.poll(async () => (await recentOrder(page)).slice(0, 2).sort(), { timeout: UI_MS }).toEqual([running, waiting].sort());
    // The whole list: every project's chats mixed, newest activity first (a chat with its card chats
    // at the newest of them), checked against the stored times.
    await expectRecentsNewestFirst(page, dataDir, UI_MS);
    // Every Recents row names its project on its hover line (projects mixed).
    await expect(row(page, running)).toHaveAttribute("title", new RegExp(`\n${cometName}$`));
    await expect(row(page, waiting)).toHaveAttribute("title", new RegExp(`\n${cometName}$`));
    // Chat status as glyphs, with the time on the right and the agent on hover.
    await expect(row(page, running).locator('[data-status-glyph="running"]')).toHaveCount(1);
    await expect(row(page, waiting).locator('[data-status-glyph="needs-you"]')).toHaveCount(1);
    await expect(row(page, waiting).getByTestId("thread-time")).toHaveAttribute("data-time", /^(now|\d+[mhdw])$/);
    // Drawn as generated content: the title line holds the title alone.
    await expect(row(page, waiting).getByTestId("thread-row-title")).toHaveText("UI 10 waiting chat");
    await expect(row(page, waiting)).toHaveAttribute("title", /UI 10 waiting chat · Waiting for you · Claude/);
    // An idle chat (a card chat whose run failed shows the failed glyph instead): a hollow dot.
    const idle = page.locator('[data-testid="thread-row"][data-status="idle"]:not([data-parent-id]):has([data-status-glyph="idle"])').first();
    await expect(idle).toBeVisible();
    // Rows are one roomy line (UI v3: 36 px), all the same height: equal spacing down the list.
    const heights = await page
      .locator('[data-testid="thread-tree"] [data-testid="thread-row"][data-status="idle"][aria-level="1"]')
      .evaluateAll((els) => [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().height)))]);
    expect(heights).toEqual([36]);
    // The summary: the waiting chat, counted; no running count badge.
    await expect(page.getByTestId("sidebar-needs-you")).toHaveAttribute("data-count", "1");
    await expect(page.getByTestId("sidebar-running")).toHaveCount(0);
    await screenshot(page, "ui10-sidebar-details", "summary");
    // Needs you opens the chat that waits.
    await row(page, running).click();
    await page.getByTestId("sidebar-needs-you").click();
    await expect(row(page, waiting)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
    // A project's accordion: busy, it shows the running icon on its row; open, its chats.
    const comet = seed.projectIds.comet!;
    const accordion = page.locator(`[data-testid="sidebar-project"][data-project-id="${comet}"]`);
    await showSidebarTab(page, "projects");
    await expect(accordion.getByTestId("sidebar-project-activity")).toBeVisible();
    await openProjectAccordion(page, comet);
    await expect(accordion.locator(`[data-testid="sidebar-project-chat"][data-thread-id="${running}"]`)).toBeVisible({ timeout: UI_MS });
    await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
    await screenshot(page, "ui10-sidebar-details", "project-accordion");
    // Reveal in sidebar opens the project's accordion (no rail tile to pick any more) and shows the
    // chat's row in Recents: close comet's, then reveal the waiting chat from its dock tab's menu.
    await setProjectOpen(page, comet, false);
    await expect(accordion.getByTestId("sidebar-project-chats")).toHaveCount(0);
    await page.locator(`[data-testid="dock-tab"][data-thread-id="${waiting}"]`).click({ button: "right" });
    const tabMenu = page.getByTestId("tab-menu");
    await expect(tabMenu).toBeVisible({ timeout: UI_MS });
    await tabMenu.getByTestId("tab-menu-reveal").click();
    await expect(accordion).toHaveAttribute("data-open", "true", { timeout: UI_MS });
    await expect(accordion.getByTestId("sidebar-project-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(accordion.locator(`[data-testid="sidebar-project-chat"][data-thread-id="${waiting}"]`)).toBeAttached({ timeout: UI_MS });
    await expect(page.getByTestId("sidebar-tabs")).toHaveAttribute("data-tab", "recents");
    await expect(row(page, waiting)).toBeFocused({ timeout: UI_MS });
    await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
    // Pinned and Recents (Sidebar.dc.html): no Pinned section while nothing is pinned; a pinned chat
    // leaves the Recent tree for its own Pinned tree above it, with a count; unpinned, it comes back.
    const pinnedSection = page.getByTestId("sidebar-pinned");
    const pinnedTree = page.locator('[data-testid="thread-tree"][aria-label="Pinned"]');
    const recentTree = page.locator('[data-testid="thread-tree"][aria-label="Recent"]');
    await expect(pinnedSection).toHaveCount(0);
    const pinId = (await idle.getAttribute("data-thread-id"))!;
    await expect(recentTree.locator(`[data-testid="thread-row"][data-thread-id="${pinId}"]`)).toHaveCount(1);
    await page.mouse.move(2, 2);
    expect((await rawRpc(page, "SetThreadPinned", { threadId: pinId, pinned: true })).ok, "SetThreadPinned").toBe(true);
    await expect(pinnedSection).toBeVisible({ timeout: UI_MS });
    await expect(page.getByTestId("sidebar-pinned-header")).toHaveText(/^Pinned$/);
    await expect(pinnedTree.locator(`[data-testid="thread-row"][data-thread-id="${pinId}"]`)).toHaveAttribute("data-pinned", "true");
    await expect(recentTree.locator(`[data-testid="thread-row"][data-thread-id="${pinId}"]`)).toHaveCount(0);
    // Pinned sits above Recents.
    expect((await pinnedSection.boundingBox())!.y).toBeLessThan((await page.getByTestId("sidebar-recent").boundingBox())!.y);
    await screenshot(page, "ui10-sidebar-details", "pinned");
    expect((await rawRpc(page, "SetThreadPinned", { threadId: pinId, pinned: false })).ok, "SetThreadPinned off").toBe(true);
    await expect(pinnedSection).toHaveCount(0, { timeout: UI_MS });
    await expect(recentTree.locator(`[data-testid="thread-row"][data-thread-id="${pinId}"]`)).toHaveCount(1, { timeout: UI_MS });
    // The Board card names the board picked in its Boards menu (the caret part opens the menu).
    const openPart = page.getByTestId("sidebar-board-open");
    const switchPart = page.getByTestId("sidebar-board-switch");
    await switchPart.click();
    await page.locator(`[data-testid="sidebar-board-option"][data-project-id="${comet}"]`).click();
    const boardCard = page.locator(`[data-testid="sidebar-board"][data-project-id="${comet}"]`);
    await expect(boardCard).toBeVisible({ timeout: UI_MS });
    await expect(page.getByTestId("sidebar-board-name")).toHaveText(cometName);
    // Split in two (owner 2026-12-15): two named buttons, the main part ~90 % of the card.
    await expect(openPart).toHaveAccessibleName(`Open ${cometName} board`);
    await expect(switchPart).toHaveAccessibleName("Switch board");
    const cardWidth = (await boardCard.boundingBox())!.width;
    expect((await openPart.boundingBox())!.width / cardWidth).toBeGreaterThan(0.8);
    // Hover lights only the part under the pointer; the hairline between them always shows.
    const divider = page.getByTestId("sidebar-board-divider");
    const fill = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.mouse.move(0, 0);
    const rest = await fill(openPart);
    await expect.poll(() => divider.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
    await openPart.hover();
    await expect.poll(() => fill(openPart)).not.toBe(rest);
    expect(await fill(switchPart)).toBe(rest);
    await expect.poll(() => divider.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
    expect(await openPart.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");
    await expect(page.getByRole("tooltip").filter({ hasText: "Open board" })).toBeVisible({ timeout: UI_MS });
    await switchPart.hover();
    await expect.poll(() => fill(switchPart)).not.toBe(rest);
    await expect.poll(() => fill(openPart)).toBe(rest);
    await expect(page.getByRole("tooltip").filter({ hasText: "Switch board" })).toBeVisible({ timeout: UI_MS });
    await expect(page.getByRole("tooltip").filter({ hasText: "Open board" })).toHaveCount(0);
    await screenshot(page, "ui10-sidebar-details", "board-card-hover-caret");
    // The main part opens the board the card names, in one click and without the menu: a chat's tab
    // comes to the front first, so the board's tab (if open) is behind it.
    await row(page, running).click();
    const named = (await page.getByTestId("sidebar-board").getAttribute("data-project-id"))!;
    await openPart.click();
    await expect(page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${named}"]`)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
    await expect(page.getByTestId("sidebar-boards-menu")).toHaveCount(0);
    // And from the keyboard: Space on the focused main part (back on the chat first).
    await row(page, running).click();
    await openPart.focus();
    await page.keyboard.press(" ");
    await expect(page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${named}"]`)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
    // Enter on the main part does the same.
    await row(page, running).click();
    await openPart.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${named}"]`)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
    await expect(page.getByTestId("sidebar-boards-menu")).toHaveCount(0);
    // The caret opens the menu from the keyboard too: Enter, then Space.
    await switchPart.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("sidebar-boards-menu")).toBeVisible({ timeout: UI_MS });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("sidebar-boards-menu")).toHaveCount(0);
    // Escape hands the focus back to the caret, with its keyboard focus ring.
    await expect(switchPart).toBeFocused({ timeout: UI_MS });
    expect(await switchPart.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle)).toBe("solid");
    await page.keyboard.press(" ");
    await expect(page.getByTestId("sidebar-boards-menu")).toBeVisible({ timeout: UI_MS });
    await expect(switchPart).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("sidebar-boards-menu")).toHaveCount(0);
    await expect(switchPart).toHaveAttribute("aria-expanded", "false");
    // The Boards menu: one row per project board with its counts, the selected one ticked, then New board.
    await switchPart.click();
    const options = page.getByTestId("sidebar-board-option");
    await expect(options).toHaveCount(projects.length, { timeout: UI_MS });
    await expect(page.locator('[data-testid="sidebar-board-option"][aria-checked="true"]')).toHaveCount(1);
    await expect(page.locator(`[data-testid="sidebar-board-option"][data-project-id="${comet}"]`)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(`[data-testid="sidebar-board-option"][data-project-id="${comet}"]`).getByTestId("sidebar-board-option-meta")).toHaveText(/^(No cards|\d+ cards?( · \d+ in progress)?( · \d+ needs? you)?)$/, { timeout: UI_MS });
    await expect(page.getByTestId("sidebar-board-new")).toHaveText("New board");
    await screenshot(page, "ui10-sidebar-details", "boards-menu");
    // Picking a board opens it in the dock, and the card then names it.
    const other = projects.find((id) => id !== comet)!;
    await page.locator(`[data-testid="sidebar-board-option"][data-project-id="${other}"]`).click();
    await expect(page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${other}"]`)).toBeVisible({ timeout: UI_MS });
    await expect(page.locator(`[data-testid="sidebar-board"][data-project-id="${other}"]`)).toBeVisible({ timeout: UI_MS });
    // The pick closes the menu; the card's name line reads the picked board, and the menu's tick moved to it.
    await expect(page.getByTestId("sidebar-boards-menu")).toHaveCount(0);
    const otherName = (await page.locator(`[data-testid="sidebar-project"][data-project-id="${other}"]`).getAttribute("data-project-name"))!;
    await expect(page.getByTestId("sidebar-board-name")).toHaveText(otherName);
    await switchPart.click();
    await expect(page.locator(`[data-testid="sidebar-board-option"][data-project-id="${other}"]`)).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
    await expect(page.locator(`[data-testid="sidebar-board-option"][data-project-id="${comet}"]`)).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("sidebar-boards-menu")).toHaveCount(0);
    // The chat menu leads with Open / Open in a split.
    await row(page, running).click({ button: "right" });
    await expect(page.getByTestId("thread-menu-open")).toBeVisible({ timeout: UI_MS });
    await expect(page.getByTestId("thread-menu-split")).toBeVisible();
    await expect(page.getByTestId("thread-menu-pin")).toBeVisible();
    await screenshot(page, "ui10-sidebar-details", "menu");
    // While the menu is open the list holds still, even when a chat stops running.
    const held = await recentOrder(page);
    await stop(page, running);
    await expect(row(page, running)).toHaveAttribute("data-status", "idle", { timeout: TURN_MS });
    expect(await recentOrder(page)).toEqual(held);
    await page.keyboard.press("Escape");
    // Once released, the order is newest activity first (owner 2026-12-15): the stopped chat's
    // turn just ended, so it stays at the top with the waiting one; its glyph goes idle.
    await page.mouse.move(2, 2);
    await expect.poll(async () => (await recentOrder(page)).slice(0, 2).sort(), { timeout: UI_MS }).toEqual([running, waiting].sort());
    await expect(row(page, running).locator('[data-status-glyph="idle"]')).toHaveCount(1);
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

/*
 * UI v2 audit follow-up (2026-12-14, §3 Sidebar, Sidebar.dc.html), read from computed styles and
 * boxes: the rail's and the panel's top chrome are the card's 48 px top row (the traffic lights
 * and the sidebar toggle in it, owner 2026-12-15); the Board card has 10 px corners (UI v3);
 * New chat and chat rows have 8 px corners; the tabs start 14 px below the top rows; the
 * footer buttons and the account button have 9 px corners, the account avatar is 26 px; the rail's
 * Needs you badge is 15 px tall. (A child row's 30 px is checked in subchat-row-under-parent.)
 */
test("ui10-sidebar-spacing-ui-v2", async () => {
  test.setTimeout(180_000);
  const { page, running, waiting } = await setup();
  try {
    const rail = page.getByTestId("rail");
    const panel = page.getByTestId("sidebar-panel");
    const style = (l: Locator, prop: "borderTopLeftRadius" | "columnGap") => l.evaluate((el, p) => getComputedStyle(el)[p], prop);
    const box = async (l: Locator) => (await l.boundingBox())!;
    // Top chrome: the strip above the rail's tiles, and above the panel's inset card.
    expect(await rail.evaluate((el) => Math.round(el.firstElementChild!.getBoundingClientRect().height))).toBe(TOP_ROW_HEIGHT);
    expect(await panel.evaluate((el) => Math.round(el.getBoundingClientRect().top - el.parentElement!.getBoundingClientRect().top))).toBe(TOP_ROW_HEIGHT);
    // The Board card (UI v3): 10 px corners, its name line over its summary 4 px apart.
    const board = page.getByTestId("sidebar-board");
    expect(await style(board, "borderTopLeftRadius")).toBe("10px");
    expect(await page.getByTestId("sidebar-board-open").evaluate((el) => getComputedStyle(el).rowGap)).toBe("4px");
    // New chat (its frame carries the corners) and the chat rows: 8 px.
    const newChat = page.getByTestId("new-chat");
    expect(await newChat.evaluate((el) => getComputedStyle(el.parentElement!).borderTopLeftRadius)).toBe("8px");
    expect(await style(row(page, waiting), "borderTopLeftRadius")).toBe("8px");
    // The tabs sit 14 px below the top rows (nothing pinned), the list 8 px below the tabs.
    const tabs = await box(page.getByTestId("sidebar-tab-recents").locator(".."));
    const below = tabs.y - (await page.getByTestId("sidebar-panel-top").evaluate((el) => el.getBoundingClientRect().bottom));
    expect(Math.round(below)).toBe(14);
    expect(Math.round((await box(page.getByTestId("sidebar-list"))).y - (tabs.y + tabs.height))).toBe(8);
    // The footer: 9 px corners on the icon buttons and the account button; a 26 px avatar.
    expect(await style(page.getByTestId("sidebar-docs"), "borderTopLeftRadius")).toBe("9px");
    const account = page.getByTestId("sidebar-account");
    expect(await style(account, "borderTopLeftRadius")).toBe("9px");
    const avatar = await box(account.locator('[data-slot="avatar"]'));
    expect([Math.round(avatar.width), Math.round(avatar.height)]).toEqual([26, 26]);
    // The rail's Needs you badge (the waiting chat): 15 px tall.
    const badge = rail.getByTestId("rail-needs-you-count");
    await expect(badge).toHaveText("1", { timeout: UI_MS });
    expect(Math.round((await box(badge)).height)).toBe(15);
    await screenshot(page, "ui10-sidebar-spacing-ui-v2", "sidebar");
    evidence("ui10-sidebar-spacing-ui-v2", { chrome: TOP_ROW_HEIGHT, boardRadius: 10, rowRadius: 8, tabsTop: 14, footerRadius: 9, avatar: 26, badge: 15 });
  } finally {
    await stop(page, running);
    await stop(page, waiting);
  }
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
        for (const view of ["recents", "all", "project"] as const) {
        // "recents": the Recents tab (Pinned, Recents); under Projects, "project": comet's accordion
        // open, "all": closed. The panel always shows the whole workspace.
        if (view === "recents") await showSidebarTab(page, "recents");
        else await setProjectOpen(page, seed.projectIds.comet!, view === "project");
        await expect(page.getByTestId("sidebar-tabs")).toHaveAttribute("data-tab", view === "recents" ? "recents" : "projects");
        await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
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
        // The window frame: on the chrome, the sidebar is one card (rail and panel merged, one
        // --sidebar fill, no inner box), 22 px corners, a ring, 8 px in from the left and top and
        // 8 px above the status bar's 30 px row; the content card 8 px to its right.
        const f = await measureWindowFrame(page);
        const at = `${theme.id} at ${size.name}`;
        expect(f.frameBg, `${at}: the chrome`).toBe(f.chrome);
        expect(
          { radius: f.sidebar.radius, bg: f.sidebar.bg, ring: f.sidebar.ring, left: f.sidebar.left, top: f.sidebar.top, bottomGap: f.sidebar.bottomGap },
          `${at}: the sidebar card`,
        ).toEqual({ radius: FRAME_RADIUS, bg: f.sidebar.sidebarToken, ring: true, left: FRAME_GAP, top: FRAME_GAP, bottomGap: FRAME_GAP });
        expect(
          { railBg: f.sidebar.railBg, panelBg: f.sidebar.panelBg, panelRadius: f.sidebar.panelRadius, panelShadow: f.sidebar.panelShadow },
          `${at}: rail and panel merged`,
        ).toEqual({ railBg: "rgba(0, 0, 0, 0)", panelBg: "rgba(0, 0, 0, 0)", panelRadius: "0px", panelShadow: "none" });
        expect(f.statusRow, `${at}: the status bar's row`).toEqual({ height: STATUS_ROW_HEIGHT, bottom: 0 });
        if (f.content !== null) {
          expect(
            { radius: f.content.radius, shadow: f.content.shadow, gap: f.content.gapFromSidebar, bottomGap: f.content.bottomGap },
            `${at}: the content card`,
          ).toEqual({ radius: FRAME_RADIUS, shadow: true, gap: FRAME_GAP, bottomGap: FRAME_GAP });
          // 8 px from the window's right edge, when no side panel stands beside it.
          if (!f.content.sidePanelOpen) expect(f.content.right, `${at}: the content card's right inset`).toBe(FRAME_GAP);
        }
        await screenshot(page, "ui10-sidebar-themes", `${theme.id}--${view}--${size.name}`);
        }
      }
    }
    evidence("ui10-sidebar-themes", { themes: DS_THEMES.length, views: 3, sizes: 2 });
  } finally {
    await stop(page, running);
    await stop(page, waiting);
  }
});
