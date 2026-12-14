// UI 9: illustrations where they help (docs/superpowers/specs/2026-12-08-design-system.md, "Added by
// UI 9"), on the real built app. Onboarding's steps are covered per theme by
// sign-in-3-onboarding.spec.ts ("onboarding-every-theme": a PNG per step and theme).
//  - ui-9-board-empty: a board with no card says so once, in Backlog: the empty-board
//    illustration, a title, one line and a real "New card" button that opens Backlog's new-card
//    form; the other columns stay text-only. At the window's minimum size the illustration fits its
//    column (no overflow, nothing pushed out). Switching to a light theme moves nothing; a PNG of
//    it. The first card takes it away.
//  - ui-9-empty-states: no project and no chat (a fresh home): the no-chats illustration
//    above "What should we build?", a line and the "Add a project" button, the composer still under
//    it; at the minimum window size nothing overlaps and switching to a light theme moves nothing.
//    Spotlight with no results shows the no-results illustration; Settings → Machines with only
//    this Mac shows the machines illustration and an "Add a machine" button that opens the dialog.
//    A PNG of each in a dark and a light theme.
//  That no theme moves the layout (each one only swaps colour tokens; `dark:` only recolours) is
//  checked for every theme of THEMES by apps/web/src/design/theme-gallery.test.tsx (vitest).
//
// How this can fail (written before the code):
// - the illustration shows in every empty column, or flashes in Backlog before the board loads;
// - "New card" is a link-looking span, or opens nothing;
// - the illustration pushes the composer or a column's body off a small window;
// - a theme switch changes the empty screen's layout (a font or size bound to the theme).
//
// Safety: scratch homes only, hidden windows, no agent turn.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { column, rpcCard } from "./helpers/board";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10, setContentSize } from "./helpers/phase10";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS, WINDOW_MIN } from "./helpers/phase13";
import { openSettings } from "./helpers/phase9";
import { openSpotlight, typeQuery } from "./helpers/spotlight";

const tr10 = newTracker();
/** The light theme a scheme switch goes to (the default, graphite, is dark). */
const LIGHT = DS_THEMES.find((t) => t.id === "daylight")!;
const tr13 = newP13Tracker();

// Parallel: each test launches its own app through its tracker; the afterEach disposes it.
test.describe.configure({ mode: "parallel" });
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr10.apps.at(-1) ?? tr13.apps.at(-1);
  if (last && info.status !== "passed") await p10.screenshot(last.page, info.title, "failure").catch(() => undefined);
  p10.record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr10);
  await disposeP13(tr13);
});
test.afterAll(() => {
  p10.writeReport();
  p13.writeReport();
});

const boxOf = async (el: Locator, what: string) => {
  const b = await el.boundingBox();
  if (b === null) throw new Error(`${what} has no box`);
  return b;
};

/** `inner` lies inside `outer` (1 px slack for subpixel rounding). */
const expectInside = (inner: { x: number; y: number; width: number; height: number }, outer: typeof inner, what: string) => {
  expect(inner.x, `${what}: left`).toBeGreaterThanOrEqual(outer.x - 1);
  expect(inner.y, `${what}: top`).toBeGreaterThanOrEqual(outer.y - 1);
  expect(inner.x + inner.width, `${what}: right`).toBeLessThanOrEqual(outer.x + outer.width + 1);
  expect(inner.y + inner.height, `${what}: bottom`).toBeLessThanOrEqual(outer.y + outer.height + 1);
};

/** An illustration is drawn, decorative, at the given size (px). */
const expectIllustration = async (svg: Locator, name: string, size: readonly [number, number]) => {
  await expect(svg).toBeVisible({ timeout: UI_MS });
  await expect(svg).toHaveAttribute("data-illustration", name);
  await expect(svg).toHaveAttribute("aria-hidden", "true");
  const b = await boxOf(svg, name);
  expect([Math.round(b.width), Math.round(b.height)], `${name} size`).toEqual([...size]);
};

/** Where every element of `testIds` is, rounded: the same before and after a theme switch. */
const layoutOf = (page: Page, testIds: readonly string[]) =>
  page.evaluate(
    (ids) =>
      ids.map((id) => {
        const r = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
        return r === undefined ? `${id}:none` : `${id}:${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`;
      }),
    testIds,
  );

test("ui-9-board-empty", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr13);
  const page = e.page;
  const backlog = column(page, "backlog");
  const empty = backlog.getByTestId("board-empty");
  await expect(empty).toBeVisible({ timeout: UI_MS });
  await expectIllustration(empty.locator('svg[data-slot="illustration"]'), "emptyBoard", [96, 72]);
  await expect(empty).toContainText("No cards yet");
  // Only Backlog: every other column keeps its quiet text.
  await expect(page.getByTestId("board-empty")).toHaveCount(1);
  await expect(column(page, "in_progress").getByTestId("board-column-empty")).toBeVisible();
  await expect(page.locator('[data-testid="board-column"] svg[data-slot="illustration"]')).toHaveCount(1);

  // A real button that opens Backlog's new-card form.
  const action = empty.getByTestId("board-empty-new-card");
  await expect(action).toHaveRole("button");
  await action.click();
  await expect(backlog.getByTestId("new-card-input")).toBeFocused({ timeout: UI_MS });
  await page.keyboard.press("Escape");

  // The minimum window: the illustration and its button stay inside Backlog's body.
  await setContentSize(e.launched.app, page, WINDOW_MIN.width, WINDOW_MIN.height);
  const body = await boxOf(backlog.getByTestId("board-column-body"), "backlog body");
  expectInside(await boxOf(empty.locator('svg[data-slot="illustration"]'), "illustration"), body, "illustration in Backlog");
  expectInside(await boxOf(action, "New card"), body, "New card in Backlog");
  const overflow = await backlog.getByTestId("board-column-body").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow, "no sideways overflow in Backlog").toBeLessThanOrEqual(1);

  const before = await layoutOf(page, ["board-empty", "board-empty-new-card"]);
  // One scheme switch on the real app (dark to light); every theme is the vitest component test's.
  await applyTheme(page, LIGHT);
  expect(await layoutOf(page, ["board-empty", "board-empty-new-card"]), `${LIGHT.id}: no layout shift`).toEqual(before);
  await p13.screenshot(page, "ui-9-board-empty", LIGHT.id);

  // The first card takes the empty board away.
  await rpcCard(page, e.projectId, "first card", { column: "todo" });
  await expect(page.getByTestId("board-empty")).toHaveCount(0, { timeout: UI_MS });
  await expect(backlog.getByTestId("board-column-empty")).toHaveText("No cards");
});

test("ui-9-empty-states", async () => {
  test.setTimeout(240_000);
  const { page, app } = await launchTracked(tr10, homeOf(tr10));

  // No project, no chat: Home v2's glass Aftermath tile, the question, a line and the button.
  const thread = page.getByTestId("empty-thread");
  await expect(thread).toBeVisible({ timeout: UI_MS });
  await expect(thread.getByTestId("empty-thread-illustration").locator("svg")).toBeVisible();
  // Nothing runs and no session waits in a fresh home: no status pill, no recent cards.
  await expect(thread.getByTestId("home-status")).toHaveCount(0);
  await expect(thread.getByTestId("home-recent")).toHaveCount(0);
  const action = thread.getByTestId("empty-thread-action");
  await expect(action).toHaveRole("button");
  await expect(action).toHaveText("Add a project");
  // The shared composer with no project: nothing to write into yet, and the send says why.
  await expect(thread.getByTestId("composer-input")).toBeDisabled();
  await expect(thread.getByTestId("attach-button")).toBeDisabled();
  await expect(thread.getByTestId("composer-send")).toBeDisabled();
  const blocked = thread.getByTestId("composer-send-blocked");
  await expect(blocked).toHaveAttribute("aria-label", "Add a project to start");
  // Hovering the greyed-out send shows the reason on screen.
  await blocked.hover();
  const hint = page.getByRole("tooltip").filter({ hasText: "Add a project to start" });
  await expect(hint.first()).toBeVisible({ timeout: UI_MS });
  // The pointer leaves and Escape dismisses it, so the hint never sits over the layout measured below.
  await thread.getByTestId("empty-thread-illustration").hover();
  await page.keyboard.press("Escape");
  await expect(hint).toHaveCount(0, { timeout: UI_MS });
  await expect(thread.getByTestId("composer-project")).toHaveCount(0);

  // The minimum window: illustration, heading and button above the composer, none overlapping.
  await setContentSize(app, page, WINDOW_MIN.width, WINDOW_MIN.height);
  const ids = ["empty-thread-illustration", "empty-thread-action", "composer"];
  const art = await boxOf(thread.getByTestId("empty-thread-illustration"), "illustration");
  const button = await boxOf(action, "action");
  const composer = await boxOf(thread.getByTestId("composer"), "composer");
  const frame = await boxOf(thread, "empty thread");
  expect(art.y + art.height, "illustration above the button").toBeLessThanOrEqual(button.y);
  expect(button.y + button.height, "button above the composer").toBeLessThanOrEqual(composer.y);
  expectInside(art, frame, "illustration in the window");
  expectInside(composer, frame, "composer in the window");
  const before = await layoutOf(page, ids);
  await p10.screenshot(page, "ui-9-empty-states", `no-chats-${DS_THEMES[0].id}`);
  // One scheme switch on the real app (dark to light); every theme is the vitest component test's.
  await applyTheme(page, LIGHT);
  expect(await layoutOf(page, ids), `${LIGHT.id}: no layout shift`).toEqual(before);
  await p10.screenshot(page, "ui-9-empty-states", `no-chats-${LIGHT.id}`);

  // Spotlight with nothing found.
  await openSpotlight(page);
  await typeQuery(page, "zz no such thing qq");
  await expect(page.getByTestId("spotlight-empty")).toBeVisible({ timeout: UI_MS });
  await expectIllustration(page.getByTestId("spotlight-empty-illustration"), "noResults", [96, 72]);
  for (const theme of [DS_THEMES[0], DS_THEMES[7]]) {
    await applyTheme(page, theme);
    await p10.screenshot(page, "ui-9-empty-states", `no-results-${theme.id}`);
  }
  await page.keyboard.press("Escape");

  // Machines with only this Mac: the machines illustration and a real "Add a machine".
  const settings = await openSettings(page, "machines");
  const machines = settings.getByTestId("machines-empty");
  await expect(machines).toBeVisible({ timeout: UI_MS });
  await expectIllustration(machines.locator('svg[data-slot="illustration"]'), "machines", [96, 72]);
  for (const theme of [DS_THEMES[0], DS_THEMES[7]]) {
    await applyTheme(page, theme);
    await p10.screenshot(page, "ui-9-empty-states", `machines-${theme.id}`);
  }
  await machines.getByTestId("machines-empty-add").click();
  await expect(page.getByTestId("add-device-dialog")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("add-device-close").click();
});
