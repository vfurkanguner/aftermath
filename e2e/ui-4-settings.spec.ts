// UI 4: Settings on the shared primitives.
//  - ui4-settings-keyboard: the tab list is one tab stop (↑/↓, Home/End, wrapping), each tab shows
//    its own page title; Tab leaves the list for the page, Space toggles a Switch, Enter opens a
//    Select and Escape closes it without closing Settings; the theme cards move with the arrows.
//  - ui4-settings-primitives: on every tab, each switch is the shared `Switch`, each row is a
//    `SettingRow` of one height (52 px or more), and no hand-made control is left.
//  - ui4-settings-every-theme: General in all ten themes: row labels and hints read (4.5:1) on
//    their section, and a screenshot per theme.
//
// Safety: scratch homes only (launchApp), hidden windows, no agent turn.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { launchApp, type Launched } from "./helpers/launch";
import { closeSettings, openSettings, type SettingsTab } from "./helpers/phase9";
import { FIXTURES_DIR } from "./helpers/project";

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const SHOTS = join(import.meta.dirname, "artifacts", "ui-4-settings");

/** The tab list in this Mac's own window, in order, with each page's title. */
const TABS: ReadonlyArray<readonly [SettingsTab, string]> = [
  ["general", "General"],
  ["appearance", "Appearance"],
  // AFT-530: Settings › Chat ("Suggest next message").
  ["chat", "Chat"],
  ["voice", "Voice"],
  ["sandbox", "Sandbox"],
  ["device", "Device"],
  ["browser", "Browser"],
  ["computer", "Computer use"],
  ["sessionSearch", "Agent Session Search"],
  ["mcp", "MCP servers"],
  ["org", "Organization"],
  ["accounts", "Accounts"],
  ["agent", "Agent account"],
  ["machines", "Machines"],
  ["remote", "Remote access"],
];

let app: Launched | null = null;
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
});

async function launch(): Promise<Page> {
  mkdirSync(SHOTS, { recursive: true });
  app = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR });
  await expect(app.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  return app.page;
}

const focusedTestId = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);

const title = (panel: Locator): Locator => panel.getByRole("heading", { level: 2 });

test("ui4-settings-keyboard", async () => {
  test.setTimeout(120_000);
  const page = await launch();
  const panel = await openSettings(page);

  // One tab stop: the chosen tab.
  await expect(panel.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
  const tab = (id: SettingsTab) => panel.locator(`[data-testid="settings-tab"][data-tab="${id}"]`);
  // Every tab, in order: Computer use (after Browser) and Machines (after Accounts) both present.
  const tabIds = await panel.locator('[data-testid="settings-tab"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-tab")));
  expect(tabIds).toEqual(TABS.map(([id]) => id));
  await expect(tab("computer")).toBeVisible();
  await expect(tab("machines")).toBeVisible();
  await tab("general").focus();
  for (const [id, label] of TABS) {
    await expect(panel).toHaveAttribute("data-tab", id);
    await expect(tab(id)).toBeFocused();
    await expect(title(panel)).toHaveText(label);
    await page.keyboard.press("ArrowDown");
  }
  // Wrapped back to the first; End and Home jump.
  await expect(panel).toHaveAttribute("data-tab", "general");
  await page.keyboard.press("End");
  await expect(panel).toHaveAttribute("data-tab", "remote");
  await page.keyboard.press("Home");
  await expect(panel).toHaveAttribute("data-tab", "general");
  await expect(tab("general")).toBeFocused();

  // Tab leaves the list: the header's Close button, then the page, whose first control is the
  // notifications master switch.
  await page.keyboard.press("Tab");
  expect(await focusedTestId(page)).toBe("settings-close");
  await page.keyboard.press("Tab");
  expect(await focusedTestId(page)).toBe("notify-toggle-enabled");
  const master = panel.getByTestId("notify-toggle-enabled");
  const before = await master.getAttribute("aria-checked");
  await page.keyboard.press("Space");
  await expect(master).not.toHaveAttribute("aria-checked", before!, { timeout: UI_MS });
  await page.keyboard.press("Space");
  await expect(master).toHaveAttribute("aria-checked", before!, { timeout: UI_MS });

  // Tab on to the "When" select: Enter opens it, Escape closes it and Settings stays.
  const when = panel.getByTestId("notify-when");
  for (let i = 0; i < 20 && (await focusedTestId(page)) !== "notify-when"; i++) await page.keyboard.press("Tab");
  await expect(when).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(when).toBeFocused();

  // Appearance: the theme cards are one radio group; the arrows move the choice and focus.
  await tab("appearance").click();
  const checked = panel.locator('[data-testid^="theme-option-"][aria-checked="true"]');
  const first = await checked.getAttribute("data-theme-id");
  await checked.focus();
  await page.keyboard.press("ArrowRight");
  await expect(checked).not.toHaveAttribute("data-theme-id", first!);
  await expect(checked).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(checked).toHaveAttribute("data-theme-id", first!);
  await page.screenshot({ path: join(SHOTS, "keyboard.png") });

  await closeSettings(page);
});

test("ui4-settings-primitives", async () => {
  test.setTimeout(120_000);
  const page = await launch();
  const panel = await openSettings(page);
  const counts: Record<string, { rows: number; switches: number }> = {};
  for (const [id] of TABS) {
    await panel.locator(`[data-testid="settings-tab"][data-tab="${id}"]`).click();
    await expect(panel).toHaveAttribute("data-tab", id);
    // Every on/off is the shared Switch (`data-slot="switch"`).
    const switches = panel.locator('[role="switch"]');
    await expect(switches).toHaveCount(await panel.locator('[role="switch"][data-slot="switch"]').count());
    // Every row is a SettingRow at least 52 px tall (min-h-13), so rows line up across tabs.
    const heights = await panel.locator('[data-slot="setting-row"]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    for (const h of heights) expect(h, `${id}: a row under 52 px`).toBeGreaterThanOrEqual(52);
    // A section is a titled group (`Section`), never a hand-made box.
    for (const section of await panel.locator('section[data-slot="section"]').all()) {
      await expect(section.locator('[data-slot="section-header"] h3')).toHaveCount(1);
    }
    counts[id] = { rows: heights.length, switches: await switches.count() };
    await page.screenshot({ path: join(SHOTS, `${id}.png`) });
  }
  // The tabs this run can fill have rows (the others need a host or a project).
  for (const id of ["general", "chat", "voice", "sandbox", "device", "browser", "computer", "sessionSearch"] as const) expect(counts[id]!.rows, id).toBeGreaterThan(0);
  await closeSettings(page);
});

/** The colour of `el`'s text and of the nearest ancestor with a fill, as RGB (a canvas resolves `color-mix`). */
const textOnFill = (el: Locator) =>
  el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    const rgb = (color: string): [number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!];
    };
    let fill: Element | null = node;
    while (fill !== null && getComputedStyle(fill).backgroundColor.replace(/\s/g, "") === "rgba(0,0,0,0)") fill = fill.parentElement;
    return { fg: rgb(getComputedStyle(node).color), bg: rgb(fill === null ? "white" : getComputedStyle(fill).backgroundColor) };
  });

const contrast = (a: readonly number[], b: readonly number[]): number => {
  const lum = (c: readonly number[]) => {
    const [r, g, b2] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b2!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

test("ui4-settings-every-theme", async () => {
  test.setTimeout(180_000);
  const page = await launch();
  const panel = await openSettings(page);
  // `has` is matched inside each row, so the inner locator starts from the page, not the panel.
  const row = panel.locator('[data-slot="setting-row"]').filter({ has: page.getByTestId("notify-toggle-enabled") });
  const label = row.locator("label").first();
  const hint = row.locator("span[id$='-hint']").first();
  const worst: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await expect(row).toBeVisible({ timeout: UI_MS });
    const ratios = await Promise.all([label, hint].map(async (el) => {
      const { fg, bg } = await textOnFill(el);
      return contrast(fg, bg);
    }));
    worst[theme.id] = Math.min(...ratios);
    expect(worst[theme.id], `${theme.id}: a row's text on its section`).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: join(SHOTS, `theme-${theme.id}.png`) });
  }
  await closeSettings(page);
});
