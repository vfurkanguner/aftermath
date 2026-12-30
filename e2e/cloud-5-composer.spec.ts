// A thread started on Aftermath Cloud, from the composer to its first answer. The cloud host is a real
// one: the headless server the image runs, with its own HOME, data dir and ports, reporting to the fake
// account server with its control token (`helpers/cloud-box.ts`). Agents are scripted; Stripe and the
// agent's sign-in page are stand-ins.
//
// How this can fail (written before the test):
// - buying from the composer loses the project or the typed message;
// - the owner's Mac never finds the new host, or the host does not know whose it is;
// - a message sent while the host starts is lost, sent twice, or runs on this Mac;
// - the thread starts before its agent is connected, or never starts after;
// - what the thread does there is not seen here, a message or Stop does not reach it;
// - a file, the permission mode or a page made there stays on one side only;
// - GitHub is connected without being asked, or the press does not reach the host;
// - its terminal, files or dev server are this Mac's, or none; or looking at them wakes a sleeping host;
// - a page server that stopped there leaves no way to start it, or its card says what is not so;
// - it does not come back, or comes back without what was said there.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { type CloudBox, fakeGh, LOGIN_CODE, startCloudBox } from "./helpers/cloud-box";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { draftPanel } from "./helpers/phase10";
import { openColumn } from "./helpers/phase11";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { FIXTURES_DIR } from "./helpers/project";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

/** The host is found, dialed, paired and handed the thread: several timers of a few seconds each. */
const HOST_MS = 60_000;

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

/** A tool of the thread in front, in the side panel. */
const openTool = async (page: Page, kind: string) => {
  await openColumn(page);
  if ((await page.getByTestId("side-kind-card").count()) === 0) await page.getByTestId("side-new-tab").click();
  await page.locator(`[data-testid="side-kind-card"][data-kind="${kind}"]`).click();
};

/** A signed-in Mac with one git project, cloud packages on sale, and links kept instead of opened. */
const open = async (gh?: string) => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: { ...accountEnv(issuer), ...(gh === undefined ? {} : { AFTERMATH_TEST_GH_BIN: gh }) } });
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

/** Picks Aftermath Cloud in the composer and pays for the package. */
const buy = async (page: Page, issuer: FakeIssuer) => {
  await draftPanel(page).getByTestId("draft-machine").click();
  await shot(page, "1-pick");
  await page.getByTestId("draft-machine-cloud").click();
  const cloud = page.getByTestId("cloud-window");
  await expect(cloud.getByTestId("cloud-buy")).toHaveText("Start for $20 a month", { timeout: UI_MS });
  await shot(page, "2-package");
  await cloud.getByTestId("cloud-buy").click();
  await expect(cloud).toHaveAttribute("data-step", "pay", { timeout: UI_MS });
  const host = issuer.payCloud();
  await look(page);
  await expect(cloud).toHaveAttribute("data-step", "start", { timeout: 20_000 });
  await shot(page, "3-start");
  return { cloud, host };
};

const signIn = async (page: Page) => {
  const claude = page.locator('[data-testid="cloud-agent"][data-agent="claude"]');
  await claude.getByTestId("cloud-agent-sign-in").click({ timeout: HOST_MS });
  await claude.getByTestId("cloud-agent-code").fill(LOGIN_CODE, { timeout: HOST_MS });
  await shot(page, "4-sign-in");
  await claude.getByTestId("cloud-agent-connect").click();
  await expect(claude).toHaveAttribute("data-state", "connected", { timeout: HOST_MS });
};

test("cloud5-composer-buy-connect-first-thread-and-back", async () => {
  test.setTimeout(240_000);
  const gh = fakeGh();
  const { a, page, issuer, draft } = await open(gh);
  await draft.getByTestId("composer-input").fill("echo Fix the checkout total");
  const { cloud, host } = await buy(page, issuer);

  // The host reports in: the window goes on to the agents by itself.
  box = await startCloudBox(issuer, host.hostId, gh);
  await expect(cloud).toHaveAttribute("data-step", "agents", { timeout: HOST_MS });
  // One thing to do: connect the agent it was written to. Nothing is offered that can't be done yet.
  await expect(cloud).toContainText("Connect Claude");
  await expect(cloud.getByTestId("cloud-first-thread")).toHaveCount(0);
  await expect(cloud.getByTestId("cloud-agents-later")).toBeVisible();
  await expect(cloud.getByTestId("cloud-scene-now")).toHaveAttribute("aria-label", /Waits for Claude/);
  await shot(page, "4-agents");
  // GitHub: with no sign-in on this Mac it says what to do; with one, a press hands it to the host.
  const github = cloud.getByTestId("cloud-github");
  await github.getByTestId("cloud-github-connect").click({ timeout: HOST_MS });
  await expect(github.getByTestId("cloud-github-error")).toContainText("gh auth login", { timeout: UI_MS });
  const token = "gho_abcdefghijklmnopqrstuvwxyz";
  writeFileSync(join(a.home, "gh-token"), token);
  expect(existsSync(join(box.home, "gh-token"))).toBe(false);
  await github.getByTestId("cloud-github-connect").click();
  await expect(github).toHaveAttribute("data-state", "connected", { timeout: UI_MS });
  await expect(github).toContainText("Signed in as ada");
  expect(readFileSync(join(box.home, "gh-token"), "utf8").trim()).toBe(token);
  await shot(page, "4-github");
  await signIn(page);
  await expect(cloud.getByTestId("cloud-first-thread")).toBeEnabled({ timeout: UI_MS });
  await expect(cloud).toContainText("echo Fix the checkout total");
  await shot(page, "5-ready");
  await cloud.getByTestId("cloud-first-thread").click();

  // The thread runs there and is read here.
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  await expect(panel).toContainText("You said: echo Fix the checkout total", { timeout: HOST_MS });
  const banner = panel.getByTestId("thread-move-banner");
  await expect(panel.getByTestId("thread-runs-there")).toBeVisible({ timeout: HOST_MS });
  // Done, with nothing for the person to do: no box over the composer.
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await expect(banner).toHaveCount(0);
  await shot(page, "6-answered");

  // A second message goes there too; Stop reaches a turn that would never end.
  await panel.getByTestId("composer-input").fill("hang on this one");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("composer-stop")).toBeVisible({ timeout: HOST_MS });
  await shot(page, "7-working");
  // One sent meanwhile waits there; the Stop pauses that queue, and only the next message lifts it.
  await panel.getByTestId("composer-input").fill("echo Waited there");
  await panel.getByTestId("composer-input").press("Enter");
  await expect(panel.getByTestId("composer-input")).toHaveText("", { timeout: HOST_MS });
  await panel.getByTestId("composer-stop").click();
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });

  // What the agent asks there is answered here, on the card a thread of this Mac gets.
  await panel.getByTestId("composer-input").fill("cloud-ask");
  await panel.getByTestId("composer-send").click();
  await expect(panel).toContainText("You said: echo Waited there", { timeout: HOST_MS });
  const ask = panel.getByTestId("pending-approvals");
  await expect(ask.getByTestId("approval-approve")).toBeVisible({ timeout: HOST_MS });
  await expect(banner).toHaveCount(0);
  await shot(page, "7-asks");
  // The bell has it as well, with what it wants to do, and answers it there.
  await expect(page.getByTestId("sidebar-needs-you-count")).toHaveText("1", { timeout: HOST_MS });
  await page.getByTestId("sidebar-needs-you").click();
  await page.getByTestId("sidebar-needs-you-item").getByTestId("sidebar-needs-you-action").click();
  await expect(page.getByTestId("sidebar-needs-you-ask")).toBeVisible();
  await shot(page, "7-bell");
  await page.getByTestId("sidebar-needs-you-allow").click();
  await expect(page.getByTestId("sidebar-needs-you-count")).toHaveCount(0, { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await expect(ask).toHaveCount(0);

  // A turn that failed there goes on there from its card, not in this Mac's queue.
  await panel.getByTestId("composer-input").fill("turn-fail-once");
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("turn-retry")).toBeVisible({ timeout: HOST_MS });
  await expect(banner).toHaveCount(0);
  await shot(page, "7-failed");
  await panel.getByTestId("turn-retry").click();
  await expect(panel).toContainText("Recovered: the tabs are in.", { timeout: HOST_MS });
  await expect(panel.getByTestId("queued-messages")).toHaveCount(0);
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });

  // A file goes there with its message, and shows here as this Mac's own.
  await panel.getByTestId("attach-input").setInputFiles({ name: "data.json", mimeType: "application/json", buffer: Buffer.from('{ "hello": "world" }') });
  await expect(panel.locator('[data-testid="attachment-chip"][data-state="ready"]')).toHaveCount(1, { timeout: UI_MS });
  await panel.getByTestId("composer-input").fill("see-attachments");
  // It shows at once, before that machine has it, and never twice.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { leaving: string[] }).leaving = seen;
    new MutationObserver(() => {
      const row = document.querySelector('[data-testid="message-leaving"]');
      if (row !== null && seen.at(-1) !== row.textContent) seen.push(row.textContent ?? "");
    }).observe(document.body, { childList: true, subtree: true });
  });
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("message-assistant").last()).toContainText("Received data.json application/json 20B", { timeout: HOST_MS });
  await expect(panel.getByTestId("message-file")).toHaveCount(1);
  await expect(panel.getByTestId("message-leaving")).toHaveCount(0);
  const leaving = await page.evaluate(() => (window as unknown as { leaving: string[] }).leaving);
  expect(leaving.some((text) => text.includes("data.json") && text.includes("see-attachments"))).toBe(true);
  await panel.getByTestId("message-file-preview").click();
  await expect(panel.getByTestId("message-file-preview-text")).toContainText('"hello": "world"', { timeout: UI_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await shot(page, "7-file");

  // The mode picked here holds there: an edit in its own folder is asked for now, which Auto does not.
  await panel.getByTestId("permission-toggle").click();
  await expect(panel.getByTestId("permission-toggle")).toHaveText("Ask", { timeout: UI_MS });
  await panel.getByTestId("composer-input").fill("card-write");
  await panel.getByTestId("composer-send").click();
  await ask.getByTestId("approval-approve").click({ timeout: HOST_MS });
  await expect(ask).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await expect(panel.getByTestId("permission-toggle")).toHaveText("Ask");

  writeFileSync(
    join(box.home, "site.cjs"),
    'require("node:http").createServer((_q, s) => { s.setHeader("content-type", "text/html"); s.end("<title>Site from there</title>Hello"); }).listen(0, "127.0.0.1", function () { console.log("site is up on " + this.address().port); });',
  );
  // A terminal there: what is typed runs on that machine, in the thread's folder.
  await openTool(page, "terminal");
  const terminal = page.locator(".xterm-screen").filter({ visible: true }).last();
  await terminal.click({ timeout: HOST_MS });
  await page.keyboard.type('echo "made by hand" > by-hand.txt; echo "home:$HOME"');
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows").filter({ visible: true }).last()).toContainText(`home:${box.home}`, { timeout: HOST_MS });
  await page.keyboard.type(`"${process.execPath}" "${join(box.home, "site.cjs")}"`);
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows").filter({ visible: true }).last()).toContainText("site is up", { timeout: HOST_MS });
  const port = /site is up on (\d+)/.exec(await page.locator(".xterm-rows").filter({ visible: true }).last().innerText())?.[1];
  expect(port).toBeDefined();
  await shot(page, "7-terminal");

  // Under the turn that changed a file: its dev server opens in this Mac's browser, through the link.
  const tryIt = panel.getByTestId("turn-try");
  await expect(async () => {
    await look(page);
    await expect(tryIt).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: HOST_MS });
  await tryIt.click();
  await expect(page.getByTestId("browser-title")).toHaveText("Site from there", { timeout: HOST_MS });
  await shot(page, "7-try-it");

  // A `localhost` address written there is that machine's: it opens here the same way.
  await page.locator('[data-testid="side-tab"][data-kind="browser"]').click();
  await page.keyboard.press("Meta+w");
  await expect(page.locator('[data-testid="side-tab"][data-kind="browser"]')).toHaveCount(0, { timeout: UI_MS });
  await panel.getByTestId("composer-input").fill(`echo [the site](http://127.0.0.1:${port}/there)`);
  await panel.getByTestId("composer-send").click();
  await panel.getByTestId("link-there").last().click({ timeout: HOST_MS });
  await expect(page.getByTestId("browser-title")).toHaveText("Site from there", { timeout: HOST_MS });
  await expect(page.getByTestId("browser-address")).toHaveValue(`http://127.0.0.1:${port}/there`);
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });

  // Its files: the one made by hand, changed and saved there.
  await openTool(page, "editor");
  await page.locator('[data-testid="editor-tree-row"][data-path="by-hand.txt"]').click({ timeout: HOST_MS });
  const code = page.locator('[data-testid="editor-code"] .cm-content');
  await expect(code).toContainText("made by hand", { timeout: HOST_MS });
  await code.click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.type("and here");
  await page.keyboard.press("Meta+s");
  await expect(page.locator('[data-testid="editor-doc-tab"][data-path="by-hand.txt"]')).toHaveAttribute("data-dirty", "false", { timeout: HOST_MS });
  await shot(page, "7-editor");
  await page.locator('[data-testid="side-tab"][data-kind="terminal"]').click();
  await terminal.click();
  await page.keyboard.press("Control+c");
  await page.keyboard.type("cat by-hand.txt");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows").filter({ visible: true }).last()).toContainText("and here", { timeout: HOST_MS });

  // A page made there opens here.
  await panel.getByTestId("composer-input").fill("cloud-page");
  await panel.getByTestId("composer-send").click();
  await ask.getByTestId("approval-approve").click({ timeout: HOST_MS });
  const made = panel.getByTestId("artifact-card");
  await expect(made).toContainText("Slow tests", { timeout: HOST_MS });
  await expect(made).toBeEnabled();
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await made.click();
  await expect(page.getByTestId("artifact-view")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("artifact-view").frameLocator("iframe").getByText("Version one")).toBeVisible({ timeout: UI_MS });
  await shot(page, "7-page");

  // Back on this Mac, with everything said there.
  await panel.getByTestId("thread-runs-there").click();
  await page.getByTestId("thread-move-bring-back").click();
  await expect(panel.getByTestId("thread-runs-there")).toHaveCount(0, { timeout: HOST_MS });
  await expect(panel.getByTestId("composer-input")).toBeEditable({ timeout: HOST_MS });
  await expect(panel).toContainText("You said: echo Fix the checkout total");
  await panel.getByTestId("composer-input").fill("echo Now here");
  await panel.getByTestId("composer-send").click();
  await expect(panel).toContainText("You said: echo Now here", { timeout: HOST_MS });
  // The line about the move sits in the turn before: no empty message, nothing left working.
  await expect(panel.getByTestId("message-user")).toHaveCount(11);
  await shot(page, "8-back");
});

test("cloud5-composer-send-while-it-starts", async () => {
  test.setTimeout(240_000);
  const { page, issuer, draft } = await open();
  await draft.getByTestId("composer-input").fill("echo Sent early");
  const { cloud, host } = await buy(page, issuer);
  await cloud.getByTestId("cloud-keep-working").click();
  await expect(cloud).toHaveCount(0, { timeout: UI_MS });

  // The composer says it starts and still takes the message, which waits.
  await expect(draft.getByTestId("draft-place-starting")).toBeVisible({ timeout: UI_MS });
  await expect(draft.getByTestId("composer-input")).toContainText("echo Sent early");
  await shot(page, "4-starting");
  await draft.getByTestId("composer-send").click();
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  await expect(panel.getByTestId("thread-first-message")).toContainText("echo Sent early", { timeout: UI_MS });
  const banner = panel.getByTestId("thread-move-banner");
  await expect(banner).toHaveAttribute("data-state", "waits-host", { timeout: UI_MS });
  // The composer stays: typing goes on, sending waits.
  const input = panel.getByTestId("composer-input");
  await input.fill("typed meanwhile");
  await expect(panel.getByTestId("composer-send")).toBeDisabled();
  await input.press("Enter");
  await expect(input).toHaveValue("typed meanwhile");
  await shot(page, "5-waits-host");

  // It is up, with no agent connected: the thread asks for that, and goes on by itself after.
  box = await startCloudBox(issuer, host.hostId);
  await expect(banner).toHaveAttribute("data-state", "waits-agent", { timeout: HOST_MS });
  await shot(page, "6-waits-agent");
  await banner.getByTestId("thread-move-connect").click();
  await signIn(page);
  await page.getByTestId("cloud-window").getByTestId("cloud-first-thread").click();
  await expect(panel).toContainText("You said: echo Sent early", { timeout: HOST_MS });
  await expect(panel.getByTestId("thread-runs-there")).toBeEnabled({ timeout: HOST_MS });
  await expect(banner).toHaveCount(0);
  await expect(input).toHaveValue("typed meanwhile");
  await expect(panel.getByRole("log").getByText("echo Sent early", { exact: true })).toHaveCount(1);
  await shot(page, "7-answered");

  // That machine is gone and does not wake: the message shows at once with its agent at work, then says it
  // was not sent. It can be tried again, or taken back to be changed, in front of what was typed since.
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  issuer.setCloudHost("owner", { ...issuer.cloudHosts().find((h) => h.hostId === host.hostId)!, held: "hours" });
  await box.stop();
  await panel.getByTestId("composer-input").fill("echo Into the void");
  await panel.getByTestId("composer-send").click();
  const leaving = panel.getByTestId("message-leaving");
  await expect(leaving).toContainText("echo Into the void", { timeout: 1_000 });
  await expect(panel.getByTestId("turn-activity")).toContainText("Thinking", { timeout: 1_000 });
  await shot(page, "8-thinking");
  const failed = leaving.getByTestId("message-not-sent");
  await expect(failed).toContainText("Not sent.", { timeout: HOST_MS });
  await expect(panel.getByTestId("turn-running")).toHaveCount(0);
  await shot(page, "9-not-sent");
  await failed.getByTestId("message-not-sent-retry").click();
  await expect(panel.getByTestId("turn-running")).toHaveCount(1);
  await expect(failed).toContainText("Not sent.", { timeout: HOST_MS });
  // Closed and opened again: another composer takes it back.
  await page.getByTestId("dock-tab-close").filter({ visible: true }).first().click();
  await expect(page.getByTestId("message-not-sent")).toHaveCount(0);
  await page.getByTestId("thread-row").filter({ hasText: "echo Sent early" }).first().click();
  await expect(failed).toContainText("Not sent.", { timeout: UI_MS });
  await panel.getByTestId("composer-input").fill("typed since");
  await failed.getByTestId("message-not-sent-edit").click();
  await expect(leaving).toHaveCount(0);
  await expect(panel.getByTestId("composer-input")).toHaveValue("echo Into the void\n\ntyped since");

  // Asleep, with hours again: it is woken as the next message is written, before it is sent.
  issuer.setCloudHost("owner", { ...issuer.cloudHosts().find((h) => h.hostId === host.hostId)!, state: "asleep", held: undefined });
  const wakes = issuer.cloudWakes().length;
  // Its terminal says so and wakes nothing by itself: that is a press.
  await openTool(page, "terminal");
  const gate = page.getByTestId("there-gate");
  await expect(gate).toHaveAttribute("data-state", "asleep", { timeout: HOST_MS });
  await expect(gate.getByTestId("there-gate-wake")).toBeVisible();
  await shot(page, "10-asleep");
  expect(issuer.cloudWakes()).toHaveLength(wakes);
  await expect(async () => {
    await panel.getByTestId("composer-input").fill("");
    await panel.getByTestId("composer-input").fill("echo Wake up while I write");
    expect(issuer.cloudWakes().slice(wakes)).toEqual([host.hostId]);
  }).toPass({ timeout: HOST_MS });
  await panel.getByTestId("composer-input").fill("echo Wake up while I write this");
  expect(issuer.cloudWakes().slice(wakes)).toEqual([host.hostId]);
});

test("cloud5-composer-cancel-while-it-starts", async () => {
  test.setTimeout(120_000);
  const { page, issuer, draft } = await open();
  await draft.getByTestId("composer-input").fill("echo Changed my mind");
  const { cloud } = await buy(page, issuer);
  await cloud.getByTestId("cloud-keep-working").click();
  await draft.getByTestId("composer-send").click();
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  await expect(panel.getByTestId("thread-move-banner")).toHaveAttribute("data-state", "waits-host", { timeout: UI_MS });
  const input = panel.getByTestId("composer-input");
  await input.fill("typed meanwhile");
  await panel.getByTestId("thread-move-cancel").click();

  // It rests on this Mac: the message waits to be sent, and what was typed is still there.
  await expect(panel.getByTestId("thread-move-banner")).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("queued-messages")).toContainText("echo Changed my mind", { timeout: UI_MS });
  await expect(input).toHaveValue("typed meanwhile");
  await expect(panel.getByTestId("composer-send")).toBeEnabled({ timeout: UI_MS });
  await shot(page, "6-cancelled");
});

test("cloud5-composer-host-that-does-not-start", async () => {
  test.setTimeout(120_000);
  const { page, issuer, draft } = await open();
  await draft.getByTestId("composer-input").fill("echo Never there");
  const { cloud, host } = await buy(page, issuer);
  issuer.setCloudHost("owner", { ...host, state: "wake_failed", stateDetail: "It did not start within 10 minutes." });
  await look(page);
  await expect(cloud).toHaveAttribute("data-step", "failed", { timeout: HOST_MS });
  // It says so everywhere, and nothing goes on as if it still started.
  await expect(cloud).toContainText("Your cloud host didn’t start");
  await expect(cloud).not.toContainText(/is starting|We tell you when/);
  await shot(page, "4-failed");
  await cloud.getByTestId("cloud-open-machines").click();
  await expect(cloud).toHaveCount(0, { timeout: UI_MS });
  await expect(page.locator(`[data-testid="machine-row"][data-cloud-state="wake_failed"]`)).toBeVisible({ timeout: UI_MS });
  await shot(page, "5-machines");
});

// Catches the chat that jumps up when a message is sent: the message left the list a moment before its
// turn came, the chat got shorter, and the view stopped following it.
test("cloud5-sent-message-stays-in-view", async () => {
  test.setTimeout(240_000);
  const { page, issuer, draft } = await open();
  await draft.getByTestId("composer-input").fill(`echo first ${"long words here ".repeat(300)}`);
  const { cloud, host } = await buy(page, issuer);
  box = await startCloudBox(issuer, host.hostId);
  await signIn(page);
  await cloud.getByTestId("cloud-first-thread").click({ timeout: HOST_MS });
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  await expect(panel).toContainText("You said: echo first", { timeout: HOST_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await panel.getByTestId("composer-input").fill(`echo again ${"more words to say ".repeat(120)}`);
  await page.evaluate(() => {
    type Watch = { seen: Set<string>; away: number; since: number | null; down: number; top: number | null; on: boolean };
    const w: Watch = { seen: new Set(), away: 0, since: null, down: 0, top: null, on: true };
    (window as unknown as { watch: Watch }).watch = w;
    const turns = (): number => document.querySelectorAll("[data-turn-key]").length;
    const before = turns();
    const tick = (): void => {
      const list = [...document.querySelectorAll<HTMLElement>('[role="log"] > :first-child')].find((e) => e.clientHeight > 0);
      if (list !== undefined) {
        const leaving = document.querySelector('[data-testid="message-leaving"]') !== null;
        if (leaving) w.seen.add("leaving");
        else if (turns() > before) w.seen.add("turn");
        else if (w.seen.has("leaving")) w.seen.add("gone");
        const now = performance.now();
        if (list.scrollHeight - list.clientHeight - list.scrollTop <= 40) w.since = null;
        else w.away = Math.max(w.away, now - (w.since ??= now));
        // Until its answer the message only goes up: becoming its turn does not move it.
        const sent = [...list.querySelectorAll(".is-user")].filter((e) => e.textContent!.includes("echo again")).at(-1);
        if (sent !== undefined && list.querySelector('[data-testid="turn-running"]') !== null) {
          const { top } = sent.getBoundingClientRect();
          if (w.top !== null) w.down = Math.max(w.down, top - w.top);
          w.top = top;
        }
      }
      if (w.on) requestAnimationFrame(tick);
    };
    tick();
  });
  await panel.getByTestId("composer-input").press("Enter");
  await expect(panel).toContainText("You said: echo again", { timeout: HOST_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  const { seen, away, down } = await page.evaluate(() => {
    const { watch } = window as unknown as { watch: { seen: Set<string>; away: number; down: number; on: boolean } };
    watch.on = false;
    return { seen: [...watch.seen], away: watch.away, down: watch.down };
  });
  // On its way, then its turn, and never neither.
  expect(seen).toEqual(["leaving", "turn"]);
  expect(away).toBeLessThan(1_000);
  expect(down).toBeLessThan(2);
});

// On this Mac: the composer that empties gets shorter, the browser moves the view back for it, and the
// list took that for the reader scrolling up: the message stayed below the view.
test("cloud5-long-message-here-comes-into-view", async () => {
  test.setTimeout(120_000);
  const { page } = await open();
  await page.getByTestId("new-chat").click();
  const chat = draftPanel(page);
  await chat.getByTestId("draft-machine").click();
  await page.locator('[data-testid^="draft-machine-"]').filter({ hasText: /This Mac/ }).first().click();
  await page.keyboard.press("Escape");
  await chat.getByTestId("composer-input").fill(`echo first ${"long words here ".repeat(150)}`);
  await chat.getByTestId("composer-send").click();
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  await expect(panel).toContainText("You said: echo first", { timeout: HOST_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await panel.getByTestId("composer-input").fill(`echo again ${"more words to say ".repeat(30)}`);
  await panel.getByTestId("composer-input").press("Enter");
  await expect(panel).toContainText("You said: echo again", { timeout: HOST_MS });
  await expect(panel.getByTestId("message-user").last()).toBeInViewport({ ratio: 0.99, timeout: UI_MS });
});

// The page server an agent runs there: a card says how it is, stops it, starts it again through the
// agent and opens its page here.
test("cloud5-page-server-stops-starts-and-sleeps", async () => {
  test.setTimeout(240_000);
  const { page, issuer, draft } = await open();
  await draft.getByTestId("composer-input").fill("cloud-serve");
  const { cloud, host } = await buy(page, issuer);
  // Its second script starts with the word the board's note on an ended job puts before the message.
  box = await startCloudBox(issuer, host.hostId, undefined, join(FIXTURES_DIR, "cloud-server"));
  await signIn(page);
  await cloud.getByTestId("cloud-first-thread").click({ timeout: HOST_MS });
  const panel = page.getByTestId("chat-panel").filter({ visible: true }).last();
  const server = panel.getByTestId("server-card");
  await expect(server).toHaveAttribute("data-state", "running", { timeout: HOST_MS });
  await expect(server.getByTestId("server-open")).toBeVisible();
  await expect(server).toHaveCount(1);
  await shot(page, "1-running");

  await server.getByTestId("server-stop").click();
  await expect(server).toHaveAttribute("data-state", "stopped", { timeout: HOST_MS });
  await shot(page, "2-stopped");

  await server.getByTestId("server-start").click();
  // At once, with what was said in the chat; then in the turn it started.
  await expect(panel.getByTestId("message-leaving")).toContainText("Start the page server again", { timeout: 1_000 });
  await expect(server.first()).toHaveAttribute("data-state", "starting", { timeout: 1_000 });
  await expect(server.getByTestId("server-cancel")).toBeVisible({ timeout: HOST_MS });
  await shot(page, "3-starting");
  await expect(server).toHaveAttribute("data-state", "running", { timeout: HOST_MS });
  await expect(panel.getByTestId("message-user").last()).toContainText("Start the page server again in the background: Serve the page");
  await server.getByTestId("server-open").click();
  await expect(page.getByTestId("browser-title")).toHaveText("Served there", { timeout: HOST_MS });
  await shot(page, "4-open");

  issuer.setCloudHost("owner", { ...issuer.cloudHosts().find((h) => h.hostId === host.hostId)!, state: "asleep" });
  await expect(async () => {
    await look(page);
    await expect(server).toHaveAttribute("data-state", "asleep", { timeout: 1_000 });
  }).toPass({ timeout: HOST_MS });
  await expect(server.getByTestId("server-start")).toHaveText("Wake and start");
  await shot(page, "5-asleep");

  // Pressed while it sleeps: it is woken, and what was said waits above the composer, which says so.
  box.freeze(true);
  await server.getByTestId("server-start").click();
  const waiting = panel.getByTestId("queued-message-leaving");
  await expect(waiting).toContainText("Start the page server again", { timeout: 1_000 });
  await expect(panel.getByTestId("queue-waking")).toContainText("Waking");
  await expect(server).toContainText("Waking", { timeout: 1_000 });
  await expect(panel.getByTestId("message-leaving")).toHaveCount(0);
  // Two more go behind it; one is taken back to be changed, one is dropped.
  const input = panel.getByTestId("composer-input");
  for (const words of ["echo changed my mind", "echo not this one"]) {
    await input.fill(words);
    await input.press("Enter");
  }
  await expect(waiting).toHaveCount(3);
  await shot(page, "6-waking");
  await waiting.nth(2).getByTestId("queued-message-remove").click();
  await waiting.nth(1).getByTestId("queued-message-edit").click();
  await expect(waiting).toHaveCount(1);
  await expect(input).toHaveValue("echo changed my mind");
  await waiting.getByTestId("queued-message-remove").click();
  await expect(waiting).toHaveCount(0);
  await expect(server.getByTestId("server-start")).toBeEnabled();
  // Sent while it sleeps, it is said once that machine is up; the ones taken back never are.
  await input.press("Enter");
  await expect(waiting).toContainText("echo changed my mind");
  const said = await panel.getByTestId("message-user").count();
  box.freeze(false);
  issuer.setCloudHost("owner", { ...issuer.cloudHosts().find((h) => h.hostId === host.hostId)!, state: "running" });
  await expect(panel).toContainText("You said: echo changed my mind", { timeout: HOST_MS });
  await expect(panel.getByTestId("queued-messages")).toHaveCount(0, { timeout: HOST_MS });
  await expect(panel.getByTestId("composer-stop")).toHaveCount(0, { timeout: HOST_MS });
  await expect(panel.getByTestId("message-user")).toHaveCount(said + 1);
  await shot(page, "7-up");
});
