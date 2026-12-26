// "Continue in the cloud": agents that work here go on there while the Mac is closed, and the morning
// after says what they came to. The cloud host is a real server (`helpers/cloud-box.ts`), as in
// cloud-5-composer; agents, Stripe and the sign-in page are stand-ins.
//
// How this can fail (written before the test):
// - the offer shows with no agent at work, or for a moment's answer;
// - the first time, the purchase does not lead back to the threads that should go;
// - a thread is cut in the middle of a step, or does not go on there;
// - "You can close your Mac" is said before every thread is there;
// - the sidebar does not say that a thread works elsewhere;
// - the morning shows without the Mac having been closed, or leaves out a thread;
// - finished work does not come back, or comes back without its changes.
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { type CloudBox, LOGIN_CODE, startCloudBox } from "./helpers/cloud-box";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { draftPanel } from "./helpers/phase10";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

/** The host is found, dialed, paired and handed the threads: several timers of a few seconds each. */
const HOST_MS = 90_000;
/** The offer waits until an agent has worked for a minute. */
const OFFER_MS = 90_000;

const instances: Instance[] = [];
let browser: CaptureBrowser | undefined;
let issuer: FakeIssuer | undefined;
let box: CloudBox | undefined;

test.afterEach(async () => {
  if (box !== undefined && test.info().status !== test.info().expectedStatus) await test.info().attach("cloud-host.log", { body: box.output(), contentType: "text/plain" });
  await disposeInstances(instances);
  await browser?.close().catch(() => undefined);
  await box?.stop().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  box = undefined;
  issuer = undefined;
});

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
const look = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

/** A signed-in Mac with one git project, cloud packages on sale, and links kept instead of opened. */
const open = async () => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  issuer.sellCloud();
  await a.app.evaluate(({ shell }) => {
    shell.openExternal = async () => undefined;
  });
  const draft = draftPanel(a.page);
  await expect(draft.getByTestId("draft-machine")).toHaveAttribute("data-place", "here", { timeout: UI_MS });
  return { a, page: a.page, issuer, draft };
};

const send = async (page: Page, text: string, worktree: boolean) => {
  const draft = draftPanel(page);
  await draft.getByTestId("composer-input").fill(text);
  if (worktree) await draft.getByTestId("composer-worktree-toggle").click();
  await draft.getByTestId("composer-send").click();
  await expect(page.getByTestId("thread-row-title").filter({ hasText: text })).toBeVisible({ timeout: UI_MS });
};

test("cloud6-night-first-time-move-morning-and-back", async () => {
  test.setTimeout(420_000);
  const { page, issuer } = await open();
  const card = page.getByTestId("night-card");
  await send(page, "night-long replies", true);
  await page.getByTestId("new-chat").click();
  await send(page, "night-long parser", true);
  // Not at once: a short answer never raises it.
  await expect(card).toHaveCount(0);
  await expect(card).toContainText("2 agents are working", { timeout: OFFER_MS });
  await shot(page, "1-card");

  // The first time: the same purchase window, then on to the threads.
  await card.getByTestId("night-continue").click();
  const cloud = page.getByTestId("cloud-window");
  await cloud.getByTestId("cloud-buy").click({ timeout: UI_MS });
  await expect(cloud).toHaveAttribute("data-step", "pay", { timeout: UI_MS });
  const host = issuer.payCloud();
  await look(page);
  box = await startCloudBox(issuer, host.hostId);
  const claude = page.locator('[data-testid="cloud-agent"][data-agent="claude"]');
  await claude.getByTestId("cloud-agent-sign-in").click({ timeout: HOST_MS });
  await claude.getByTestId("cloud-agent-code").fill(LOGIN_CODE, { timeout: HOST_MS });
  await claude.getByTestId("cloud-agent-connect").click();
  await cloud.getByTestId("cloud-first-thread").click({ timeout: HOST_MS });

  const night = page.getByTestId("night-window");
  await expect(night).toHaveAttribute("data-step", "choose", { timeout: UI_MS });
  await expect(night.getByTestId("night-row")).toHaveCount(2);
  await expect(night.getByTestId("night-move")).toHaveText("Move 2 threads");
  await expect(night).toContainText("Uses about 8 of your 150 hours", { timeout: UI_MS });
  // One left out, and back in.
  await night.getByTestId("night-pick").first().click();
  await expect(night.getByTestId("night-move")).toHaveText("Move 1 thread");
  await night.getByTestId("night-pick").first().click();
  await shot(page, "2-choose");
  await night.getByTestId("night-move").click();
  await expect(night).toHaveAttribute("data-step", "moving", { timeout: UI_MS });
  await shot(page, "3-moving");
  await expect(night).toHaveAttribute("data-step", "done", { timeout: HOST_MS });
  await expect(night).toContainText("All 2 threads are working in the cloud.");
  await shot(page, "4-done");
  await night.getByTestId("night-done").click();
  await expect(card).toHaveCount(0);
  await shot(page, "5-sidebar");

  // The Mac was closed for a while (its last sign of life is moved back), then opened again.
  await expect(page.getByTestId("home-morning")).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem("aftermath.night.open-at", String(Date.now() - 60 * 60_000)));
  await page.reload();
  await page.getByTestId("new-chat").click();
  const morning = page.getByTestId("home-morning").filter({ visible: true });
  await expect(morning.getByTestId("night-row")).toHaveCount(2, { timeout: UI_MS });
  await shot(page, "6-morning");
  await expect(morning.getByTestId("morning-review").filter({ hasText: "Review" })).toHaveCount(2, { timeout: HOST_MS });
  await expect(morning.locator('[data-state="back"]')).toHaveCount(2, { timeout: HOST_MS });
  await expect(morning).toContainText("Replies now appear word by word");
  await shot(page, "7-morning-back");

  // Reviewed: the thread is here with its changes, and its line is gone.
  await morning.getByTestId("morning-review").first().click();
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  const banner = panel.getByTestId("thread-move-banner");
  await expect(banner).toHaveAttribute("data-state", "back", { timeout: UI_MS });
  await expect(banner).toContainText("The branch and 1 changed file are here", { timeout: UI_MS });
  await shot(page, "8-thread-back");
  await banner.getByTestId("thread-back-review").click();
  await expect(banner).toHaveCount(0);
  await expect(panel).toContainText("app.ts");
  await shot(page, "9-review");
});
