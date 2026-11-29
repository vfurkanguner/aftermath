import { expect, type Locator, type Page } from "@playwright/test";
import { p10RendererDiag, TURN_RAIL_PITCH_PX, TURN_RAIL_DASH_CENTER_PX, TURN_RAIL_DASH_X_PX, TURN_RAIL_HOVER_OPEN_MS, UI_MS, type P10RendererCounters } from "./phase10";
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

export type TickFact = { turnId: string; index: number; active: boolean; bookmarked: boolean; width: number; height: number; colour: string; label: string; current: boolean };

/** Every tick's facts, in DOM order. Width/colour come from the visible bar (the tick or its first child). */
export function tickFacts(scope: Page | Locator): Promise<TickFact[]> {
  return ticks(scope).evaluateAll((els) =>
    els.map((el) => {
      const truthy = (v: string | null) => v !== null && v !== "false";
      const bar = (el.firstElementChild as HTMLElement | null) ?? (el as HTMLElement);
      const r = bar.getBoundingClientRect();
      const style = getComputedStyle(bar);
      const colour = style.backgroundColor !== "rgba(0, 0, 0, 0)" ? style.backgroundColor : style.color;
      return {
        turnId: el.getAttribute("data-turn-id") ?? "",
        index: Number(el.getAttribute("data-index") ?? -1),
        active: truthy(el.getAttribute("data-active")),
        bookmarked: truthy(el.getAttribute("data-bookmarked")),
        width: r.width,
        height: r.height,
        colour,
        label: el.getAttribute("aria-label") ?? (el.textContent ?? "").trim(),
        current: el.hasAttribute("aria-current") && el.getAttribute("aria-current") !== "false",
      };
    }),
  );
}

/** The rail's turn count (P10-R23: only the ticks near its view are mounted; the rail says how many turns it has). */
export async function railTurnCount(scope: Locator): Promise<number> {
  return Number((await rail(scope).getAttribute("data-turn-count")) ?? -1);
}

/**
 * Scrolls the rail's own box so tick `index` is in its view (as the owner's wheel would), and
 * waits for that tick to be mounted (P10-R23). Returns its locator.
 */
export async function scrollRailTo(scope: Locator, index: number): Promise<Locator> {
  const tick = rail(scope).locator(`[data-testid="turn-rail-tick"][data-index="${index}"]`);
  // Re-applied until it holds: a thread still settling at its end moves the active tick, and the
  // rail follows the active tick (keepInView), as it should.
  await expect
    .poll(
      () =>
        rail(scope).evaluate((nav, { i, pitch }) => {
          const target = Math.max(0, Math.min(nav.scrollHeight - nav.clientHeight, i * pitch - nav.clientHeight / 2));
          if (Math.abs(nav.scrollTop - target) > pitch) nav.scrollTop = target;
          return Math.abs(nav.scrollTop - target) <= pitch && nav.querySelector(`[data-testid="turn-rail-tick"][data-index="${i}"]`) !== null;
        }, { i: index, pitch: TURN_RAIL_PITCH_PX }),
      { timeout: UI_MS },
    )
    .toBe(true);
  return tick;
}

/**
 * The index of the single active tick; -1 while none is mounted (P10-R23: between an active
 * change and the rail scrolling its tick into view), so `expect.poll` keeps polling. Fails when
 * more than one is active.
 */
export async function activeIndex(scope: Page | Locator): Promise<number> {
  const facts = await tickFacts(scope);
  const active = facts.flatMap((f) => (f.active ? [f.index] : []));
  expect(active.length, "at most one active tick").toBeLessThanOrEqual(1);
  return active[0] ?? -1;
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

export type WindowProbe = { frames: number; railFrames: number; maxMissing: number; missingFrames: number; firstFrameIndices: number[] };

/**
 * Review I1: a per-frame probe of the rail in `panelSelector`. On every animation frame where the
 * rail exists it counts the ticks inside the rail's visible box that are NOT mounted (the window
 * must never lag the scroll position by a frame), and it keeps the mounted indices of the first
 * frame the rail appears in. Start before the open or jump, stop after it settles.
 */
export async function startWindowProbe(page: Page, panelSelector: string): Promise<void> {
  await page.evaluate(
    ({ sel, pitch }) => {
      const w = window as unknown as { __amWin?: { stop: boolean; probe: WindowProbe } };
      type WindowProbe = { frames: number; railFrames: number; maxMissing: number; missingFrames: number; firstFrameIndices: number[] };
      const probe: WindowProbe = { frames: 0, railFrames: 0, maxMissing: 0, missingFrames: 0, firstFrameIndices: [] };
      const state = { stop: false, probe };
      w.__amWin = state;
      const frame = (): void => {
        if (state.stop) return;
        probe.frames++;
        const nav = document.querySelector<HTMLElement>(`${sel} [data-testid="turn-rail"]`);
        if (nav !== null && nav.clientHeight > 0) {
          const count = Number(nav.getAttribute("data-turn-count") ?? 0);
          const mounted = new Set(Array.from(nav.querySelectorAll('[data-testid="turn-rail-tick"]')).map((t) => Number(t.getAttribute("data-index"))));
          if (probe.railFrames === 0) probe.firstFrameIndices = [...mounted].sort((a, b) => a - b);
          probe.railFrames++;
          const first = Math.floor(nav.scrollTop / pitch);
          const last = Math.min(count - 1, Math.floor((nav.scrollTop + nav.clientHeight - 1) / pitch));
          let missing = 0;
          for (let i = first; i <= last; i++) if (!mounted.has(i)) missing++;
          if (missing > 0) probe.missingFrames++;
          probe.maxMissing = Math.max(probe.maxMissing, missing);
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    },
    { sel: panelSelector, pitch: TURN_RAIL_PITCH_PX },
  );
}

export async function stopWindowProbe(page: Page): Promise<WindowProbe> {
  return page.evaluate(() => {
    const w = window as unknown as { __amWin?: { stop: boolean; probe: WindowProbe } };
    type WindowProbe = { frames: number; railFrames: number; maxMissing: number; missingFrames: number; firstFrameIndices: number[] };
    if (w.__amWin === undefined) throw new Error("no window probe running");
    w.__amWin.stop = true;
    return w.__amWin.probe;
  });
}
