// AFT-627 Runner machines: each machine states what it can run; each column states what it needs.
//
// How this can fail (written before the code):
// - this Mac's capabilities are never probed, or never reach the board settings (no OS, no cores);
// - the default is not "this Mac for every column", or this Mac does not qualify under it;
// - a column's requirement no machine meets is not shown as such;
// - a change is not stored (it is gone after the sheet opens again).
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const TITLE = "runner-machines-default-this-mac-and-unmet-requirement";

test(TITLE, async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  const sheet = await openBoardSettings(e.page, "advanced");
  const group = sheet.getByTestId("board-runner-machines");
  await group.scrollIntoViewIfNeeded();
  for (const column of ["implement", "review", "test", "merge"]) {
    await expect(group.getByTestId(`runner-scope-${column}`)).toHaveValue("this-mac", { timeout: UI_MS });
    // This Mac qualifies for every column by default.
    await expect(group.locator(`[data-testid="runner-qualification-${column}"][data-qualifies="true"]`)).toHaveCount(1, { timeout: UI_MS });
  }
  await screenshot(e.page, TITLE, "default");

  // Test needs Linux: this Mac is macOS, and no other machine is known.
  const linux = group.locator('[data-testid="runner-os-test"][data-value="linux"]');
  await linux.check();
  await expect(group.getByTestId("runner-unmet-test")).toBeVisible({ timeout: UI_MS });
  await expect(group.locator('[data-testid="runner-qualification-test"][data-qualifies="false"]')).toContainText("needs Linux", { timeout: UI_MS });
  await expect(group.getByTestId("runner-unmet-implement")).toHaveCount(0);
  await screenshot(e.page, TITLE, "unmet");

  // Stored: it reads the same once the sheet opens again.
  await closeBoardSettings(e.page);
  const again = (await openBoardSettings(e.page, "advanced")).getByTestId("board-runner-machines");
  await again.scrollIntoViewIfNeeded();
  await expect(again.locator('[data-testid="runner-os-test"][data-value="linux"]')).toBeChecked({ timeout: UI_MS });
  await expect(again.getByTestId("runner-unmet-test")).toBeVisible();
});
