import type { Locator, Page } from "@playwright/test";

/*
 * Drives the app's Combobox (apps/web/src/components/ui/combobox.tsx): a trigger opening a popover
 * listbox whose options carry `data-value`. Replaces `selectOption` on the native selects it took
 * the place of.
 */

/** The open combobox's options (in the overlay, outside the trigger's subtree). */
export const comboboxOptions = (page: Page): Locator => page.locator('[data-slot="combobox-content"] [data-slot="combobox-item"]');

/** Opens the combobox `trigger` and picks the option whose value is `value`; waits for it to close. */
export async function pickComboboxOption(page: Page, trigger: Locator, value: string): Promise<void> {
  await trigger.click();
  const option = page.locator(`[data-slot="combobox-content"] [data-slot="combobox-item"][data-value="${value.replace(/"/gu, '\\"')}"]`);
  await option.click();
  await page.locator('[data-slot="combobox-content"]').waitFor({ state: "detached" });
}

/** The values a combobox offers, read by opening it (and closing it again with Escape). */
export async function comboboxValues(page: Page, trigger: Locator): Promise<string[]> {
  await trigger.click();
  const options = comboboxOptions(page);
  await options.first().waitFor();
  // Action and "Create" rows carry an internal value (a leading NUL): not choices.
  const values = (await options.evaluateAll((els) => els.map((el) => el.getAttribute("data-value") ?? ""))).filter((v) => v !== "" && !v.startsWith("\u0000"));
  await page.keyboard.press("Escape");
  await page.locator('[data-slot="combobox-content"]').waitFor({ state: "detached" });
  return values;
}
