// UI 0: the design foundation, on the real
// built app in a diagnostics run (the gallery, `apps/web/src/design/gallery.tsx`).
//  - ds-primitives-every-theme: every primitive renders in all ten themes, the seven status badges (waiting since UI 8)
//    take seven distinct colours from their tokens, and their text reads (4.5:1) on their fill.
//  - ds-icons-sizes-and-weights (2026-12-10, Lucide → Phosphor): in every theme the `Icon` size row
//    draws 14/16/20 px, centred in its row, regular weight, decorative; EmptyState draws duotone at
//    20 px; toolbar icons stay 16 px and centred; no Lucide markup is left.
//  - ds-keyboard-switch: Space and Enter toggle a Switch; Tab reaches it.
//  - ds-keyboard-segmented: the arrows move and choose in a SegmentedControl (looping), and in Tabs.
//  - ds-keyboard-context-menu: Shift+F10 and the Menu key open the ContextMenu at its trigger; the
//    keyboard open starts on the first item; the arrows and Enter run an item; Escape closes it and
//    gives focus back to the trigger.
//  - shared-reset-leaves-the-app-dirty / shared-reset-next-test-starts-clean (E2E speed 2, in order
//    on one worker): the first leaves the gallery, its context menu, a toggled switch, another theme
//    and reduced motion behind; the second gets the same app process back at its launch state, and
//    the gallery reopens at its defaults.
//
// Safety: scratch homes only, hidden windows, no agent turn.
//
// One app per worker (helpers/shared-app.ts): every test here only reads the diagnostics gallery.
// The gallery's switches, segments and menu keep their state in the page (React state, gone when
// the gallery closes), themes go on the root without being stored, and nothing is written to the
// data dir; the shared fixture's reset closes the gallery and puts the launch theme back.
import { type Page } from "@playwright/test";
import { applyTheme, closeGallery, DS_PRIMITIVES, DS_THEMES, DS_TONES, openGallery } from "./helpers/design-system";
import { p10 } from "./helpers/phase10";
import { expect, teardownRecords, test, type SharedApp } from "./helpers/shared-app";

const { evidence, record, writeReport, screenshot } = p10;

test.afterEach(async ({ shared }, info) => {
  if (info.status !== "passed") await screenshot(shared.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
});
test.afterAll(() => writeReport());

const launchGallery = async (shared: SharedApp): Promise<Page> => {
  await openGallery(shared.page);
  return shared.page;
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

test("ds-primitives-every-theme", async ({ shared }) => {
  const page = await launchGallery(shared);
  const gallery = page.getByTestId("design-gallery");
  const perTheme: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    for (const id of DS_PRIMITIVES) await expect(gallery.getByTestId(id).first(), `${theme.id} ${id}`).toBeVisible();
    const colours = await badgeColours(page);
    expect(new Set(colours.map((c) => c.fg.join(","))).size, `${theme.id}: a distinct colour per status`).toBe(DS_TONES.length);
    for (const c of colours) expect(contrast(c.fg, c.bg), `${theme.id} ${c.tone}`).toBeGreaterThanOrEqual(4.5);
    perTheme[theme.id] = Math.min(...colours.map((c) => contrast(c.fg, c.bg)));
    await screenshot(page, "ds-primitives-every-theme", theme.id);
  }
  evidence("ds-primitives-every-theme", { minStatusContrast: perTheme });
  await closeGallery(page);
});

/** Each matched icon: its name, size, rendered box and where it sits in its row. */
const iconBoxes = (page: Page, svgSelector: string) =>
  page.evaluate((sel) => {
    return [...document.querySelectorAll(sel)].map((svg) => {
      const r = svg.getBoundingClientRect();
      const row = (svg.parentElement as HTMLElement).getBoundingClientRect();
      return {
        name: svg.getAttribute("data-icon"),
        size: svg.getAttribute("data-size"),
        w: r.width,
        h: r.height,
        // Vertical centre against its row's: an icon sits on the text line, not above or below it.
        offset: r.top + r.height / 2 - (row.top + row.height / 2),
        hidden: svg.getAttribute("aria-hidden"),
        duotone: svg.querySelector('path[opacity="0.2"]') !== null,
      };
    });
  }, svgSelector);

test("ds-icons-sizes-and-weights", async ({ shared }) => {
  const page = await launchGallery(shared);
  // The gallery's size row: the same glyph at sm, md and lg.
  const SIZE_ROW = '[data-testid="design-gallery"] svg[data-slot="icon"][data-icon="folderOpen"]';
  await expect(page.locator(SIZE_ROW)).toHaveCount(3);
  const px: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const boxes = await iconBoxes(page, SIZE_ROW);
    // The token scale: sm 14, md 16, lg 20, in every theme.
    expect(boxes.map((b) => [b.size, b.w, b.h]), theme.id).toEqual([
      ["sm", 14, 14],
      ["md", 16, 16],
      ["lg", 20, 20],
    ]);
    for (const b of boxes) {
      expect(Math.abs(b.offset), `${theme.id} ${b.name} ${b.size} centred in its row`).toBeLessThanOrEqual(1);
      expect(b.hidden, `${theme.id} ${b.name} decorative`).toBe("true");
      // Regular weight: no duotone layer.
      expect(b.duotone, `${theme.id} ${b.name} regular`).toBe(false);
    }
    px[theme.id] = boxes.length;
  }
  // EmptyState draws its illustration in duotone (its 20 % layer) at lg (20 px).
  const empty = await iconBoxes(page, '[data-testid="ds-empty"] svg[data-slot="icon"]');
  expect(empty.map((b) => [b.name, b.size, b.w, b.h, b.duotone])).toEqual([["inbox", "lg", 20, 20, true]]);
  await expect(page.getByTestId("ds-empty").locator('svg[data-icon="inbox"] path[opacity="0.2"]')).toHaveCount(1);
  // Toolbar icon buttons: their icons stay md (16 px), centred in the button.
  const toolbar = await iconBoxes(page, '[data-testid="ds-toolbar"] svg[data-slot="icon"]');
  expect(toolbar.length).toBeGreaterThan(0);
  for (const b of toolbar) {
    expect([b.w, b.h], `toolbar ${b.name}`).toEqual([16, 16]);
    expect(Math.abs(b.offset), `toolbar ${b.name} centred`).toBeLessThanOrEqual(1);
  }
  // No Lucide markup is left anywhere in the gallery.
  await expect(page.locator("svg.lucide")).toHaveCount(0);
  evidence("ds-icons-sizes-and-weights", { iconsPerTheme: px, toolbarIcons: toolbar.length });
  await closeGallery(page);
});

test("ds-keyboard-switch", async ({ shared }) => {
  const page = await launchGallery(shared);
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

test("ds-keyboard-segmented", async ({ shared }) => {
  const page = await launchGallery(shared);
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

test("ds-keyboard-context-menu", async ({ shared }) => {
  const page = await launchGallery(shared);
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
  // A keyboard open starts on the first item (not on the menu), whatever the pointer did before.
  const items = menu.getByRole("menuitem");
  await expect(items.nth(0)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(items.nth(0)).toBeFocused();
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

test("ds-keyboard-combobox", async ({ shared }) => {
  const page = await launchGallery(shared);
  const trigger = page.getByTestId("ds-combobox");
  const list = page.getByTestId("ds-combobox-list");
  await expect(trigger).toHaveText("main");
  await trigger.click();
  await expect(list).toBeVisible();
  // The search field takes focus, as a combobox over a listbox; the chosen row starts highlighted.
  const input = list.getByRole("combobox");
  await expect(input).toBeFocused();
  const options = list.getByRole("option");
  await expect(list.locator('[aria-selected="true"]')).toHaveAttribute("data-value", "main");
  await expect(list.locator('[data-checked="true"]')).toHaveAttribute("data-value", "main");
  // Home and End go to the ends (the action row is last); the arrows step.
  await page.keyboard.press("End");
  await expect(list.locator('[aria-selected="true"]')).toHaveText("Fetch remotes");
  await page.keyboard.press("Home");
  await expect(list.locator('[aria-selected="true"]')).toHaveAttribute("data-value", "main");
  await page.keyboard.press("ArrowDown");
  await expect(list.locator('[aria-selected="true"]')).toHaveAttribute("data-value", "fix/login-redirect");
  await screenshot(page, "ds-keyboard-combobox", "open");
  // Typing filters fuzzily and marks the matched letters.
  // (The Create and action rows carry a testid; the branch rows do not.)
  const rows = list.locator('[role="option"]:not([data-testid])');
  await input.fill("lgn");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-value", "fix/login-redirect");
  await expect(rows.first().locator("mark")).toHaveCount(3);
  // A loose (letters-only) match leaves the name most likely new: Create comes first.
  await expect(options.first()).toHaveAttribute("data-testid", "combobox-create");
  await screenshot(page, "ds-keyboard-combobox", "filtered");
  // A real substring puts the match first, so Enter picks it.
  await input.fill("login");
  await expect(rows).toHaveCount(1);
  await expect(list.locator('[aria-selected="true"]')).toHaveAttribute("data-value", "fix/login-redirect");
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(trigger).toHaveText("fix/login-redirect");
  // Nothing matches: the empty state, then a "Create" row for a new name.
  await trigger.click();
  await input.fill("zzzz-spike");
  await expect(list.getByTestId("combobox-create")).toHaveText(/Create branch “zzzz-spike”/u);
  await screenshot(page, "ds-keyboard-combobox", "create");
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveText("zzzz-spike");
  // Escape closes it and focus goes back to the trigger.
  await trigger.click();
  await expect(list).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // Multiple: a pick toggles and the list stays open.
  const multi = page.getByTestId("ds-combobox-multi");
  await expect(multi).toHaveText("bug");
  await multi.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();
  await expect(multi).toHaveText("bug, feature");
  await page.getByRole("option", { name: "bug", exact: true }).click();
  await expect(multi).toHaveText("feature");
  await page.keyboard.press("Escape");
  // Loading: a spinner row, no empty state.
  await page.getByTestId("ds-combobox-loading").click();
  await expect(page.locator('[data-slot="combobox-loading"]')).toBeVisible();
  await expect(page.locator('[data-slot="combobox-empty"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  evidence("ds-keyboard-combobox", { fuzzy: true, homeEnd: true, create: true, multiple: true, loading: true });
});

test("ds-menus-look", async ({ shared }) => {
  const page = await launchGallery(shared);
  await page.getByTestId("ds-dropdown-trigger").click();
  const menu = page.getByTestId("ds-dropdown-menu");
  await expect(menu).toBeVisible();
  // Rows: icon, label, a muted line, a right-side hint or keycaps; a section label; a check on the chosen radio.
  await expect(menu.locator('[data-slot="menu-row-icon"]').first()).toBeVisible();
  await expect(menu.locator('[data-slot="menu-row-description"]')).toHaveText("6 members · 3 projects");
  await expect(menu.locator('[data-slot="menu-shortcut"] kbd')).not.toHaveCount(0);
  await expect(menu.getByRole("menuitemradio", { name: "Board" })).toHaveAttribute("aria-checked", "true");
  const box = await menu.evaluate((el) => {
    const cs = getComputedStyle(el);
    const row = el.querySelector('[data-slot="dropdown-menu-item"]')!;
    return { radius: parseFloat(cs.borderTopLeftRadius), pad: parseFloat(cs.paddingTop), row: row.getBoundingClientRect().height };
  });
  expect(box.radius).toBeGreaterThanOrEqual(12);
  expect(box.pad).toBe(6);
  expect(box.row).toBeGreaterThanOrEqual(32);
  await page.getByRole("menuitem", { name: "Move to" }).hover();
  await expect(page.locator('[data-slot="dropdown-menu-sub-content"]')).toBeVisible();
  await screenshot(page, "ds-menus-look", "dropdown");
  // Escape closes the whole menu, submenu included (a second one would close the gallery).
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await page.getByTestId("ds-select").click();
  await expect(page.getByRole("option", { name: "Sonnet 5.5" })).toBeVisible();
  await screenshot(page, "ds-menus-look", "select");
  await page.keyboard.press("Escape");
  evidence("ds-menus-look", box);
});

// The shared app's reset (helpers/shared-app.ts), two tests in order on one worker: the first leaves
// everything it can open or change behind, the second must find the same app (same process) back
// at its launch state, and the gallery's own state back at its defaults.
test.describe("shared-app-reset", () => {
  test.describe.configure({ mode: "serial" });
  let dirtyPid: number | undefined;
  let dirtyWorker: number | undefined;

  test("shared-reset-leaves-the-app-dirty", async ({ shared }, info) => {
    const page = await launchGallery(shared);
    dirtyPid = shared.app.process().pid;
    dirtyWorker = info.workerIndex;
    const sw = page.getByTestId("ds-switch");
    await sw.focus();
    await page.keyboard.press("Space");
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("ds-segmented").getByRole("radio", { name: "Board" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("ds-segmented-value")).toHaveText("list");
    const other = DS_THEMES.find((t) => t.id !== shared.start.theme && t.scheme !== shared.start.scheme) ?? DS_THEMES.find((t) => t.id !== shared.start.theme)!;
    await applyTheme(page, other);
    await page.emulateMedia({ reducedMotion: shared.start.reduceMotion ? "no-preference" : "reduce" });
    // The context menu stays open over the open gallery.
    await page.getByTestId("ds-context-trigger").focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByTestId("ds-context-menu")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", other.id);
    evidence("shared-reset-leaves-the-app-dirty", { theme: other.id, menuOpen: true, galleryOpen: true });
  });

  test("shared-reset-next-test-starts-clean", async ({ shared }, info) => {
    const { page, start } = shared;
    expect(info.workerIndex, "the pair runs on one worker").toBe(dirtyWorker);
    expect(shared.app.process().pid, "the same app, not a new launch").toBe(dirtyPid);
    // Every shared app closed so far in this run (workers that ended before this one) left no
    // process: test-results/shared-app-teardowns.jsonl. This worker's own close is checked by its
    // teardown, which fails the run when anything is left.
    for (const t of teardownRecords()) expect(t.left, `worker ${t.workerIndex}: no process left after its shared app closed`).toEqual([]);
    // Nothing the test before left is here: no gallery, menu or dialog, the launch theme, scheme,
    // motion and route.
    await expect(page.getByTestId("design-gallery")).toHaveCount(0);
    await expect(page.getByTestId("ds-context-menu")).toHaveCount(0);
    if (start.theme === undefined) await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.+/);
    else await expect(page.locator("html")).toHaveAttribute("data-theme", start.theme);
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(start.reduceMotion);
    expect(page.url()).toBe(start.url);
    // The gallery opens again with its defaults: its state went with it.
    await launchGallery(shared);
    await expect(page.getByTestId("ds-switch")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("ds-segmented-value")).toHaveText("board");
    await expect(page.getByTestId("ds-context-last")).toHaveText("Last action: none");
    evidence("shared-reset-next-test-starts-clean", { samePid: true, sameWorker: true, earlierTeardowns: teardownRecords().length });
    await closeGallery(page);
  });
});
