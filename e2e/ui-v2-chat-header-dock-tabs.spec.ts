// Chat header and dock tabs v2 match the design
// (the chat header, the dock tabs and their `.dtab` style), in every theme, on the real built app.
//  - chat-header-dock-tabs-v2: in every theme the app ships (DS_THEMES: the design's eleven less
//    dusk, which the app has not added yet) the chat header is 48 px with the
//    sidebar-line hairline and the thread title as a 14/600 heading; the tab strip (UI v3,
//    ChatSlack.dc.html) is 44 px on the panel's own fill (--bg) with the sidebar-line hairline
//    under it; every tab is a 30 px pill with the 8 px radius on the strip's centre line; an
//    inactive tab is clear, at 400; the shown tab is the --s3-fill-2 wash with no outline, its text
//    at 500 and its close mark; an inactive tab has no close mark until hovered; no tab has a "…";
//    a chat waiting for approval shows the 12 px needs-you glyph; "+" reads "New tab" and the strip
//    ends in "…" (Tab actions), both 26 px. One screenshot of the window per theme.
//    Then the Board tab shown, in every theme: its icon in the text colour, on the same wash.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the fake agent only.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { openBoardIn } from "./helpers/project";
import { closeApp, createThread, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("ui-v2-chat-header-dock-tabs");
const tr = newTracker();
const TURN_MS = 30_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const row = (page: Page, threadId: string): Locator => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const panelOf = (page: Page, threadId: string): Locator => page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
const tabOf = (page: Page, threadId: string): Locator => page.locator(`[data-testid="dock-tab"][data-thread-id="${threadId}"]`);
const hostOf = (page: Page, threadId: string): Locator => page.locator(".dv-tab", { has: tabOf(page, threadId) });

/** Waits for the tabs' colour transitions (--motion-fast) to finish after a theme change. */
const settled = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );

/** What the header and the strip draw in the current theme, read from the rendered elements. */
const measure = (page: Page, shownId: string, waitingId: string) =>
  page.evaluate(
    ({ shownId, waitingId }) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      const rgba = (color: string): string => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].join(",");
      };
      const token = (name: string): string => {
        const probe = document.createElement("span");
        probe.style.color = `var(${name})`;
        document.body.append(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return rgba(c);
      };
      const panel = document.querySelector(`[data-testid="chat-panel"][data-thread-id="${shownId}"]`)!;
      const header = panel.querySelector<HTMLElement>('[data-testid="chat-header"]')!;
      const h = getComputedStyle(header);
      const title = getComputedStyle(header.querySelector('[data-testid="chat-title"]')!);
      const tab = (id: string) => document.querySelector(`[data-testid="dock-tab"][data-thread-id="${id}"]`)!;
      const host = (id: string) => tab(id).closest<HTMLElement>(".dv-tab")!;
      const shownHost = getComputedStyle(host(shownId));
      const stripEl = host(shownId).closest<HTMLElement>(".dv-tabs-and-actions-container")!;
      const strip = getComputedStyle(stripEl);
      const stripBox = stripEl.getBoundingClientRect();
      const shownBox = host(shownId).getBoundingClientRect();
      const idleBox = host(waitingId).getBoundingClientRect();
      const glyph = tab(waitingId).querySelector<HTMLElement>('[data-testid="dock-tab-status"]');
      const plus = document.querySelector<HTMLElement>('[data-testid="dock-new-chat"]')!;
      const more = document.querySelector<HTMLElement>('[data-testid="dock-tab-actions"]')!;
      return {
        headerHeight: Math.round(header.getBoundingClientRect().height),
        headerLine: h.borderBottomWidth,
        headerLineColor: rgba(h.borderBottomColor),
        sidebarLine: token("--sidebar-line"),
        headerPad: [h.paddingLeft, h.paddingRight, h.columnGap],
        titleFont: [title.fontSize, title.fontWeight],
        stripBg: rgba(strip.backgroundColor),
        pageBg: token("--bg"),
        panelBg: rgba(getComputedStyle(panel).backgroundColor),
        stripBorder: strip.borderBottomWidth,
        stripBorderColor: rgba(strip.borderBottomColor),
        stripHeight: Math.round(stripBox.height),
        stripPad: [strip.paddingLeft, strip.paddingRight],
        tabHeight: Math.round(idleBox.height),
        tabRadius: getComputedStyle(host(waitingId)).borderTopLeftRadius,
        // Centred on the strip less its hairline: as far from the strip's top as from the hairline.
        idleCentred: Math.abs(idleBox.top - stripBox.top - (stripBox.bottom - 1 - idleBox.bottom)) <= 1,
        shownHeight: Math.round(shownBox.height),
        shownRadius: [shownHost.borderTopLeftRadius, shownHost.borderTopRightRadius, shownHost.borderBottomLeftRadius, shownHost.borderBottomRightRadius],
        shownBg: rgba(shownHost.backgroundColor),
        fill2: token("--s3-fill-2"),
        idleBg: rgba(getComputedStyle(host(waitingId)).backgroundColor),
        clear: rgba("transparent"),
        shownEdge: shownHost.boxShadow,
        weights: [getComputedStyle(tab(shownId)).fontWeight, getComputedStyle(tab(waitingId)).fontWeight],
        glyph: glyph === null ? null : { status: glyph.dataset.statusGlyph, size: Math.round(glyph.getBoundingClientRect().width) },
        plus: { label: plus.getAttribute("aria-label"), size: Math.round(plus.getBoundingClientRect().width) },
        more: { label: more.getAttribute("aria-label"), size: Math.round(more.getBoundingClientRect().width), right: Math.round(stripBox.right - more.getBoundingClientRect().right) },
        // The tab's own content carries the insets: 10 left and 4 right (around the close mark) on the shown tab; 10 and 12 on an idle inactive one.
        shownInsets: [getComputedStyle(tab(shownId)).paddingLeft, getComputedStyle(tab(shownId)).paddingRight],
        idleInsets: [getComputedStyle(tab(waitingId)).paddingLeft, getComputedStyle(tab(waitingId)).paddingRight],
        tabMaxWidth: getComputedStyle(tab(shownId)).maxWidth,
      };
    },
    { shownId, waitingId },
  );

test("chat-header-dock-tabs-v2", async () => {
  test.setTimeout(180_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });

  // A chat waiting for approval (its tab shows the needs-you glyph), then a second one shown.
  const waiting = await createThread(page, seed.projectIds.comet!, "Header v2 waiting chat", { permissionMode: "ask" });
  await expect(row(page, waiting.id)).toBeVisible({ timeout: UI_MS });
  await row(page, waiting.id).click();
  await expect(panelOf(page, waiting.id).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await panelOf(page, waiting.id).getByTestId("composer-input").fill("ask approval demo");
  await panelOf(page, waiting.id).getByTestId("composer-send").click();
  await expect(row(page, waiting.id)).toHaveAttribute("data-status", "awaiting-approval", { timeout: TURN_MS });
  try {
    const shown = await createThread(page, seed.projectIds.comet!, "Header v2 shown chat");
    await expect(row(page, shown.id)).toBeVisible({ timeout: UI_MS });
    await row(page, shown.id).click();
    const header = panelOf(page, shown.id).getByTestId("chat-header");
    await expect(header.getByTestId("chat-title")).toHaveText("Header v2 shown chat", { timeout: UI_MS });
    await expect(tabOf(page, shown.id)).toHaveAttribute("data-active", "true");
    // The design leaves the agent, the model and the account to the composer.
    await expect(header.getByTestId("chat-agent")).toHaveCount(0);
    await expect(header.getByTestId("account-chip")).toHaveCount(0);
    await expect(page.getByTestId("dock-tab-more")).toHaveCount(0);

    const perTheme: Record<string, unknown> = {};
    for (const theme of DS_THEMES) {
      await applyTheme(page, theme);
      // Tabs ease their colours over --motion-fast: measure once the theme's transitions are done.
      await settled(page);
      // Close marks: the shown tab's, and an inactive tab's only while it is hovered.
      await page.mouse.move(0, 0);
      await expect(tabOf(page, shown.id).getByTestId("dock-tab-close"), theme.id).toBeVisible();
      await expect(tabOf(page, waiting.id).getByTestId("dock-tab-close"), theme.id).toBeHidden();
      await screenshot(page, "chat-header-dock-tabs-v2", theme.id);
      const m = await measure(page, shown.id, waiting.id);
      expect(m.headerHeight, `${theme.id}: header height`).toBe(48);
      expect(m.headerLine, `${theme.id}: header hairline`).toBe("1px");
      expect(m.headerLineColor, `${theme.id}: the hairline is the sidebar line`).toBe(m.sidebarLine);
      // UI v3 (P2, ChatSlack): 20/14 insets, a 10 px gap, the title 16 px bold.
      expect(m.headerPad, `${theme.id}: header insets and gap`).toEqual(["20px", "14px", "10px"]);
      expect(m.titleFont, `${theme.id}: the title is 16/700`).toEqual(["16px", "700"]);
      expect(m.stripBg, `${theme.id}: the strip is on the page`).toBe(m.pageBg);
      expect(m.stripBg, `${theme.id}: the strip is the panel's own fill`).toBe(m.panelBg);
      expect(m.stripBorder, `${theme.id}: a hairline under the strip`).toBe("1px");
      expect(m.stripBorderColor, `${theme.id}: the strip's hairline is the sidebar line`).toBe(m.sidebarLine);
      expect(m.stripHeight, `${theme.id}: strip height`).toBe(44);
      expect(m.stripPad, `${theme.id}: strip insets`).toEqual(["10px", "10px"]);
      expect(m.tabHeight, `${theme.id}: inactive tab height`).toBe(30);
      expect(m.tabRadius, `${theme.id}: inactive tab radius`).toBe("8px");
      expect(m.idleCentred, `${theme.id}: inactive tab on the strip's centre line`).toBe(true);
      expect(m.idleBg, `${theme.id}: an inactive tab is clear`).toBe(m.clear);
      expect(m.shownHeight, `${theme.id}: the shown tab is a pill as tall as the others`).toBe(30);
      expect(m.shownRadius, `${theme.id}: the shown pill's 8 px corners`).toEqual(["8px", "8px", "8px", "8px"]);
      expect(m.shownBg, `${theme.id}: the shown tab is the --s3-fill-2 wash`).toBe(m.fill2);
      expect(m.shownEdge, `${theme.id}: no outline on the shown tab`).toBe("none");
      expect(m.weights, `${theme.id}: shown 500, inactive 400`).toEqual(["500", "400"]);
      expect(m.glyph, `${theme.id}: needs-you glyph`).toEqual({ status: "needs-you", size: 12 });
      expect(m.plus, `${theme.id}: the "+"`).toEqual({ label: "New tab", size: 26 });
      expect(m.more, `${theme.id}: the "…" ends the strip`).toEqual({ label: "Tab actions", size: 26, right: 10 });
      expect(m.shownInsets, `${theme.id}: shown tab insets`).toEqual(["10px", "4px"]);
      expect(m.idleInsets, `${theme.id}: inactive tab insets`).toEqual(["10px", "12px"]);
      expect(m.tabMaxWidth, `${theme.id}: tab max width`).toBe("220px");
      await hostOf(page, waiting.id).hover();
      await expect(tabOf(page, waiting.id).getByTestId("dock-tab-close"), theme.id).toBeVisible();
      // Hovered, the inactive tab narrows its right inset to the shown tab's 4 px around the close mark.
      await expect
        .poll(() => tabOf(page, waiting.id).evaluate((el) => getComputedStyle(el).paddingRight), { message: `${theme.id}: hovered tab inset` })
        .toBe("4px");
      perTheme[theme.id] = m;
    }
    evidence("chat-header-dock-tabs-v2", { themes: DS_THEMES.length, perTheme });

    // The "…" opens the group's menu: a click opens it, a second click closes it; from the keyboard
    // it starts on the first item and Escape gives focus back to the "…".
    const more = page.getByTestId("dock-tab-actions").first();
    const groupMenu = page.getByTestId("group-menu");
    await more.click();
    await expect(groupMenu).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await more.click();
    await expect(groupMenu).toHaveCount(0);
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(groupMenu.getByTestId("group-menu-new-chat")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(groupMenu).toHaveCount(0);
    await expect(more).toBeFocused();

    // The Board tab shown: its icon in the text colour, on the same wash; the chat tab goes quiet.
    await openBoardIn(page, seed.projectIds.comet!);
    const boardTab = page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${seed.projectIds.comet!}"]`);
    await expect(boardTab).toHaveAttribute("data-shown", "true", { timeout: UI_MS });
    const boardPerTheme: Record<string, unknown> = {};
    for (const theme of DS_THEMES) {
      await applyTheme(page, theme);
      await settled(page);
      await page.mouse.move(0, 0);
      await screenshot(page, "dock-tabs-board-shown", theme.id);
      const b = await boardTab.evaluate((el) => {
        const probe = document.createElement("span");
        const resolve = (name: string): string => {
          probe.style.color = `var(${name})`;
          document.body.append(probe);
          const c = getComputedStyle(probe).color;
          probe.remove();
          return c;
        };
        const host = el.closest<HTMLElement>(".dv-tab")!;
        const icon = el.querySelector<HTMLElement>('[data-testid="dock-tab-icon"]')!;
        return {
          icon: getComputedStyle(icon).color,
          text: resolve("--text"),
          weight: getComputedStyle(el).fontWeight,
          bg: getComputedStyle(host).backgroundColor,
          fill: resolve("--s3-fill-2"),
          shadow: getComputedStyle(host).boxShadow,
        };
      });
      expect(b.icon, `${theme.id}: the shown tab's icon is in the text colour`).toBe(b.text);
      expect(b.weight, `${theme.id}: board tab at 500`).toBe("500");
      expect(b.bg, `${theme.id}: board tab on the --s3-fill-2 wash`).toBe(b.fill);
      expect(b.shadow, `${theme.id}: board tab with no outline`).toBe("none");
      await expect(tabOf(page, shown.id), theme.id).toHaveAttribute("data-shown", "false");
      boardPerTheme[theme.id] = b;
    }
    evidence("dock-tabs-board-shown", { themes: DS_THEMES.length, boardPerTheme });
  } finally {
    await rawRpc(page, "InterruptTurn", { threadId: waiting.id }).catch(() => undefined);
  }
});
