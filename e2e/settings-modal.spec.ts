import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { closeSettings, openSettings, type SettingsTab } from "./helpers/phase9";
import { FIXTURES_DIR } from "./helpers/project";

/*
 * Settings is a modal with a vertical tab list on the left: ⌘, opens it on General, a tab click
 * (or ↑/↓ in the list) shows that tab's sections only, Escape closes it, and it never adds a dock tab.
 */

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const SHOTS = join(import.meta.dirname, "artifacts", "settings-modal");

let app: Launched | null = null;
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
});

const TAB_SECTIONS: ReadonlyArray<readonly [SettingsTab, string]> = [
  ["general", "settings-notifications"],
  ["appearance", "settings-appearance"],
  ["chat", "settings-chat"],
  ["voice", "settings-dictation"],
  ["sandbox", "settings-sandbox"],
  ["device", "settings-device"],
  ["accounts", "settings-accounts"],
  ["machines", "settings-machines"],
  ["remote", "settings-remote"],
];

test("settings-modal-tabs", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  app = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR });
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  const modal = await openSettings(page);
  await expect(modal).toHaveAttribute("data-tab", "general");
  await expect(page.locator('[data-testid="dock-tab"][data-kind="settings"]')).toHaveCount(0);
  await expect(modal.getByRole("tab", { selected: true })).toHaveText("General");

  for (const [tab, section] of TAB_SECTIONS) {
    await modal.locator(`[data-testid="settings-tab"][data-tab="${tab}"]`).click();
    await expect(modal).toHaveAttribute("data-tab", tab);
    await expect(modal.getByTestId(section)).toBeVisible({ timeout: UI_MS });
    // Only the shown tab's sections are mounted.
    for (const [other, otherSection] of TAB_SECTIONS) {
      if (other !== tab && otherSection !== section) await expect(modal.getByTestId(otherSection)).toHaveCount(0);
    }
    await page.screenshot({ path: join(SHOTS, `${tab}.png`) });
  }

  // Arrow keys move through the list and wrap.
  await modal.locator('[data-testid="settings-tab"][data-tab="remote"]').focus();
  await page.keyboard.press("ArrowDown");
  await expect(modal).toHaveAttribute("data-tab", "general");
  await page.keyboard.press("ArrowUp");
  await expect(modal).toHaveAttribute("data-tab", "remote");

  await closeSettings(page);
  // ⌘, opens it again on General.
  await expect(await openSettings(page)).toHaveAttribute("data-tab", "general");
  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-panel")).toHaveCount(0);
});
