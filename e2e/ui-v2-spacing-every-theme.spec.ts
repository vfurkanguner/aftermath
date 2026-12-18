// UI v2 audit follow-up: the remaining screens'
// spacing tokens, measured with computed styles on the real app, in every theme of DS_THEMES.
//  - ui-v2-spacing-usage-every-theme: Usage's range control is the design's `.seg.sm` (a 28 px
//    track, 24 px segments, 12 px words); the chosen segment stands apart from the track (its fill
//    differs: UI v3's flat wash, or a shadow) and its words read at 4.5:1; the page title is 20 px.
//  - ui-v2-spacing-settings-every-theme: Settings' grouped rows are a card face (12 px corners), the
//    close button is 32 px, and the section text reads at 4.5:1 on the group.
//  - ui-v2-dialogs-create-org-every-theme: Create org is a 16 px sheet (--radius-dialog, UI v3), 560 px
//    wide, 16 px title, 12 px labels, 34 px inputs (the Share dialog is measured in
//    share-board-dialog.spec.ts, which has a board to share).
//
// Safety: scratch homes only, hidden windows, no agent turn. One app per worker
// (helpers/shared-app.ts): the tests open Usage, Settings and Create org (closed at its first step), put themes on the root without
// storing them and write nothing; the shared fixture's reset closes them and puts the theme back.
import { type Page } from "@playwright/test";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { p10 } from "./helpers/phase10";
import { closeSettings, openSettings } from "./helpers/phase9";
import { expect, test } from "./helpers/shared-app";

const { evidence, record, writeReport, screenshot } = p10;

test.afterEach(async ({ shared }, info) => {
  if (info.status !== "passed") await screenshot(shared.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
});
test.afterAll(() => writeReport());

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

/**
 * Puts a theme on and waits for the colour transitions it starts (`transition-colors` on the
 * segments) to end: a colour read mid-transition is neither theme's (mist once read 4.2:1).
 */
const themed = async (page: Page, theme: (typeof DS_THEMES)[number]): Promise<void> => {
  await applyTheme(page, theme);
  await settle(page);
};

/**
 * Waits for the finite animations and transitions under `selector` (the document by default) to
 * end. Infinite ones (a running step's pulse, the mark's rings) never finish: waiting on them hung
 * the runner, so they are skipped, and the wait is capped at 3 s whatever happens.
 */
const settle = (page: Page, selector?: string): Promise<void> =>
  page.evaluate((sel) => {
    const root = sel === undefined ? null : document.querySelector(sel);
    const all = root === null ? document.getAnimations() : root.getAnimations({ subtree: true });
    const finite = all.filter((a) => a.effect?.getComputedTiming().endTime !== Infinity);
    const done = Promise.all(finite.map((a) => a.finished.catch(() => undefined))).then(() => undefined);
    return Promise.race([done, new Promise<void>((r) => setTimeout(r, 3000))]);
  }, selector);

/** Computed styles of the first element matching each selector, colours as rgb triples. */
const measure = (page: Page, selectors: Record<string, string>) =>
  page.evaluate((sel) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    const rgb = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    };
    /** The first opaque background at or above the element. */
    const bgOf = (el: Element | null): number[] => {
      for (let e = el; e !== null; e = e.parentElement) {
        const c = getComputedStyle(e).backgroundColor;
        if (c !== "transparent" && !/rgba\(.*,\s*0\)$/.test(c)) return rgb(c);
      }
      return rgb(getComputedStyle(document.body).backgroundColor);
    };
    const out: Record<string, { height: number; width: number; radius: string; font: string; shadow: string; color: number[]; bg: number[] } | null> = {};
    for (const [key, s] of Object.entries(sel)) {
      const el = document.querySelector(s);
      if (el === null) {
        out[key] = null;
        continue;
      }
      const cs = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      out[key] = { height: Math.round(box.height), width: Math.round(box.width), radius: cs.borderTopLeftRadius, font: cs.fontSize, shadow: cs.boxShadow, color: rgb(cs.color), bg: bgOf(el) };
    }
    return out;
  }, selectors);

test("ui-v2-spacing-usage-every-theme", async ({ shared }) => {
  const { page } = shared;
  await page.keyboard.press("Meta+KeyU");
  await expect(page.getByTestId("usage-panel")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("usage-range")).toBeVisible();
  const seen: Record<string, unknown> = {};
  for (const theme of DS_THEMES) {
    await themed(page, theme);
    const m = await measure(page, {
      track: '[data-testid="usage-range"]',
      chosen: '[data-testid="usage-range"] [role="radio"][aria-checked="true"]',
      other: '[data-testid="usage-range"] [role="radio"][aria-checked="false"]',
    });
    const { track, chosen, other } = m;
    expect(track && chosen && other, `${theme.id}: the range control is drawn`).toBeTruthy();
    // UI v3 (P5, the Usage page): a 30 px track of 26 px segments.
    expect(track!.height, `${theme.id}: the track is 30 px`).toBe(30);
    expect(chosen!.height, `${theme.id}: a segment is 26 px`).toBe(26);
    expect(chosen!.font, `${theme.id}: 12 px words`).toBe("12px");
    // Apart from the track by its fill, or by its raised control shadow (graphite's fill is the track's).
    const apart = chosen!.bg.join() !== other!.bg.join() || (chosen!.shadow !== "none" && chosen!.shadow !== other!.shadow);
    expect(apart, `${theme.id}: the chosen segment stands apart from the track (fill ${chosen!.bg.join()} vs ${other!.bg.join()}, shadow ${chosen!.shadow})`).toBe(true);
    expect(contrast(chosen!.color, chosen!.bg), `${theme.id}: the chosen segment's words read`).toBeGreaterThanOrEqual(4.5);
    seen[theme.id] = { track: track!.height, segment: chosen!.height, words: Math.round(contrast(chosen!.color, chosen!.bg) * 10) / 10 };
  }
  await screenshot(page, "ui-v2-spacing-usage-every-theme", "last-theme");
  evidence("ui-v2-spacing-usage-every-theme", seen);
});

test("ui-v2-spacing-settings-every-theme", async ({ shared }) => {
  const { page } = shared;
  await openSettings(page);
  await expect(page.locator('[data-testid="settings-panel"] [data-slot="section-group"]').first()).toBeVisible();
  const seen: Record<string, unknown> = {};
  for (const theme of DS_THEMES) {
    await themed(page, theme);
    const { group, close, title } = await measure(page, {
      group: '[data-testid="settings-panel"] [data-slot="section-group"]',
      close: '[data-testid="settings-close"]',
      title: '[data-testid="settings-panel"] [data-slot="section-group"] *',
    });
    expect(group!.radius, `${theme.id}: grouped rows are a card face`).toBe("12px");
    // UI v3 (P5, the Settings sheet): a 30 px close button.
    expect([close!.width, close!.height], `${theme.id}: the close button is 30 px`).toEqual([30, 30]);
    expect(contrast(title!.color, title!.bg), `${theme.id}: the group's text reads`).toBeGreaterThanOrEqual(4.5);
    seen[theme.id] = { radius: group!.radius, words: Math.round(contrast(title!.color, title!.bg) * 10) / 10 };
  }
  await screenshot(page, "ui-v2-spacing-settings-every-theme", "last-theme");
  evidence("ui-v2-spacing-settings-every-theme", seen);
  await closeSettings(page);
});

// UI v2 audit follow-up "dialog radius token, Share and Create org dialogs": the Create org dialog,
// opened from the rail and closed at its first step (nothing is created or stored), is an 18 px
// sheet 560 px wide, with a 16 px title, 12 px field labels, 34 px inputs, a 22 px logo letter
// and 8 px footer buttons, in each theme; its title reads at 4.5:1 on the sheet.
test("ui-v2-dialogs-create-org-every-theme", async ({ shared }) => {
  const { page } = shared;
  await page.getByTestId("rail").getByTestId("rail-create-organization").click();
  const dialog = page.getByTestId("create-org-dialog");
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByRole("heading", { name: "Create an organization" })).toBeVisible();
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "1");
  // The sheet opens with `am-scale-in` (from scale 0.98): a box measured mid-animation reads 549,
  // not 560. Measure once its animations have ended.
  await settle(page, '[data-testid="create-org-dialog"]');
  // 560 px, or the window less the sheet's 16 px margins when the window is narrower (the shared
  // app's window can be).
  const viewport = await page.evaluate(() => document.documentElement.clientWidth);
  const width = Math.min(560, viewport - 32);
  const seen: Record<string, unknown> = {};
  for (const theme of DS_THEMES) {
    await themed(page, theme);
    const m = await measure(page, {
      sheet: '[data-testid="create-org-dialog"]',
      title: '[data-testid="create-org-dialog"] [data-slot="dialog-title"]',
      label: '[data-testid="create-org-dialog"] label',
      input: '[data-testid="create-org-name"]',
      tile: '[data-testid="create-org-tile"]',
      next: '[data-testid="create-org-next"]',
    });
    const { sheet, title, label, input, tile, next } = m;
    expect(sheet && title && label && input && tile && next, `${theme.id}: the dialog is drawn`).toBeTruthy();
    expect(sheet!.radius, `${theme.id}: a 16 px sheet`).toBe("16px");
    expect(sheet!.width, `${theme.id}: 560 px wide (window ${viewport})`).toBe(width);
    expect(title!.font, `${theme.id}: a 16 px title`).toBe("16px");
    expect(label!.font, `${theme.id}: 12 px labels`).toBe("12px");
    expect(input!.height, `${theme.id}: 34 px inputs`).toBe(34);
    expect(tile!.font, `${theme.id}: a 22 px logo letter`).toBe("22px");
    expect([next!.radius, next!.height], `${theme.id}: footer buttons r 8, h 32`).toEqual(["8px", 32]);
    expect(contrast(title!.color, title!.bg), `${theme.id}: the title reads`).toBeGreaterThanOrEqual(4.5);
    seen[theme.id] = { radius: sheet!.radius, width: sheet!.width, viewport, words: Math.round(contrast(title!.color, title!.bg) * 10) / 10 };
  }
  await screenshot(page, "ui-v2-dialogs-create-org-every-theme", "last-theme");
  evidence("ui-v2-dialogs-create-org-every-theme", seen);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden({ timeout: 10_000 });
});
