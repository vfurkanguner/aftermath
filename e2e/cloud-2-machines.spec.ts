import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { FIXTURES_DIR } from "./helpers/project";

/*
 * Cloud 2: one Machines list. The sidebar's Machines entry opens Settings → Machines, which lists this
 * Mac with an honest state (never "Offline" or "Unknown" for itself) and no route or Forget. "Add a
 * machine" offers a cloud host (a placeholder until Cloud 3), an own server (its pair link) and
 * another Mac (the pairing dialog). A pasted line that is not a pair link says so; a well-formed link
 * on a Mac that is not signed in says to sign in first (the server is bound to an account), before
 * anything is dialed. The direct endpoint, Noise admission and host tokens are covered against a
 * local fake cloud host in `packages/server/src/machines/fake-cloud-host.test.ts`.
 */

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const SHOTS = join(import.meta.dirname, "artifacts", "cloud-2-machines");

let app: Launched | null = null;
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
});

test("cloud2-machines-list-and-add", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  app = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR });
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  // The sidebar entry opens Settings on the Machines tab.
  await page.getByTestId("open-machines").click();
  const panel = page.locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(panel).toHaveAttribute("data-tab", "machines");
  const section = panel.getByTestId("settings-machines");
  await expect(section).toBeVisible();

  // This Mac: listed first, a state of its own threads (idle: Done), no route chip, no Forget.
  const mine = section.locator('[data-testid="machine-row"][data-kind="this-mac"]');
  await expect(mine).toHaveCount(1, { timeout: UI_MS });
  await expect(mine).toHaveAttribute("data-state", /^(done|working|waiting)$/, { timeout: UI_MS });
  await expect(mine.getByTestId("machine-state")).toHaveText(/^(Done|Working|Waiting for you)$/);
  await expect(mine.getByTestId("machine-subtitle")).toHaveText("This Mac");
  await expect(mine.getByTestId("machine-route")).toHaveCount(0);
  await expect(mine.getByTestId("machine-forget")).toHaveCount(0);
  await expect(mine.getByTestId("machine-diagnose")).toHaveCount(0);
  await page.screenshot({ path: join(SHOTS, "list.png") });

  // Add a machine: three choices.
  await section.getByTestId("machines-add").click();
  const dialog = page.getByTestId("add-machine-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(dialog.getByTestId("add-machine-cloud")).toContainText("Cloud host");
  await expect(dialog.getByTestId("add-machine-server")).toContainText("Own server");
  await expect(dialog.getByTestId("add-machine-mac")).toContainText("Another Mac");

  // Cloud host: a placeholder until Cloud 3 provisions hosts.
  await dialog.getByTestId("add-machine-cloud").click();
  await expect(dialog.getByTestId("add-machine-cloud-placeholder")).toHaveText(/not available yet/);
  await dialog.getByTestId("add-machine-close").click();
  await expect(dialog).toHaveCount(0);

  // Own server: a line that is not a pair link is refused as such.
  await section.getByTestId("machines-add").click();
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("add-machine-server").click();
  const link = dialog.getByTestId("add-server-link");
  await expect(link).toBeVisible();
  await expect(dialog.getByTestId("add-server-go")).toBeDisabled();
  await link.fill("hello there");
  await dialog.getByTestId("add-server-go").click();
  await expect(dialog.getByTestId("add-server-error")).toHaveText("That isn't a server pair link.", { timeout: UI_MS });

  // A well-formed pair link on a Mac that is not signed in: sign in first (nothing is dialed).
  const noisePub = Buffer.alloc(32, 7).toString("base64url");
  await link.fill(`aftermath://server?h=abcdefghijklmnop&k=${noisePub}&a=127.0.0.1%3A9&c=ABCD-2345`);
  await expect(dialog.getByTestId("add-server-error")).toHaveCount(0);
  await dialog.getByTestId("add-server-go").click();
  await expect(dialog.getByTestId("add-server-error")).toHaveText(/Sign in on this Mac first/, { timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "add-server-not-signed-in.png") });
  // Nothing was added: still only this Mac.
  await expect(section.getByTestId("machine-row")).toHaveCount(1);
  await dialog.getByTestId("add-machine-close").click();
  await expect(dialog).toHaveCount(0);

  // Another Mac: the existing pairing dialog.
  await section.getByTestId("machines-add").click();
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("add-machine-mac").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("connect-dialog")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("connect-close").click();
  await expect(page.getByTestId("connect-dialog")).toHaveCount(0);
});
