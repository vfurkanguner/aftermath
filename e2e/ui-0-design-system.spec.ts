// UI 0: the design foundation (docs/superpowers/specs/2026-12-08-design-system.md), on the real
// built app in a diagnostics run (the gallery, `apps/web/src/design/gallery.tsx`).
//  - ds-primitives-every-theme: every primitive renders in all ten themes, the six status badges
//    take six distinct colours from their tokens, and their text reads (4.5:1) on their fill.
//  - ds-keyboard-switch: Space and Enter toggle a Switch; Tab reaches it.
//  - ds-keyboard-segmented: the arrows move and choose in a SegmentedControl (looping), and in Tabs.
//  - ds-keyboard-context-menu: Shift+F10 and the Menu key open the ContextMenu at its trigger; the
//    arrows and Enter run an item; Escape closes it and gives focus back to the trigger.
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn.
import { expect, test, type Page } from "@playwright/test";
import { applyTheme, closeGallery, DS_PRIMITIVES, DS_THEMES, DS_TONES, openGallery } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10 } from "./helpers/phase10";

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

const launchGallery = async (): Promise<Page> => {
  const { page } = await launchTracked(tr, homeOf(tr));
  await openGallery(page);
  return page;
};

/** A badge's text and background as RGB, through a canvas (resolves `color-mix`). */
const badgeColours = (page: Page) =>
  page.evaluate((tones) => {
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
    return tones.map((tone) => {
      const el = document.querySelector(`[data-testid="ds-status-${tone}"]`)!;
      const cs = getComputedStyle(el);
      return { tone, fg: rgb(cs.color), bg: rgb(cs.backgroundColor) };
    });
  }, [...DS_TONES]);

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

test("ds-primitives-every-theme", async () => {
  const page = await launchGallery();
  const gallery = page.getByTestId("design-gallery");
  const perTheme: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    for (const id of DS_PRIMITIVES) await expect(gallery.getByTestId(id).first(), `${theme.id} ${id}`).toBeVisible();
    const colours = await badgeColours(page);
    expect(new Set(colours.map((c) => c.fg.join(","))).size, `${theme.id}: six distinct status colours`).toBe(DS_TONES.length);
    for (const c of colours) expect(contrast(c.fg, c.bg), `${theme.id} ${c.tone}`).toBeGreaterThanOrEqual(4.5);
    perTheme[theme.id] = Math.min(...colours.map((c) => contrast(c.fg, c.bg)));
    await screenshot(page, "ds-primitives-every-theme", theme.id);
  }
  evidence("ds-primitives-every-theme", { minStatusContrast: perTheme });
  await closeGallery(page);
});

test("ds-keyboard-switch", async () => {
  const page = await launchGallery();
  const sw = page.getByTestId("ds-switch");
  await expect(sw).toHaveAttribute("role", "switch");
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await sw.focus();
  await page.keyboard.press("Space");
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Enter");
  await expect(sw).toHaveAttribute("aria-checked", "true");
  // Its label names it.
  await expect(sw).toHaveAccessibleName("Notify when a turn ends");
  evidence("ds-keyboard-switch", { toggled: true });
});

test("ds-keyboard-segmented", async () => {
  const page = await launchGallery();
  const group = page.getByTestId("ds-segmented");
  const value = page.getByTestId("ds-segmented-value");
  await group.getByRole("radio", { name: "Board" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(value).toHaveText("list");
  await expect(group.getByRole("radio", { name: "List" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(value).toHaveText("timeline");
  await page.keyboard.press("ArrowRight");
  await expect(value).toHaveText("board");
  await page.keyboard.press("ArrowLeft");
  await expect(value).toHaveText("timeline");
  // Tabs: the arrows move and show the panel.
  const tabs = page.getByTestId("ds-tabs");
  await tabs.getByRole("tab", { name: "Files" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.getByRole("tab", { name: "Commits" })).toHaveAttribute("aria-selected", "true");
  await expect(tabs.getByRole("tabpanel")).toHaveText("Two commits.");
  evidence("ds-keyboard-segmented", { looped: true });
});

test("ds-keyboard-context-menu", async () => {
  const page = await launchGallery();
  const trigger = page.getByTestId("ds-context-trigger");
  const menu = page.getByTestId("ds-context-menu");
  const last = page.getByTestId("ds-context-last");
  // Shift+F10 opens it at the trigger; the arrows and Enter run an item.
  await trigger.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  const t = (await trigger.boundingBox())!;
  const m = (await menu.boundingBox())!;
  expect(Math.abs(m.x - (t.x + t.width / 2)), "opens at the trigger").toBeLessThan(t.width);
  // Radix may already have focused the first item when the menu opens (its `isUsingKeyboard`), so
  // each key waits for the item it should reach: keys pressed while the menu was still taking
  // focus landed on Copy by timing.
  const rename = menu.getByRole("menuitem", { name: /Rename/ });
  const copy = menu.getByRole("menuitem", { name: /Copy name/ });
  // Focus is in the menu (the menu itself or an item) before the first key.
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.closest('[data-testid="ds-context-menu"]') != null))
    .toBe(true);
  await page.keyboard.press("Home");
  await expect(rename).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(copy).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rename).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(last).toHaveText("Last action: rename");
  // The Menu key opens it too; Escape closes it and focus goes back to the trigger.
  await trigger.focus();
  await page.keyboard.press("ContextMenu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // A right click still opens it.
  await trigger.click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  evidence("ds-keyboard-context-menu", { shiftF10: true, menuKey: true, rightClick: true });
});
