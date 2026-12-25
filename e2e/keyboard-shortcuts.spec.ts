// Every key beyond the dock's first ones, pressed in the real built app (scripted agent).
//  - shortcuts-move-between-threads-and-tabs: ⌘1…, ⌥⌘↑/↓, ⇧⌘[ / ⇧⌘] and ⌃⇥, the numbers that ⌘
//    held shows on the sidebar's rows, pin, rename, "needs you".
//  - shortcuts-reach-the-composer: ⌘L, model, effort, access, project and worktree, from the text.
//  - shortcuts-open-tools-and-areas: Changes, File, Browser, Git, full width, F6; the "Open" page
//    keeps ⌘1 for its cards, and the code editor its own ⌘/ and ⌘D.
//  - shortcuts-dialog-lists-them: ⌘/ opens the list, and nothing moves behind it.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { disposeTracker, draftPanel, newTracker, openThreadPanel, setupP10, threadOf, UI_MS } from "./helpers/phase10";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("keyboard-shortcuts");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const rows = (page: Page) => page.getByTestId("thread-row");
const activeTab = (page: Page) => page.locator('[data-testid="dock-tab"][data-active="true"]');
const focusedTestId = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
const press = (page: Page, keys: string) => page.keyboard.press(keys);

test("shortcuts-move-between-threads-and-tabs", async () => {
  test.setTimeout(150_000);
  const e = await setupP10(tr);
  const { page } = e;
  for (const title of ["First words", "Second words", "Third words"]) await threadOf(page, e.projectId, title);
  const order = await rows(page).evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.threadId!));
  expect(order.length).toBeGreaterThanOrEqual(3);

  // ⌘1 and ⌘3 open the rows as the sidebar shows them, ready to type in.
  await press(page, "Meta+Digit1");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order[0]!, { timeout: UI_MS });
  await expect.poll(() => focusedTestId(page)).toBe("composer-input");
  await press(page, "Meta+Digit3");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order[2]!, { timeout: UI_MS });

  // From the composer too: up and down the list, round its end.
  await expect.poll(() => focusedTestId(page)).toBe("composer-input");
  await press(page, "Meta+Alt+ArrowUp");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order[1]!, { timeout: UI_MS });
  await press(page, "Meta+Alt+ArrowUp");
  await press(page, "Meta+Alt+ArrowUp");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order.at(-1)!, { timeout: UI_MS });
  await press(page, "Meta+Alt+ArrowDown");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order[0]!, { timeout: UI_MS });

  // The dock's tabs, both ways, with either keys.
  const tabs = await page.getByTestId("dock-tab").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.threadId ?? ""));
  const at = tabs.indexOf(order[0]!);
  const next = tabs[(at + 1) % tabs.length]!;
  await press(page, "Meta+Shift+BracketRight");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", next, { timeout: UI_MS });
  await press(page, "Meta+Shift+BracketLeft");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order[0]!, { timeout: UI_MS });
  await press(page, "Control+Tab");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", next, { timeout: UI_MS });
  await press(page, "Control+Shift+Tab");
  await expect(activeTab(page)).toHaveAttribute("data-thread-id", order[0]!, { timeout: UI_MS });

  // ⌘ held alone shows the numbers; letting go, or any other key, takes them away.
  await page.keyboard.down("Meta");
  await expect(rows(page).first()).toHaveAttribute("data-row-key", "⌘1", { timeout: UI_MS });
  await screenshot(page, "shortcuts-move-between-threads-and-tabs", "numbers");
  await page.keyboard.up("Meta");
  await expect(page.locator("[data-row-key]")).toHaveCount(0);

  // Pin and unpin, rename, and "needs you" with nothing waiting.
  const row = page.locator(`[data-testid="thread-row"][data-thread-id="${order[0]}"]`);
  await press(page, "Meta+Shift+KeyP");
  await expect(row).toHaveAttribute("data-pinned", "true", { timeout: UI_MS });
  await press(page, "Meta+Shift+KeyP");
  await expect(row).toHaveAttribute("data-pinned", "false", { timeout: UI_MS });
  await press(page, "Meta+Alt+KeyR");
  const rename = page.getByTestId("rename-tab-dialog");
  await expect(rename).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(rename).toHaveCount(0);
  await press(page, "Meta+Shift+KeyU");
  await expect(page.getByTestId("sidebar-needs-you-popover")).toBeVisible({ timeout: UI_MS });
});

test("shortcuts-reach-the-composer", async () => {
  test.setTimeout(150_000);
  const e = await setupP10(tr);
  const { page } = e;
  await press(page, "Meta+KeyN");
  const draft = draftPanel(page);
  const input = draft.getByTestId("composer-input");
  await expect(input).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("toggle-sidebar").focus();
  await press(page, "Meta+KeyL");
  await expect(input).toBeFocused();
  await input.fill("Half a thought");

  await press(page, "Meta+Shift+KeyM");
  const menu = page.getByTestId("agent-model-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await press(page, "Escape");
  await expect(menu).toHaveCount(0);
  await press(page, "Meta+Shift+KeyE");
  await expect(page.getByTestId("effort-slider")).toBeFocused({ timeout: UI_MS });
  await screenshot(page, "shortcuts-reach-the-composer", "effort");
  await press(page, "Escape");
  await expect(menu).toHaveCount(0);

  const access = draft.getByTestId("permission-toggle");
  const mode = await access.getAttribute("data-mode");
  await press(page, "Meta+Shift+KeyA");
  await expect(access).not.toHaveAttribute("data-mode", mode!, { timeout: UI_MS });
  await press(page, "Meta+Shift+KeyO");
  await expect(page.getByTestId("project-menu")).toBeVisible({ timeout: UI_MS });
  await press(page, "Escape");
  await expect(page.getByTestId("project-menu")).toHaveCount(0);
  const worktree = draft.getByTestId("composer-worktree-toggle");
  await press(page, "Meta+Shift+KeyX");
  await expect(worktree).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
  await press(page, "Meta+Shift+KeyX");
  await expect(worktree).toHaveAttribute("aria-pressed", "false", { timeout: UI_MS });
  // None of them typed in the text or cut it.
  await expect(input).toHaveValue("Half a thought");
});

test("shortcuts-open-tools-and-areas", async () => {
  test.setTimeout(150_000);
  const e = await setupP10(tr);
  const { page } = e;
  writeFileSync(join(e.repo, "alpha-notes.ts"), "export const word = 1;\nexport const other = word;\n");
  const thread = await threadOf(page, e.projectId, "Tools by key");
  const panel = await openThreadPanel(page, thread);
  await panel.getByTestId("composer-input").click();
  const side = page.getByTestId("side-panel");

  await press(page, "Meta+KeyD");
  await expect(side.getByTestId("changes-tab")).toBeVisible({ timeout: UI_MS });
  await press(page, "Meta+Alt+KeyE");
  await expect(side).toHaveAttribute("data-maximised", "true", { timeout: UI_MS });
  await press(page, "Meta+Alt+KeyE");
  await expect(side).not.toHaveAttribute("data-maximised", "true", { timeout: UI_MS });

  await press(page, "Meta+KeyP");
  const quick = page.getByTestId("editor-quick-open-input");
  await expect(quick).toBeVisible({ timeout: UI_MS });
  await quick.fill("alpha");
  await expect(page.getByTestId("editor-quick-open-item").first()).toContainText("alpha-notes.ts", { timeout: UI_MS });
  await press(page, "Enter");
  const code = side.locator(".cm-content");
  await expect(code).toContainText("export const word", { timeout: UI_MS });
  // The code editor keeps its own ⌘/ (a comment) and ⌘D (the next match).
  await code.click();
  await press(page, "Meta+Slash");
  await expect(code).toContainText("// export const", { timeout: UI_MS });
  await expect(page.getByTestId("keyboard-shortcuts")).toHaveCount(0);
  await press(page, "Meta+Slash");
  await press(page, "Meta+KeyD");
  await expect(side.getByTestId("editor-tab")).toBeVisible();

  // The side panel's own tabs, while the keyboard is in it.
  await press(page, "Meta+Shift+BracketLeft");
  await expect(side.getByTestId("changes-tab")).toBeVisible({ timeout: UI_MS });

  // The "Open" page: its cards show ⌘1…⌘8, so the keys are theirs.
  await press(page, "Meta+KeyT");
  await expect(page.getByTestId("side-launcher-search")).toBeVisible({ timeout: UI_MS });
  await press(page, "Meta+Digit1");
  await expect(side.getByTestId("side-terminal")).toBeVisible({ timeout: UI_MS });

  // F6 goes round what shows: main area, side panel, sidebar. (⌘F6 in a terminal, whose programs use F6.)
  await press(page, "Meta+KeyL");
  await expect(panel.getByTestId("composer-input")).toBeFocused();
  const inside = (selector: string) => page.evaluate((s) => document.activeElement?.closest(s) != null, selector);
  await press(page, "F6");
  await expect.poll(() => inside("#side-panel")).toBe(true);
  await press(page, "Meta+F6");
  await expect.poll(() => inside("#sidebar")).toBe(true);
  await press(page, "F6");
  await expect(panel.getByTestId("composer-input")).toBeFocused();
  await press(page, "Shift+F6");
  await expect.poll(() => inside("#sidebar")).toBe(true);

  await press(page, "Meta+Shift+KeyG");
  await expect(page.getByTestId("scm-panel")).toBeVisible({ timeout: UI_MS });
});

test("shortcuts-dialog-lists-them", async () => {
  test.setTimeout(150_000);
  const e = await setupP10(tr);
  const { page } = e;
  await threadOf(page, e.projectId, "Behind the list");
  await press(page, "Meta+Slash");
  const dialog = page.getByTestId("keyboard-shortcuts");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(dialog.getByTestId("keyboard-shortcut").filter({ hasText: "Next one that needs you" })).toContainText("⇧⌘U");
  await screenshot(page, "shortcuts-dialog-lists-them", "list");
  const tabs = await page.getByTestId("dock-tab").count();
  await press(page, "Meta+Digit1");
  await press(page, "Meta+Shift+KeyG");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("dock-tab")).toHaveCount(tabs);
  await page.getByTestId("keyboard-shortcuts-search").fill("model");
  await expect(dialog.getByTestId("keyboard-shortcut")).toHaveCount(1);
  await press(page, "Escape");
  await expect(dialog).toHaveCount(0);
});
