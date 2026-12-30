import { expect, type Locator, type Page } from "@playwright/test";

/*
 * Board settings (2026-12-19): the board toolbar's `…` menu is gone; every board setting lives in
 * the sheet the gear opens. A spec that opened "Test settings…" now opens the sheet at Tests;
 * a group's rarely used rows sit under its "More" (`<group>-more`), opened here when asked.
 */

export type BoardSettingsPane = "general" | "workflow" | "automations" | "repositories" | "sources" | "tests" | "advanced";

const SHEET_MS = 10_000;

/**
 * Opens Board settings at `pane` (from the gear in `scope`, the page by default) and, when given,
 * opens the More row `more` (for example `agent-settings-more`). Returns the sheet.
 */
export const openBoardSettings = async (
  page: Page,
  pane: BoardSettingsPane = "general",
  { more, scope }: { readonly more?: string; readonly scope?: Locator } = {},
): Promise<Locator> => {
  const sheet = page.getByTestId("board-settings-sheet");
  if (!(await sheet.isVisible().catch(() => false))) {
    await (scope ?? page).getByTestId("board-settings-open").first().click();
    await expect(sheet).toBeVisible({ timeout: SHEET_MS });
  }
  await sheet.getByTestId(`board-settings-nav-${pane}`).click();
  await expect(sheet).toHaveAttribute("data-pane", pane, { timeout: SHEET_MS });
  if (more !== undefined) {
    const toggle = sheet.getByTestId(more);
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
  return sheet;
};

/** Closes the sheet with Escape (every row saves on its own: nothing asks first). */
export const closeBoardSettings = async (page: Page): Promise<void> => {
  const sheet = page.getByTestId("board-settings-sheet");
  if (await sheet.isVisible().catch(() => false)) await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0, { timeout: SHEET_MS });
};

/** Moves the focus out of a field so it saves (a text field saves on blur), then waits for "Saved". */
export const commitField = async (field: Locator, saved?: Locator): Promise<void> => {
  await field.blur();
  if (saved !== undefined) await expect(saved).toHaveText("Saved", { timeout: SHEET_MS });
};
