// UI v2, Goal "Shared board", card 2 (docs/design/ui-v2/V2BoardShared.dc.html, V2BoardLocal.dc.html):
// the board header says where the board lives and who works on it, and has Share beside New card.
// Boards are local until the cloud board shares them, so the real app shows "Local board · only
// you"; the shared state (badge, avatars, "4 people · 5 agents") is covered by its unit test.
//
// How this can fail (written before the code):
// - the header says nothing about where the board lives, or says it is shared when it is local;
// - the badge or Share pushes the toolbar onto a second row;
// - Share opens nothing (it must open the Share board dialog, as the `…` menu's item does).
import { expect, test } from "@playwright/test";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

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
