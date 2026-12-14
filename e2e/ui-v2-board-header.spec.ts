// UI v2, Goal "Shared board", card 2 (docs/design/ui-v2/V2BoardShared.dc.html, V2BoardLocal.dc.html):
// the board header says where the board lives and who works on it, and has Share beside New card.
// Boards are local until the cloud board shares them, so the real app shows "Local board · only
// you"; the shared state (badge, avatars, "4 people · 5 agents") is covered by its unit test.
//
// How this can fail (written before the code):
// - the header says nothing about where the board lives, or says it is shared when it is local;
// - the badge or Share pushes the toolbar onto a second row;
// - Share opens nothing (it must open the Share board dialog, as the `…` menu's item does).
import { renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { makeBoardRepo } from "./helpers/board";
import { disposeP13, newP13Tracker, p13, setupP13, setWindowSize, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const TITLE = "board-header-says-local-board-and-share-opens-the-dialog";

test(TITLE, async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  const page = e.page;
  const toolbar = page.getByTestId("board-toolbar");

  // A local board: the laptop badge, "Local board · only you", no shared badge and no avatars.
  const presence = toolbar.getByTestId("board-presence");
  await expect(presence).toBeVisible({ timeout: UI_MS });
  await expect(presence).toHaveAttribute("data-scope", "local");
  await expect(presence).toHaveText("Local board · only you");
  await expect(presence).toHaveAttribute("title", "Stored on this Mac. Only you and your agents see it");
  await expect(toolbar.getByTestId("board-members")).toHaveCount(0);

  // Share and New card sit in the toolbar's one row, beside the badge.
  const row = toolbar.locator('[data-slot="toolbar"]');
  const rowBox = (await row.boundingBox())!;
  expect(rowBox.height, "one toolbar row").toBeLessThanOrEqual(49);
  for (const id of ["board-title", "board-presence", "board-share", "board-new-card", "board-menu"]) {
    const b = (await toolbar.getByTestId(id).boundingBox())!;
    const mid = b.y + b.height / 2;
    expect(mid, `${id} sits in the toolbar row`).toBeGreaterThan(rowBox.y);
    expect(mid, `${id} sits in the toolbar row`).toBeLessThan(rowBox.y + rowBox.height);
  }
  await expect(toolbar.getByTestId("board-share")).toHaveAccessibleName("Share");
  await screenshot(page, TITLE, "header");

  // Share opens the Share board dialog at its first step; Escape closes it.
  await toolbar.getByTestId("board-share").click();
  const dialog = page.getByTestId("share-board-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(dialog).toContainText("Share this board");
  await screenshot(page, TITLE, "share-dialog");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  evidence(TITLE, { rowHeight: rowBox.height });
});

// Main was red (2026-12-14, phase-10 ui-audit overflow-clipped on every screen with the board):
// since the header's badge and Share, the toolbar row was wider than the board at the usual
// windows (1227 px of controls in a 1124 px board at 1440 px; 745 in 708 at 1024), so its end
// (Auto-pull, the merge chip, the menu) was cut off and the board panel scrolled sideways. At
// every window from the narrowest to a wide one, the row's controls fit inside the row.
const FITS = "board-header-row-fits-the-board-at-every-window-width";
const FIT_WIDTHS = [1024, 1100, 1180, 1260, 1300, 1320, 1340, 1360, 1380, 1400, 1420, 1440, 1600, 1760] as const;

test(FITS, async () => {
  test.setTimeout(180_000);
  // A long project name: the row is tight at every width, so the title must give way, never the actions.
  const e = await setupP13(tr, {}, () => {
    const repo = makeBoardRepo();
    const long = join(dirname(repo), "a-project-whose-name-is-far-longer-than-any-board-header-has-room-for");
    renameSync(repo, long);
    return long;
  });
  const page = e.page;
  const row = page.getByTestId("board-toolbar").locator('[data-slot="toolbar"]');
  await expect(row).toBeVisible({ timeout: UI_MS });
  const seen: { window: number; row: number; content: number }[] = [];
  for (const width of FIT_WIDTHS) {
    await setWindowSize(e, { width, height: 900 });
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: UI_MS }).toBe(width);
    const measure = () =>
      row.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const ends = Array.from(el.querySelectorAll<HTMLElement>("[data-testid]"))
          .filter((c) => c.offsetParent !== null && !c.closest(".sr-only"))
          .map((c) => ({ id: c.dataset.testid ?? "", right: c.getBoundingClientRect().right }));
        const over = ends.filter((c) => c.right > box.right + 1).map((c) => c.id);
        // What took the room, for the failure message: each group's width and its controls'.
        const parts = Array.from(el.children)
          .map((g) => `${Math.round(g.getBoundingClientRect().width)}[${Array.from(g.children).map((c) => Math.round(c.getBoundingClientRect().width)).join(",")}]`)
          .join(" + ");
        return { row: el.clientWidth, content: el.scrollWidth, over, parts };
      });
    // Polled: the row may take a frame or two to settle on the new width (container queries,
    // the window's own resize steps); an overflow that stays is what fails.
    let m = await measure();
    await expect
      .poll(async () => {
        m = await measure();
        return m.content <= m.row + 1 && m.over.length === 0;
      }, { timeout: 3_000 })
      .toBe(true)
      .catch(() => undefined);
    seen.push({ window: width, row: m.row, content: m.content });
    expect(m.content, `toolbar row at a ${width} px window: ${m.content} px of controls in ${m.row} px (${m.parts})`).toBeLessThanOrEqual(m.row + 1);
    expect(m.over, `controls past the row's end at a ${width} px window`).toEqual([]);
  }
  await screenshot(page, FITS, "last-width");
  evidence(FITS, { widths: seen });
});
