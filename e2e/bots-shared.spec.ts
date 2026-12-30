// A bot shared with someone, between two real apps: the owner's, and theirs with the owner's window.
//
// How this can fail (written before the test):
// - someone who has the project sees the bot before it is shared, or its job and memory after;
// - what they write does not reach it, or does not say who wrote it;
// - what they ask it to change happens without the owner's yes, or the owner cannot tell who asks;
// - taking it back leaves the owner's card, or it goes through anyway;
// - once removed they still have it.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { type CaptureBrowser, captureBrowser } from "./helpers/auth-browser";
import { OLD, standInGh } from "./helpers/bot-gh";
import { stopAll as stopDnsSd } from "./helpers/dns-sd";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { p11, setWindowSize, WIDE_WINDOW } from "./helpers/phase11";
import { disposeInstances, type Instance, type InstanceName, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, openRemoteWindow, pair, signInAccount, turnOn } from "./helpers/phase14-pairing";
import { addProjectRpc } from "./helpers/phase9";
import { target } from "./helpers/target";

const { screenshot } = p11;
const FIXTURES = fileURLToPath(new URL("./fixtures/agent/bots", import.meta.url));
let live: Instance[] = [];
let issuer: FakeIssuer | null = null;
let browser: CaptureBrowser | null = null;
const dirs: string[] = [];
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");
test.afterEach(async () => {
  await disposeInstances(live.splice(0));
  await browser?.close();
  await issuer?.close();
  await stopDnsSd();
  [browser, issuer] = [null, null];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const line = (page: Page) => page.getByTestId("bot-row").getByTestId("bot-row-line");
const say = async (page: Page, words: string) => {
  const box = page.locator('[data-testid="composer-input"]:visible');
  await box.fill(words);
  await box.press("Enter");
};

test("a-bot-shared-with-someone-waits-for-its-owner", async () => {
  test.setTimeout(240_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const auth = { issuer, browser };
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-e2e-bots-"));
  dirs.push(scratch);
  const dnsSd = join(scratch, "dns-sd");
  writeFileSync(dnsSd, `#!/bin/sh\necho "12:00:00.000  Got a reply for service $2.$3.: Name now registered and active"\nexec sleep 600\n`, { mode: 0o755 });
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const gh = standInGh(dirs);
  gh.set({ auth: true, issues: OLD });
  const launch = (name: InstanceName) =>
    launchInstance(name, { env: { ...accountEnv(issuer!), AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_GH_BIN: gh.bin, AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", AFTERMATH_TEST_DNS_SD: dnsSd, AFTERMATH_TEST_BONJOUR_TYPE: type } });
  const [a, c] = (live = await Promise.all([launch("A"), launch("C")])) as [Instance, Instance];
  await signInAccount(auth, a, "owner");
  await signInAccount(auth, c, "ayse");
  const host = await turnOn(a);
  const projectId = await addProjectRpc(a.page, a.repo);
  await pair(auth, a, c, host, "ayse", [projectId]);
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);

  // The owner makes it.
  const { page } = a;
  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("new-bot-open").click();
  await page.getByTestId("new-bot-job").fill("Sort new issues. Label them, close the ones we already have, and tell me what matters.");
  await page.getByTestId("new-bot-job").press("Enter");
  await expect(page.getByTestId("bot-plan")).toBeVisible({ timeout: UI_MS });
  await say(page, "Otto");
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });
  await page.getByTestId("bot-start").click({ timeout: 30_000 });
  await page.getByTestId("bot-backlog-leave").click({ timeout: UI_MS });

  // Theirs shows nothing of it yet.
  const remote = await openRemoteWindow(c, host.hostId);
  await expect(remote.getByTestId("sidebar-recent").or(remote.getByTestId("sidebar-panel")).first()).toBeVisible({ timeout: UI_MS });
  await expect(remote.getByTestId("sidebar-list-bots")).toHaveCount(0);

  await page.getByTestId("bot-header-share").click();
  const share = page.getByTestId("bot-share");
  await expect(share.getByTestId("bot-share-seen")).toHaveText("Only you see it now");
  await expect(share.getByTestId("bot-share-candidate")).toHaveCount(1, { timeout: UI_MS });
  await screenshot(page, "bots", "share");
  await share.getByTestId("bot-share-find").fill("nobody@acme.com");
  await expect(share.getByTestId("bot-share-missing")).toBeVisible();
  await screenshot(page, "bots", "share-missing");
  await share.getByTestId("bot-share-find").fill("ay");
  await share.getByTestId("bot-share-invite").click();
  await expect(share.getByTestId("bot-share-person")).toHaveCount(1, { timeout: UI_MS });
  await expect(share.getByTestId("bot-share-seen")).toHaveText("Only these people see it");
  await share.getByTestId("bot-share-can").click();
  await screenshot(page, "bots", "share-people");
  await page.getByTestId("bot-share-work").click();
  await expect(share.getByTestId("bot-share-can")).toHaveText("Works with it", { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bot-header-people")).toBeVisible();

  // They have it now, and nothing to change it with.
  await remote.getByTestId("sidebar-list-bots").click({ timeout: UI_MS });
  await expect(remote.getByTestId("new-bot-open")).toHaveCount(0);
  await remote.getByTestId("bot-row").click();
  await expect(remote.getByTestId("bot-header-owner")).toBeVisible({ timeout: UI_MS });
  await expect(remote.getByTestId("bot-header-owner")).toContainText("Deniz's bot");
  await expect(remote.getByTestId("bot-header-edit")).toHaveCount(0);
  await expect(remote.getByTestId("bot-header-share")).toHaveCount(0);
  await say(remote, "Is dark mode on the receipt planned?");
  await expect(remote.getByText("Not yet. It is #483").first()).toBeVisible({ timeout: UI_MS });
  await expect(page.getByText("Not yet. It is #483").first()).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("bot-author").last()).toHaveText("Ayşe");

  // Taken back: nothing was closed.
  await say(remote, "Close it then.");
  await expect(remote.getByTestId("bot-waiting")).toContainText("Closing an issue needs a yes from the owner.", { timeout: UI_MS });
  await expect(line(remote)).toHaveText("Waiting for Deniz");
  await expect(page.getByTestId("bot-they-want")).toContainText("Ayşe wants to close #483", { timeout: UI_MS });
  await expect(page.getByTestId("bot-they-want")).toContainText("Dark mode on the receipt");
  await expect(line(page)).toHaveText("Ayşe wants to close #483");
  await screenshot(page, "bots", "they-want");
  await screenshot(remote, "bots", "waiting");
  await remote.getByTestId("bot-take-back").click();
  await expect(page.getByTestId("bot-they-want")).toHaveCount(0, { timeout: UI_MS });
  expect(gh.changes()).toBe("");
  // Sent before that turn is over, a message would wait behind the stopped one.
  await expect(remote.getByText("Stopped by Ayşe").first()).toBeVisible({ timeout: UI_MS });

  // Asked again, and the owner says yes.
  await say(remote, "Close it then.");
  await page.getByTestId("bot-they-want-yes").click({ timeout: UI_MS });
  await expect.poll(() => gh.changes(), { timeout: UI_MS }).toMatch(/^issue close 483/);
  await expect(remote.getByTestId("bot-waiting")).toHaveCount(0, { timeout: UI_MS });
  await expect(remote.getByText("That is settled.").first()).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "bots", "together");
  await screenshot(remote, "bots", "theirs");

  // Removed: it is gone there at once.
  await page.getByTestId("bot-header-share").click();
  await share.getByTestId("bot-share-can").click();
  await page.getByTestId("bot-share-remove").click();
  await expect(share.getByTestId("bot-share-seen")).toHaveText("Only you see it now", { timeout: UI_MS });
  await expect(remote.getByTestId("bot-row")).toHaveCount(0, { timeout: UI_MS });
  await expect(remote.getByTestId("sidebar-list-bots")).toHaveCount(0);
  await screenshot(remote, "bots", "removed");
});
