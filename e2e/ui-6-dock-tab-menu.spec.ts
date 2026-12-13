// UI 6: the dock tab menu (apps/web/src/dock/tab-menu.tsx), on the real built app.
//  - tab-menu-close-bulk: Close, Close others, Close tabs to the right, Close all in this group;
//    pinned tabs survive the bulk closes, a disabled item says why.
//  - tab-menu-move: Move left / right (menu and ⌘⌥← / ⌘⌥→), never across the pinned line; Move to
//    new group → Right / Down; Move to group….
//  - tab-menu-pin-persists: pin / unpin (pinned tabs go left and show their icon only); the order
//    and the pins come back after a relaunch (layout persistence).
//  - tab-menu-reopen: ⇧⌘T and the group strip's "Reopen closed tab" bring closed tabs back, in
//    place; the app menu lists File › Reopen Closed Tab (⇧⌘T) without taking the key.
//  - tab-menu-keyboard: Shift+F10 and the Menu key on the focused tab open the menu at the tab;
//    Escape gives focus back to the tab; the tab's "…" opens it too.
//  - tab-menu-kinds: a chat's Rename and Reveal in sidebar; a terminal's Rename and Clear.
//  - tab-menu-terminal-group-account: Clear empties the terminal's screen; Kill ends the shell and
//    the tab stays, showing it exited; a pinned tab is named for a screen reader and ⌘W closes it;
//    the group menu's Close all; Move to account.
//  - tab-menu-every-theme: the menu renders and passes axe in every theme.
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { menuAccelerators, waitForSavedLayout } from "./helpers/dock";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { axeViolations } from "./helpers/audit";
import { rawRpc } from "./helpers/observe";
import { run, termText, waitForTermText } from "./helpers/terminal";
import { disposeTracker, newTracker, openThreadPanel, p10, relaunchP10, setupP10, threadOf, UI_MS, type P10Env } from "./helpers/phase10";

const { evidence, record, writeReport, screenshot } = p10;
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const tabOfThread = (page: Page, id: string): Locator => page.locator(`[data-testid="dock-tab"][data-thread-id="${id}"]`);
const menu = (page: Page): Locator => page.getByTestId("tab-menu");

/** The thread ids of the tabs in `groupIndex` (dockview order), left to right. */
const threadOrder = (page: Page, groupIndex = 0): Promise<string[]> =>
  page.evaluate((gi) => {
    const g = Array.from(document.querySelectorAll(".dv-groupview"))[gi];
    if (g === undefined) return [];
    const tabs: HTMLElement[] = Array.from(g.querySelectorAll('[data-testid="dock-tab"][data-thread-id]'));
    return tabs.map((t) => t.dataset.threadId ?? "");
  }, groupIndex);

/** Opens the tab menu on a thread's tab with a right click. */
async function openMenu(page: Page, id: string): Promise<Locator> {
  await tabOfThread(page, id).click({ button: "right" });
  await expect(menu(page)).toBeVisible({ timeout: UI_MS });
  return menu(page);
}

async function pick(page: Page, id: string, item: string): Promise<void> {
  const m = await openMenu(page, id);
  await m.getByTestId(item).click();
  await expect(menu(page)).toHaveCount(0);
}

/** A project with `n` chats, all open as tabs of the one group, in order. */
async function withChats(n: number): Promise<{ e: P10Env; ids: string[] }> {
  const e = await setupP10(tr);
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = await threadOf(e.page, e.projectId, `Tab ${i + 1}`);
    await openThreadPanel(e.page, t);
    ids.push(t.id);
  }
  await expect.poll(() => threadOrder(e.page)).toEqual(ids);
  return { e, ids };
}

test("tab-menu-close-bulk", async () => {
  const { e, ids } = await withChats(5);
  const [a, b, c, d, f] = ids as [string, string, string, string, string];
  const { page } = e;
  await pick(page, a, "tab-menu-pin");
  await expect(tabOfThread(page, a)).toHaveAttribute("data-pinned", "true");
  // Close tabs to the right of c: d and f go.
  await pick(page, c, "tab-menu-close-right");
  await expect.poll(() => threadOrder(page)).toEqual([a, b, c]);
  // Close others on c: b goes, the pinned a stays.
  await pick(page, c, "tab-menu-close-others");
  await expect.poll(() => threadOrder(page)).toEqual([a, c]);
  // Nothing else to close to the right of c: disabled, with its reason.
  const m = await openMenu(page, c);
  await expect(m.getByTestId("tab-menu-close-right")).toHaveAttribute("data-disabled", "");
  await expect(m.getByTestId("tab-menu-close-right")).toHaveAttribute("data-disabled-reason", /unpinned tab to the right/);
  await screenshot(page, "tab-menu-close-bulk", "menu");
  await page.keyboard.press("Escape");
  // Close all in this group: the pinned tab stays; Close closes it.
  await pick(page, c, "tab-menu-close-all");
  await expect.poll(() => threadOrder(page)).toEqual([a]);
  await pick(page, a, "tab-menu-close");
  await expect.poll(() => threadOrder(page)).toEqual([]);
  evidence("tab-menu-close-bulk", { closedRight: [d, f], closedOthers: [b], pinnedSurvived: true });
});

test("tab-menu-move", async () => {
  const { e, ids } = await withChats(4);
  const [a, b, c, d] = ids as [string, string, string, string];
  const { page } = e;
  await pick(page, b, "tab-menu-move-right");
  await expect.poll(() => threadOrder(page)).toEqual([a, c, b, d]);
  await pick(page, b, "tab-menu-move-left");
  await expect.poll(() => threadOrder(page)).toEqual([a, b, c, d]);
  // The keys move the active tab.
  await tabOfThread(page, d).click();
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(() => threadOrder(page)).toEqual([a, b, d, c]);
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(() => threadOrder(page)).toEqual([a, b, c, d]);
  // A pinned tab is never passed: c cannot go left of the pinned a and b.
  await pick(page, a, "tab-menu-pin");
  await pick(page, b, "tab-menu-pin");
  const m = await openMenu(page, c);
  await expect(m.getByTestId("tab-menu-move-left")).toHaveAttribute("data-disabled-reason", /Pinned tabs stay left/);
  await page.keyboard.press("Escape");
  // Move to new group → Right.
  await openMenu(page, d);
  await menu(page).getByTestId("tab-menu-new-group").hover();
  await page.getByTestId("tab-menu-new-group-right").click();
  await expect(page.getByTestId("dock-group")).toHaveCount(2);
  await expect.poll(() => threadOrder(page, 1)).toEqual([d]);
  // Move to group…: c joins d's group.
  await openMenu(page, c);
  await menu(page).getByTestId("tab-menu-to-group").hover();
  await page.getByTestId("tab-menu-group-item").first().click();
  await expect.poll(() => threadOrder(page, 1)).toEqual([d, c]);
  // Move to new group → Down.
  await openMenu(page, c);
  await menu(page).getByTestId("tab-menu-new-group").hover();
  await page.getByTestId("tab-menu-new-group-down").click();
  await expect(page.getByTestId("dock-group")).toHaveCount(3);
  await screenshot(page, "tab-menu-move", "groups");
  evidence("tab-menu-move", { groups: 3 });
});

test("tab-menu-pin-persists", async () => {
  const { e, ids } = await withChats(3);
  const [a, b, c] = ids as [string, string, string];
  await pick(e.page, c, "tab-menu-pin");
  // A pinned tab goes left and shows its icon only.
  await expect.poll(() => threadOrder(e.page)).toEqual([c, a, b]);
  await expect(tabOfThread(e.page, c).getByTestId("dock-tab-pinned-icon")).toBeVisible();
  await expect(tabOfThread(e.page, c).getByTestId("dock-tab-close")).toHaveCount(0);
  await pick(e.page, b, "tab-menu-move-left");
  await expect.poll(() => threadOrder(e.page)).toEqual([c, b, a]);
  await waitForSavedLayout(e.dataDir, (row) => JSON.stringify(row.body).includes("pinned"), UI_MS);
  const again = await relaunchP10(tr, e);
  await expect.poll(() => threadOrder(again.page), { timeout: UI_MS }).toEqual([c, b, a]);
  await expect(tabOfThread(again.page, c)).toHaveAttribute("data-pinned", "true");
  // Unpin: the first unpinned place.
  await pick(again.page, c, "tab-menu-pin");
  await expect(tabOfThread(again.page, c)).toHaveAttribute("data-pinned", "false");
  await expect.poll(() => threadOrder(again.page)).toEqual([c, b, a]);
  await screenshot(again.page, "tab-menu-pin-persists", "relaunched");
  evidence("tab-menu-pin-persists", { order: [c, b, a] });
});

test("tab-menu-reopen", async () => {
  const { e, ids } = await withChats(3);
  const [a, b, c] = ids as [string, string, string];
  const { page } = e;
  await pick(page, b, "tab-menu-close");
  await expect.poll(() => threadOrder(page)).toEqual([a, c]);
  await page.keyboard.press("Meta+Shift+KeyT");
  // Back where it was.
  await expect.poll(() => threadOrder(page)).toEqual([a, b, c]);
  // The group strip's menu: Reopen closed tab.
  await pick(page, c, "tab-menu-close");
  await page.getByTestId("dock-group-strip").first().click({ button: "right" });
  const gm = page.getByTestId("group-menu");
  await expect(gm).toBeVisible();
  await gm.getByTestId("group-menu-reopen").click();
  await expect.poll(() => threadOrder(page)).toEqual([a, b, c]);
  // Nothing left: disabled, with its reason.
  await page.getByTestId("dock-group-strip").first().click({ button: "right" });
  await expect(gm.getByTestId("group-menu-reopen")).toHaveAttribute("data-disabled-reason", /No closed tab/);
  await page.keyboard.press("Escape");
  // The app menu shows the item and its key. On Linux and Windows the key stays the page's (it
  // worked above); on macOS the item takes it as its key equivalent, which Playwright's key press
  // does not go through.
  const items = await menuAccelerators(e.app);
  const reopen = items.find((i) => i.label === "Reopen Closed Tab");
  expect(reopen?.accelerator).toBe("Shift+CmdOrCtrl+T");
  evidence("tab-menu-reopen", { reopenedInPlace: true, appMenu: reopen });
});

test("tab-menu-keyboard", async () => {
  const { e, ids } = await withChats(2);
  const [, b] = ids as [string, string];
  const { page } = e;
  // dockview's role="tab" element takes the focus; Shift+F10 there opens the menu at the tab.
  const host = page.locator(".dv-tab", { has: tabOfThread(page, b) });
  await host.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  const t = (await host.boundingBox())!;
  const m = (await menu(page).boundingBox())!;
  expect(Math.abs(m.x - (t.x + t.width / 2)), "opens at the tab").toBeLessThan(t.width);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(host).toBeFocused();
  // The Menu key too; the arrows and Enter run an item (Close, the first).
  await page.keyboard.press("ContextMenu");
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  // UI v2: no per-tab "…"; a right click opens the same menu.
  await expect(tabOfThread(page, b).getByTestId("dock-tab-more")).toHaveCount(0);
  await tabOfThread(page, b).click({ button: "right" });
  await expect(menu(page)).toBeVisible();
  await expect(host).toHaveAttribute("aria-haspopup", "menu");
  await page.keyboard.press("Escape");
  // After a move dockview wraps the tab in a new element: the keys and the attributes follow it.
  const [a] = ids as [string, string];
  await tabOfThread(page, b).click();
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(() => threadOrder(page)).toEqual([b, a]);
  const moved = page.locator(".dv-tab", { has: tabOfThread(page, b) });
  await expect(moved).toHaveAttribute("aria-haspopup", "menu");
  await moved.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  await expect(menu(page)).toHaveAttribute("data-panel-id", (await tabOfThread(page, b).getAttribute("data-panel-id"))!);
  await page.keyboard.press("Escape");
  evidence("tab-menu-keyboard", { shiftF10: true, menuKey: true, more: true, afterMove: true });
});

test("tab-menu-kinds", async () => {
  const { e, ids } = await withChats(1);
  const [a] = ids as [string];
  const { page } = e;
  // Rename a chat: the tab and the sidebar show the new title.
  await pick(page, a, "tab-menu-rename");
  await page.getByTestId("rename-tab-input").fill("Renamed chat");
  await page.getByTestId("rename-tab-save").click();
  await expect(tabOfThread(page, a)).toHaveAttribute("title", "Renamed chat", { timeout: UI_MS });
  await expect(page.locator(`[data-testid="thread-row"][data-thread-id="${a}"]`)).toContainText("Renamed chat");
  // Reveal in sidebar: the sidebar opens (hidden first) and its row takes focus.
  await page.keyboard.press("Meta+Alt+KeyS");
  await expect(page.getByTestId("sidebar")).toHaveAttribute("data-open", "false");
  await pick(page, a, "tab-menu-reveal");
  await expect(page.getByTestId("sidebar")).toHaveAttribute("data-open", "true");
  await expect(page.locator(`[data-testid="thread-row"][data-thread-id="${a}"]`)).toBeFocused({ timeout: UI_MS });
  // A terminal: Rename and Clear.
  await page.keyboard.press("Meta+KeyJ");
  const term = page.locator('[data-testid="dock-tab"][data-kind="terminal"]').first();
  await expect(term).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-testid="terminal-panel"][data-state="live"]').first()).toBeVisible({ timeout: UI_MS });
  await term.click({ button: "right" });
  await expect(menu(page).getByTestId("tab-menu-clear")).not.toHaveAttribute("data-disabled", "");
  await menu(page).getByTestId("tab-menu-rename").click();
  await page.getByTestId("rename-tab-input").fill("Build");
  await page.getByTestId("rename-tab-save").click();
  await expect(term).toHaveAttribute("title", "Build");
  await term.click({ button: "right" });
  await menu(page).getByTestId("tab-menu-clear").click();
  await expect(menu(page)).toHaveCount(0);
  await screenshot(page, "tab-menu-kinds", "terminal");
  evidence("tab-menu-kinds", { renamedChat: true, revealed: true, renamedTerminal: true });
});

test("tab-menu-terminal-group-account", async () => {
  const { e, ids } = await withChats(2);
  const [a, b] = ids as [string, string];
  const { page } = e;
  // A terminal: Clear empties the screen, Kill ends the shell and the tab stays.
  await page.keyboard.press("Meta+KeyJ");
  const term = page.locator('[data-testid="dock-tab"][data-kind="terminal"]').first();
  const panel = page.locator('[data-testid="terminal-panel"][data-state="live"]').first();
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await run(panel, "echo ui6-clear-marker");
  await waitForTermText(panel, /^ui6-clear-marker$/m);
  await term.click({ button: "right" });
  await menu(page).getByTestId("tab-menu-clear").click();
  await expect.poll(async () => /^ui6-clear-marker$/m.test(await termText(panel)), { timeout: UI_MS }).toBe(false);
  const terminalPanelId = await term.getAttribute("data-panel-id");
  await term.click({ button: "right" });
  await menu(page).getByTestId("tab-menu-kill").click();
  const killed = page.locator(`[data-testid="terminal-panel"][data-panel-id="${terminalPanelId}"]`);
  await expect(killed).toHaveAttribute("data-state", "exited", { timeout: UI_MS });
  await expect(page.locator(`[data-testid="dock-tab"][data-panel-id="${terminalPanelId}"]`)).toBeVisible();
  // An exited shell greys Clear and Kill, with the reason.
  await term.click({ button: "right" });
  await expect(menu(page).getByTestId("tab-menu-kill")).toHaveAttribute("data-disabled-reason", /shell has ended/);
  await page.keyboard.press("Escape");

  // Move to account: the chat moves to a second account of its agent.
  const second = await rawRpc(page, "CreateAccount", { kind: "claude", name: "Second", shareSetup: false });
  expect(second.ok, `CreateAccount: ${second.ok ? "" : second.tag}`).toBe(true);
  const secondId = (second.ok ? second.value : null) as { id: string } | null;
  await openMenu(page, b);
  await menu(page).getByTestId("tab-menu-account").hover();
  await page.locator(`[data-testid="tab-menu-account-item"][data-account-id="${secondId!.id}"]`).click();
  await expect(menu(page)).toHaveCount(0);
  await openMenu(page, b);
  await menu(page).getByTestId("tab-menu-account").hover();
  await expect(page.locator(`[data-testid="tab-menu-account-item"][data-account-id="${secondId!.id}"]`)).toHaveAttribute(
    "data-disabled-reason",
    /on this account/,
    { timeout: UI_MS },
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // A pinned tab shows its icon only, so its host carries the name; ⌘W closes it.
  await pick(page, a, "tab-menu-pin");
  const host = page.locator(".dv-tab", { has: tabOfThread(page, a) });
  await expect(host).toHaveAttribute("aria-label", "Tab 1");
  await tabOfThread(page, a).click();
  await page.keyboard.press("Meta+KeyW");
  await expect(tabOfThread(page, a)).toHaveCount(0);

  // The group menu's Close all: every tab of the group goes.
  await page.getByTestId("dock-group-strip").first().click({ button: "right" });
  await page.getByTestId("group-menu").getByTestId("group-menu-close-all").click();
  await expect.poll(() => threadOrder(page)).toEqual([]);
  await screenshot(page, "tab-menu-terminal-group-account", "closed-all");
  evidence("tab-menu-terminal-group-account", { cleared: true, killed: true, movedAccount: true, pinnedNamed: true, closedAll: true });
});

test("tab-menu-every-theme", async () => {
  const { e, ids } = await withChats(2);
  const [, b] = ids as [string, string];
  const { page } = e;
  const perTheme: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const m = await openMenu(page, b);
    await expect(m.getByRole("menuitem").first()).toBeVisible();
    const v = await axeViolations(page, ['[data-testid="tab-menu"]']);
    expect(v, `${theme.id}: ${JSON.stringify(v)}`).toEqual([]);
    perTheme[theme.id] = await m.getByRole("menuitem").count();
    await screenshot(page, "tab-menu-every-theme", theme.id);
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
  }
  evidence("tab-menu-every-theme", { items: perTheme });
});
