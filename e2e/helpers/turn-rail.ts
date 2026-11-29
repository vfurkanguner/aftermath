import { expect, type Locator, type Page } from "@playwright/test";
import { p10RendererDiag, TURN_RAIL_DASH_CENTER_PX, TURN_RAIL_DASH_X_PX, TURN_RAIL_HOVER_OPEN_MS, UI_MS, type P10RendererCounters } from "./phase10";
import type { Timing } from "./perf";

/*
 * T11's turn rail (spec §11.7): locators, tick facts, the preview, bookmarks and the `turnRail.*`
 * renderer counters (read through phase10.ts's typed reader, plan T5 Step 2b).
 * Testids: `turn-rail`, `turn-rail-tick[data-turn-id][data-active][data-bookmarked]`,
 * `turn-rail-preview[data-state]`, `turn-rail-preview-link`, `turn-rail-preview-text`,
 * `turn-rail-bookmark[aria-pressed]`.
 */

export const rail = (scope: Page | Locator): Locator => scope.getByTestId("turn-rail");
export const ticks = (scope: Page | Locator): Locator => scope.getByTestId("turn-rail-tick");
export const tickOf = (scope: Page | Locator, turnId: string): Locator => scope.locator(`[data-testid="turn-rail-tick"][data-turn-id="${turnId}"]`);
export const activeTicks = (scope: Page | Locator): Locator => scope.locator('[data-testid="turn-rail-tick"][data-active]:not([data-active="false"])');
export const preview = (page: Page): Locator => page.getByTestId("turn-rail-preview");
export const openPreview = (page: Page): Locator => page.locator('[data-testid="turn-rail-preview"][data-state="open"]');
/**
 * Where a pointer hovers or clicks a tick: on its dash (P10-R20). Tick boxes overlap and a later
 * tick paints over everything past the first 10 px of the one before, so the box's centre (where
 * Playwright points by default) belongs to the next tick and the action waits forever.
 */
export const TICK_POINT = { x: TURN_RAIL_DASH_X_PX, y: TURN_RAIL_DASH_CENTER_PX } as const;

export type TickFact = { turnId: string; active: boolean; bookmarked: boolean; width: number; height: number; colour: string; label: string; current: boolean };

/**
 * Every tick's facts, in DOM order. Width/colour come from the visible dash: the tick's `::before`
 * (drawn at the active length and scaled on X), so its rendered width is width × the transform's
 * X scale, as the box would measure.
 */
export function tickFacts(scope: Page | Locator): Promise<TickFact[]> {
  return ticks(scope).evaluateAll((els) =>
    els.map((el) => {
      const truthy = (v: string | null) => v !== null && v !== "false";
      const style = getComputedStyle(el, "::before");
      const m = /^matrix\(([^,]+),/.exec(style.transform);
      const scaleX = m === null ? 1 : Number(m[1]);
      const colour = style.backgroundColor !== "rgba(0, 0, 0, 0)" ? style.backgroundColor : style.color;
      return {
        turnId: el.getAttribute("data-turn-id") ?? "",
        active: truthy(el.getAttribute("data-active")),
        bookmarked: truthy(el.getAttribute("data-bookmarked")),
        width: parseFloat(style.width) * scaleX,
        height: parseFloat(style.height),
        colour,
        label: el.getAttribute("aria-label") ?? (el.textContent ?? "").trim(),
        current: el.hasAttribute("aria-current") && el.getAttribute("aria-current") !== "false",
      };
    }),
  );
}

/** The index of the single active tick (fails unless exactly one is active). */
export async function activeIndex(scope: Page | Locator): Promise<number> {
  const facts = await tickFacts(scope);
  const active = facts.flatMap((f, i) => (f.active ? [i] : []));
  expect(active.length, "exactly one active tick").toBe(1);
  return active[0]!;
}

/** Hovers a tick and waits for the open preview (past `TURN_RAIL_HOVER_OPEN_MS`). */
export async function hoverTick(page: Page, tick: Locator): Promise<Locator> {
  await tick.hover({ position: TICK_POINT });
  const open = openPreview(page);
  await expect(open).toBeVisible({ timeout: UI_MS + TURN_RAIL_HOVER_OPEN_MS });
  return open;
}

/** Moves the pointer far from the rail and waits for the preview to close. */
export async function leaveRail(page: Page): Promise<void> {
  const size = page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
  await page.mouse.move(size.width - 10, size.height - 10);
  await expect(openPreview(page)).toHaveCount(0, { timeout: UI_MS });
}

export type RailCounters = P10RendererCounters["turnRail"];

export async function railCounters(page: Page): Promise<RailCounters> {
  return (await p10RendererDiag(page)).turnRail;
}

/** `turnRail.mountMs` as one number: a `Timing`'s p50, or the plain sample. */
export const mountSample = (m: Timing | number | null): number | null => (m === null ? null : typeof m === "number" ? m : m.p50Ms);

/** The number of samples behind `turnRail.mountMs` (a `Timing`'s count, or 1 for a plain number). */
export const mountCount = (m: Timing | number | null): number => (m === null ? 0 : typeof m === "number" ? 1 : m.count);
