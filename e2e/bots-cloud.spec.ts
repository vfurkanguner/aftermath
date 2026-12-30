// A bot that goes on in Aftermath Cloud while its Mac is off. The cloud host is a real server
// (`helpers/cloud-box.ts`), the Mac is really quit and started again; GitHub is a stand-in `gh`, agents are scripted.
//
// How this can fail (written before the test):
// - without a package the page offers a choice that does nothing;
// - what the cloud lacks is not said, or its button does not get it;
// - what lies at the account server can be read there;
// - with the Mac off nothing happens, or a yes is not waited for;
// - back on the Mac, what it did is missing, twice, or done again.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { OLD, standInGh } from "./helpers/bot-gh";
import { type CloudBox, LOGIN_CODE, startCloudBox } from "./helpers/cloud-box";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, relaunchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/bots");
/** The host reports once a minute, and what it is told takes effect then. */
const BEAT_MS = 100_000;
const instances: Instance[] = [];
const dirs: string[] = [];
let browser: CaptureBrowser | undefined;
let issuer: FakeIssuer | undefined;
let box: CloudBox | undefined;

test.afterEach(async () => {
  if (box !== undefined && test.info().status !== test.info().expectedStatus) await test.info().attach("cloud-host.log", { body: box.output(), contentType: "text/plain" });
  await disposeInstances(instances);
  await browser?.close().catch(() => undefined);
  await box?.stop().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  browser = undefined;
  box = undefined;
  issuer = undefined;
});

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
const openPage = async (page: Page) => {
  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("bot-row").filter({ hasText: "Otto" }).click();
  await page.getByTestId("bot-header-edit").filter({ visible: true }).click();
  await page.getByTestId("bot-edit-mac").click();
};

test("bot-goes-on-in-the-cloud-while-the-mac-is-off", async () => {
  test.setTimeout(600_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const gh = standInGh(dirs);
  gh.set({ auth: true, issues: OLD });
  const env = { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_SCHEDULER_TICK_MS: "500", AFTERMATH_TEST_GH_BIN: gh.bin };
  let a = await launchInstance("A", { env: { ...accountEnv(issuer), ...env } });
  instances.push(a);
  execFileSync("git", ["-C", a.repo, "remote", "add", "origin", "https://github.com/acme/atlas-web.git"]);
  // GitHub's copy of the project is the one beside it.
  const gitconfig = `[url "${a.repo}"]\n\tinsteadOf = https://github.com/acme/atlas-web.git\n`;
  await writeFile(join(a.home, ".gitconfig"), gitconfig);
  await signInAccount({ issuer, browser }, a, "owner");
  issuer.sellCloud();
  await a.app.evaluate(({ shell }) => {
    shell.openExternal = async () => undefined;
  });
  let page = a.page;

  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("new-bot-open").click();
  await page.getByTestId("new-bot-job").fill("Sort new issues.");
  await page.getByTestId("new-bot-send").click();
  await page.getByTestId("bot-name-custom").click({ timeout: UI_MS });
  await page.getByTestId("bot-name-own").fill("Otto");
  await page.getByTestId("bot-name-save").click();
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });
  await page.getByTestId("bot-start").click({ timeout: 30_000 });
  await page.getByTestId("bot-backlog-leave").click({ timeout: UI_MS });

  // Without a package: it waits, and the page shows what a package would do.
  await page.getByTestId("bot-header-edit").filter({ visible: true }).click({ timeout: UI_MS });
  await expect(page.getByTestId("bot-edit-mac")).toContainText("Waits");
  await page.getByTestId("bot-edit-mac").click();
  const edit = page.getByTestId("bot-edit");
  await expect(edit.getByTestId("bot-off-promo")).toContainText("From $20 a month", { timeout: UI_MS });
  await expect(edit.getByTestId("bot-off-keeps")).toBeDisabled();
  await expect(edit.getByTestId("bot-off-waits")).toHaveAttribute("aria-checked", "true");
  await page.waitForTimeout(2_500);
  await shot(page, "1-no-package");

  // Bought from here; the host is up, and no agent is connected there.
  await edit.getByTestId("bot-off-get").click();
  const cloud = page.getByTestId("cloud-window");
  await cloud.getByTestId("cloud-buy").click({ timeout: UI_MS });
  await expect(cloud).toHaveAttribute("data-step", "pay", { timeout: UI_MS });
  const host = issuer.payCloud();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  box = await startCloudBox(issuer, host.hostId, gh.bin, FIXTURES, { env: { AFTERMATH_TEST_SCHEDULER_TICK_MS: "500" }, gitconfig });
  await expect(page.locator('[data-testid="cloud-agent"][data-agent="claude"]')).toBeVisible({ timeout: BEAT_MS });
  await page.keyboard.press("Escape");
  await expect(cloud).toHaveCount(0);
  await expect(edit.getByTestId("bot-off-package")).toContainText("hours left", { timeout: UI_MS });
  await edit.getByTestId("bot-off-keeps").click();
  await expect(edit.getByTestId("bot-off-keeps")).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await expect(edit.getByTestId("bot-off-needs")).toContainText("Getting ready in the cloud", { timeout: UI_MS });
  await shot(page, "2-getting-ready");
  await expect(edit.getByTestId("bot-off-needs")).toContainText("Claude isn’t connected", { timeout: BEAT_MS });
  await shot(page, "3-needs-agent");
  await edit.getByTestId("bot-off-connect").click();
  const claude = page.locator('[data-testid="cloud-agent"][data-agent="claude"]');
  await claude.getByTestId("cloud-agent-sign-in").click({ timeout: UI_MS });
  await claude.getByTestId("cloud-agent-code").fill(LOGIN_CODE, { timeout: BEAT_MS });
  await claude.getByTestId("cloud-agent-connect").click();
  await expect(edit.getByTestId("bot-off-needs")).toHaveCount(0, { timeout: BEAT_MS });
  await page.keyboard.press("Escape");
  await expect(cloud).toHaveCount(0);
  await shot(page, "4-ready");
  expect(issuer.leftBots()).toMatchObject([{ off: false, taken: false }]);
  expect(issuer.leftBots()[0]!.bundle).not.toMatch(/Otto|Sort new issues/);

  // The Mac is quit. An issue comes in: the bot sorts it there.
  const there = gh.changes();
  await page.getByTestId("sidebar-list-threads").click();
  a = await relaunchInstance(a, {
    beforeLaunch: async () => {
      await expect.poll(() => issuer!.leftBots()[0]?.off).toBe(true);
      await expect.poll(() => issuer!.leftBots()[0]?.taken, { timeout: BEAT_MS }).toBe(true);
      await new Promise((done) => setTimeout(done, 3_000));
      gh.set({ auth: true, issues: [[491, "Paid twice for one order"], ...OLD] });
      await expect.poll(() => gh.changes(), { timeout: BEAT_MS }).not.toBe(there);
    },
  });
  instances.push(a);
  page = a.page;
  expect(gh.changes()).toBe("issue edit 491 --add-label bug");

  // Back: what it did is in its conversation, once, with what it would remember.
  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("bot-row").filter({ hasText: "Otto" }).click();
  const cause = page.locator('[data-testid="bot-cause"][data-kind="issue"]:visible');
  await expect(cause).toContainText("#491 Paid twice for one order", { timeout: 2 * BEAT_MS });
  await expect(page.getByText("A second click pays again.").first()).toBeVisible();
  await expect(page.getByTestId("bot-remember")).toContainText("Payment bugs come first.");
  await shot(page, "5-back");
  await expect.poll(() => issuer!.leftBots()[0]?.taken, { timeout: BEAT_MS }).toBe(false);
  // Its own again, and #491 is not sorted a second time.
  gh.set({ auth: true, issues: [[492, "The receipt has no date"], [491, "Paid twice for one order"], ...OLD] });
  await expect(cause).toHaveCount(2, { timeout: BEAT_MS });
  await expect(cause.last()).toContainText("#492 The receipt has no date");
  await openPage(page);
  await expect(page.getByTestId("bot-off-keeps")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("bot-off-needs")).toHaveCount(0);

  // It is to wait again: nothing is left there.
  await page.getByTestId("bot-off-waits").click();
  await expect.poll(() => issuer!.leftBots().length, { timeout: UI_MS }).toBe(0);
});
