import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { draftPanel } from "./helpers/phase10";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

/*
 * Where a thread is and where it can go, under its composer: "This Mac · <project>". The sidebar's
 * "Move…" opens the same menu, also when the composer is hidden. While agents slow this Mac down it
 * says so there and offers the cloud (`AFTERMATH_TEST_MACHINE_SLOW` stands in for the slow machine).
 */

const SHOTS = join(import.meta.dirname, "artifacts", "move-under-composer");

const instances: Instance[] = [];
let browser: CaptureBrowser | undefined;
let issuer: FakeIssuer | undefined;
test.afterEach(async () => {
  await disposeInstances(instances);
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});
test.beforeAll(() => mkdirSync(SHOTS, { recursive: true }));

const shot = (page: Page, name: string) => page.screenshot({ path: join(SHOTS, `${name}.png`) });
const send = async (page: Page, text: string) => {
  const draft = draftPanel(page);
  await draft.getByTestId("composer-input").fill(text);
  await draft.getByTestId("composer-send").click();
  await expect(page.getByTestId("thread-row-title").filter({ hasText: text })).toBeVisible({ timeout: UI_MS });
};
const chat = (page: Page) => page.getByTestId("chat-panel").filter({ visible: true }).last();

test("move-under-composer-names-the-place-and-moves-the-project", async () => {
  test.setTimeout(180_000);
  const a = await launchInstance("A", {});
  instances.push(a);
  const { page } = a;
  await send(page, "echo hello");
  const panel = chat(page);
  const picker = panel.getByTestId("machine-picker");
  await expect(picker).toHaveText(/^This Mac · .+/, { timeout: UI_MS });
  await expect(picker).toBeEnabled({ timeout: UI_MS });
  await expect(panel.getByTestId("thread-move-button")).toHaveCount(0);

  // The sidebar's "Move…" with the composer hidden: it comes back, with the menu open.
  await panel.getByTestId("composer-hide").click();
  await expect(panel.getByTestId("composer-show")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("thread-row").filter({ hasText: "echo hello" }).first().click({ button: "right" });
  await page.getByTestId("thread-menu-move").click();
  const menu = page.getByTestId("machine-picker-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("composer-show")).toHaveCount(0);
  await expect(menu.getByTestId("machine-picker-current")).toContainText("This Mac");
  await expect(menu.getByTestId("move-menu-project").first()).toBeVisible({ timeout: UI_MS });
  await page.waitForTimeout(500);
  await expect(menu).toBeVisible();
  await shot(page, "menu");

  await menu.getByTestId("move-menu-no-project").click();
  await expect(picker).toHaveText("This Mac", { timeout: UI_MS });
  await picker.click();
  await menu.getByTestId("move-menu-project").first().click();
  await expect(picker).toHaveText(/^This Mac · .+/, { timeout: UI_MS });
  await shot(page, "closed");
});

test("this-mac-is-busy-offers-the-cloud", async () => {
  test.setTimeout(240_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: { ...accountEnv(issuer), AFTERMATH_TEST_MACHINE_SLOW: "1" } });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  issuer.sellCloud();
  const { page } = a;
  // The Mac is read every 30 s, and is busy after five slow readings: here every 2 s.
  await page.addInitScript(() => {
    const every = window.setInterval.bind(window);
    window.setInterval = ((f: () => void, ms?: number) => every(f, ms === 30_000 ? 2_000 : ms)) as typeof window.setInterval;
  });
  await page.reload();
  await send(page, "night-long replies");
  const picker = chat(page).getByTestId("machine-picker");
  // A turn runs: the thread stays where it is, and a Mac slow for a moment is not said to be busy.
  await expect(picker).toBeDisabled({ timeout: UI_MS });
  await page.waitForTimeout(3_000);
  await expect(picker).toContainText("This Mac ·");
  await expect(picker).toHaveText("This Mac is busy", { timeout: UI_MS });
  await expect(picker).toBeEnabled();
  await shot(page, "busy");
  await picker.click();
  const offer = page.getByTestId("mac-busy");
  await expect(offer).toContainText("1 agent is slowing this Mac", { timeout: UI_MS });
  await expect(offer.getByTestId("mac-busy-line")).toHaveText(/^Move it to Aftermath Cloud, from \$\d+ a month$/, { timeout: UI_MS });
  await expect(offer.getByTestId("mac-busy-fewer")).toHaveCount(0);
  await expect(page.getByTestId("machine-picker-menu").getByTestId("move-menu-project").first()).toHaveAttribute("data-disabled", "true");
  await page.waitForTimeout(300);
  await shot(page, "busy-menu");
  // Reachable by the keyboard: Tab goes from the offer to its button.
  await expect(offer).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(offer.getByTestId("mac-busy-move")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("cloud-window")).toBeVisible({ timeout: UI_MS });
  await shot(page, "busy-cloud");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cloud-window")).toHaveCount(0);

  // "Not now": it says where the thread is again.
  await picker.click();
  await offer.getByTestId("mac-busy-dismiss").click();
  await expect(picker).toContainText("This Mac ·");
  await expect(picker).toBeDisabled();
});
