import { expect, type Page } from "@playwright/test";

/** Every live turn uses this model (the cheapest the picker offers). */
export const CHEAPEST_MODEL_LABEL = "Haiku";
/** The model id the picker stores for it (`CLAUDE_MODELS`). */
export const CHEAPEST_MODEL_ID = "haiku";

/** Draft threads only: opens the model picker and picks the cheapest model. */
export async function pickCheapestModel(page: Page): Promise<void> {
  await page.getByTestId("model-picker").click();
  await page.getByRole("option", { name: CHEAPEST_MODEL_LABEL, exact: true }).click();
  await expect(page.getByTestId("model-picker")).toContainText(CHEAPEST_MODEL_LABEL);
}

/** Draft threads only: the permission toggle flips Auto and Ask; this leaves it on Ask. */
export async function setAskMode(page: Page): Promise<void> {
  const toggle = page.getByTestId("permission-toggle");
  if ((await toggle.textContent())?.trim() !== "Ask") await toggle.click();
  await expect(toggle).toHaveText("Ask");
}
