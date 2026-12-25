// The side panel's "Open" page (owner design, 2026-12-15), on the dev build: the header and the
// search field, the eight tool cards with their ⌘1…⌘8 keys and live status lines, Recently opened,
// search filtering and pinning, then a screenshot in every theme.
//
// How this can fail (written before the code):
// - a card is missing, out of order, or without its key chip;
// - a status line shows a placeholder instead of the chat's state, or no dot while a shell runs;
// - ⌘N does not open its tool, or a recent row does not reopen what it names;
// - typing does not filter the cards, or Escape leaves the filter;
// - pinning a tool does not keep a tab of it in the strip, or takes the column from the page.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeApp, createThread, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { openColumn, setWindowSize, sideTabsOf, WIDE_WINDOW } from "./helpers/phase11";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("side-open-page");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** The launcher's cards, in registry order (`SIDE_KINDS`, apps/web/src/side/side-kinds.tsx). */
const KINDS = ["terminal", "device", "tasks", "history", "browser", "editor", "changes", "notes", "metrics", "artifacts"];

const row = (page: Page, threadId: string): Locator => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const panelOf = (page: Page, threadId: string): Locator => page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
const card = (page: Page, kind: string): Locator => page.locator(`[data-testid="side-kind-card"][data-kind="${kind}"]`);
const status = (page: Page, kind: string): Locator => card(page, kind).getByTestId("side-kind-status");
const pin = (page: Page, kind: string): Locator => page.locator(`[data-testid="side-kind-pin"][data-kind="${kind}"]`);
/** Waits for colour transitions (the cards' hover fade) to finish after a theme change. */
const settled = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
const kindsOf = async (page: Page): Promise<(string | null)[]> => (await sideTabsOf(page)).map((x) => x.kind);

test("side-open-page", async () => {
  const t = "side-open-page";
  test.setTimeout(150_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const launched = await launchTracked(tr, h);
  const page = launched.page;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });

  const chat = await createThread(page, seed.projectIds.comet!, "Open page chat");
  await expect(row(page, chat.id)).toBeVisible({ timeout: UI_MS });
  await row(page, chat.id).click();
  await expect(panelOf(page, chat.id).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openColumn(page);

  const launcher = page.getByTestId("side-new-tab-page");
  await expect(launcher).toBeVisible({ timeout: UI_MS });
  await expect(launcher.getByRole("heading")).toHaveText("Open");
  await expect(launcher).toContainText("for this chat");
  await expect(page.getByTestId("side-launcher-search")).toHaveAttribute("placeholder", "Open a tool, file or URL");
  await expect(page.getByTestId("side-pin-hint")).toHaveText("Pin a tool to keep it in the tab bar");

  // Eight cards in registry order, each with its key; what has nothing yet says so plainly.
  const kinds = await page.getByTestId("side-kind-card").evaluateAll((els) => els.map((el) => el.getAttribute("data-kind")));
  expect(kinds).toEqual(KINDS);
  expect(await page.getByTestId("side-kind-shortcut").allTextContents()).toEqual(["⌘1", "⌘2", "⌘3", "⌘4", "⌘5", "⌘6", "⌘7", "⌘8"]);
  await expect(status(page, "terminal")).toHaveText("No sessions");
  await expect(status(page, "terminal")).toHaveAttribute("data-live", "false");
  await expect(status(page, "device")).toHaveText("No device");
  await expect(status(page, "editor")).toHaveText("No files open");
  await expect(status(page, "notes")).toHaveText("Card and chat notes");
  await expect(status(page, "history")).toHaveText("Search past agent sessions");
  await expect(page.getByTestId("side-recent")).toHaveCount(0);
  await screenshot(page, t, "launcher");

  // ⌘1 turns the page into a Terminal; back on a New tab, the card counts the live shell (with
  // its dot) and Recently opened holds it.
  await launcher.getByRole("heading").click();
  await page.keyboard.press("Meta+Digit1");
  await expect.poll(() => sideTabsOf(page), { timeout: UI_MS }).toEqual([expect.objectContaining({ kind: "terminal", selected: true })]);
  await expect(page.getByTestId("side-terminal")).toHaveCount(1);
  await page.getByTestId("side-new-tab").click();
  await expect(launcher).toBeVisible({ timeout: UI_MS });
  await expect(status(page, "terminal")).toHaveText(/^1 session( · \S+)?$/, { timeout: UI_MS });
  await expect(status(page, "terminal")).toHaveAttribute("data-live", "true");
  await expect(page.getByTestId("side-recent")).toHaveCount(1);
  await expect(page.getByTestId("side-recent").first()).toContainText("now");
  await screenshot(page, t, "live-and-recent");

  // Search: typing filters the tools; Escape clears it.
  const search = page.getByTestId("side-launcher-search");
  await search.fill("note");
  await expect(page.getByTestId("side-kind-card")).toHaveCount(1);
  await expect(card(page, "notes")).toBeVisible();
  await screenshot(page, t, "search");
  await search.press("Escape");
  await expect(page.getByTestId("side-kind-card")).toHaveCount(KINDS.length);

  // Pinning Notes keeps a tab of it in the strip, in the background: the page stays shown.
  await card(page, "notes").hover();
  await pin(page, "notes").click();
  await expect.poll(() => kindsOf(page), { timeout: UI_MS }).toEqual(["terminal", "new", "notes"]);
  await expect(pin(page, "notes")).toHaveAttribute("aria-pressed", "true");
  await expect(launcher).toBeVisible();

  // A recent row reopens what it names: this New tab becomes a second terminal.
  await page.getByTestId("side-recent").first().click();
  await expect.poll(() => kindsOf(page), { timeout: UI_MS }).toEqual(["terminal", "terminal", "notes"]);
  await page.getByTestId("side-new-tab").click();
  await expect(launcher).toBeVisible({ timeout: UI_MS });
  await expect(status(page, "terminal")).toHaveText(/^2 sessions/, { timeout: UI_MS });

  // Every theme: the same page, one shot each.
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await expect(launcher).toBeVisible();
    await settled(page);
    await screenshot(page, t, `theme-${theme.id}`);
  }
  await pin(page, "notes").click();
  await expect(pin(page, "notes")).toHaveAttribute("aria-pressed", "false");
  evidence(t, { kinds, tabs: await sideTabsOf(page) });
});
