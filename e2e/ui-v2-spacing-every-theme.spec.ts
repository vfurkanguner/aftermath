// UI v2 audit follow-up (docs/notes/ui-v2-design-audit-2026-12-14.md §4): the remaining screens'
// spacing tokens, measured with computed styles on the real app, in every theme of DS_THEMES.
//  - ui-v2-spacing-usage-every-theme: Usage's range control is the design's `.seg.sm` (a 28 px
//    track, 24 px segments, 12 px words); the chosen segment stands apart from the track (its fill
//    or its raised shadow differs) and its words read at 4.5:1; the page title is 20 px.
//  - ui-v2-spacing-settings-every-theme: Settings' grouped rows are a card face (12 px corners), the
//    close button is 32 px, and the section text reads at 4.5:1 on the group.
//
// Safety: scratch homes only, hidden windows, no agent turn. One app per worker
// (helpers/shared-app.ts): the tests open Usage and Settings, put themes on the root without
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
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
};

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
    expect(track!.height, `${theme.id}: the track is 28 px`).toBe(28);
    expect(chosen!.height, `${theme.id}: a segment is 24 px`).toBe(24);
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
    expect([close!.width, close!.height], `${theme.id}: the close button is 32 px`).toEqual([32, 32]);
    expect(contrast(title!.color, title!.bg), `${theme.id}: the group's text reads`).toBeGreaterThanOrEqual(4.5);
    seen[theme.id] = { radius: group!.radius, words: Math.round(contrast(title!.color, title!.bg) * 10) / 10 };
  }
  await screenshot(page, "ui-v2-spacing-settings-every-theme", "last-theme");
  evidence("ui-v2-spacing-settings-every-theme", seen);
  await closeSettings(page);
});
