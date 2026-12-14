import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { openSettings } from "./helpers/phase9";
import { FIXTURES_DIR } from "./helpers/project";

/*
 * Cloud 4d: a setting the team locked (here through `AFTERMATH_TEST_TEAM_POLICY`, standing in for
 * a policy the control plane signed) shows the "Managed by your team" marker, its control is
 * disabled, and it keeps the locked value; a setting the team did not lock still changes.
 */

const CONNECT_MS = 30_000;
const UI_MS = 10_000;
const SHOTS = join(import.meta.dirname, "artifacts", "cloud-4d-team-policy");

const POLICY = {
  teamId: "t-e2e-team",
  version: 1,
  locked: { "device.claudeUsesDevice": false, "power.keepAwake": "off" },
  allowedModels: null,
  minAppVersion: null,
};

let app: Launched | null = null;
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
});

test("cloud-4d-locked-setting-badge", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  app = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, AFTERMATH_TEST_TEAM_POLICY: JSON.stringify(POLICY) });
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  const panel = await openSettings(page, "device");
  const section = panel.getByTestId("settings-device");
  const badge = section.getByTestId("managed-by-team");
  await expect(badge).toBeVisible({ timeout: UI_MS });
  await expect(badge).toHaveText("Managed by your team");
  await expect(badge).toHaveAttribute("data-setting", "device.claudeUsesDevice");

  const toggle = section.getByTestId("device-toggle-claude");
  // The locked value wins over the default (on), and the control cannot change it.
  await expect(toggle).toHaveAttribute("data-checked", "false");
  await expect(toggle).toBeDisabled();
  await toggle.click({ force: true });
  await expect(toggle).toHaveAttribute("data-checked", "false");
  await page.screenshot({ path: join(SHOTS, "device-locked.png") });

  // A locked select (General › Power) is marked and disabled too, showing the locked value.
  await panel.locator('[data-testid="settings-tab"][data-tab="general"]').click();
  await expect(panel).toHaveAttribute("data-tab", "general");
  const power = panel.getByTestId("settings-power");
  await expect(power.getByTestId("managed-by-team")).toHaveAttribute("data-setting", "power.keepAwake");
  const keepAwake = power.getByTestId("keep-awake-mode");
  await expect(keepAwake).toBeDisabled();
  await expect(keepAwake).toHaveText("Never");
  // Notifications are not locked: no marker there.
  await expect(panel.getByTestId("settings-notifications").getByTestId("managed-by-team")).toHaveCount(0);

  // A setting the team did not lock has no marker and still changes.
  await panel.locator('[data-testid="settings-tab"][data-tab="sandbox"]').click();
  await expect(panel).toHaveAttribute("data-tab", "sandbox");
  const sandbox = panel.getByTestId("settings-sandbox");
  const newChats = sandbox.getByTestId("sandbox-new-chats");
  await expect(sandbox.getByTestId("managed-by-team")).toHaveCount(0);
  await expect(newChats).toBeEnabled();
  const before = await newChats.getAttribute("data-checked");
  await newChats.click();
  await expect(newChats).not.toHaveAttribute("data-checked", before ?? "");
});
