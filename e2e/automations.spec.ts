// Automations that start when something happens, on the real built app: the account's server is the
// real auth Worker's routes on an in-memory database (`helpers/fake-teams.ts`) with a stand-in
// Slack, and GitHub is a stand-in `gh`.
//
// How this can fail (written before the test):
// - Slack cannot be connected from the form, or its channel is not offered once it is;
// - someone else's message starts work without the owner's yes, or a yes starts nothing;
// - the thread does not say who asked, or its answer does not reach the Slack thread;
// - what was open before the automation starts work, or a new issue starts none;
// - a webhook's address refuses the secret the form shows, or takes a wrong one;
// - the first call does not show in the form, or starts work before there is an automation;
// - what came while the Mac slept starts by itself;
// - a lost connection or repository does not show on its row; a deleted one's address still answers.
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { type FakeTeams, SLACK_SIGNING } from "./helpers/fake-teams";
import { disposeTracker, newTracker, p11, setupP10, setWindowSize, UI_MS, WIDE_WINDOW } from "./helpers/phase11";
import type { Instance } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/automations");
const PROMPT = "Find the cause, fix it and open a pull request.";
const TICK = { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_SCHEDULER_TICK_MS: "500" };
const dirs: string[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  browser = undefined;
  issuer = undefined;
});
test.afterAll(() => writeReport());

const signedIn = async (): Promise<{ page: Page; teams: FakeTeams }> => {
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const a = await setupP10(tr, { ...accountEnv(issuer), ...TICK });
  await signInAccount({ issuer, browser }, a as unknown as Instance, "owner");
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  return { page: a.page, teams: issuer.teams! };
};
const newAutomation = async (page: Page, title: string) => {
  if ((await page.getByTestId("scheduled-panel").count()) === 0) await page.getByRole("button", { name: /^Automations/ }).first().click();
  await page.getByTestId("scheduled-new").first().click();
  const dialog = page.getByTestId("scheduled-dialog");
  await dialog.getByTestId("scheduled-title").fill(title);
  await dialog.getByTestId("scheduled-prompt").fill(PROMPT);
  await dialog.getByTestId("scheduled-trigger").locator('[data-value="event"]').click();
  return dialog;
};
const row = (page: Page, title: string) => page.getByTestId("scheduled-row").filter({ hasText: title });

test("slack-message-asks-first-and-is-answered", async () => {
  test.setTimeout(120_000);
  const { page, teams } = await signedIn();
  const dialog = await newAutomation(page, "Fix what people report");
  await screenshot(page, "automations", "choose");
  await expect(dialog.getByTestId("scheduled-save")).toBeDisabled();
  await dialog.getByTestId("event-slack").click();
  await expect(dialog.getByTestId("event-slack-connect")).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "automations", "slack-connect");
  await dialog.getByTestId("event-slack-connect").click();
  await expect(dialog).toContainText("Finish in your browser");
  await screenshot(page, "automations", "slack-waiting");

  // The browser's side: Slack sends it back with a code, the person says yes.
  const { url } = (await (await teams.api(FAKE_ACCOUNTS.owner.sub, "/hooks/slack/connect", "POST", {})).json()) as { url: string };
  const state = new URL(url).searchParams.get("state")!;
  const asked = await teams.open(`/slack/callback?${new URLSearchParams({ code: "c", state })}`);
  expect(await asked.text()).toContain(FAKE_ACCOUNTS.owner.email);
  await teams.open("/slack/callback", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: "c", state }).toString() });

  await dialog.getByTestId("event-channel").click({ timeout: UI_MS });
  await page.getByRole("option", { name: "bugs" }).click();
  await expect(dialog.getByTestId("event-ask-first")).toBeChecked();
  await screenshot(page, "automations", "slack");
  await dialog.getByTestId("scheduled-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(row(page, "Fix what people report")).toContainText("Slack, when someone mentions Aftermath in #bugs");

  // Hooks count from the second the automation was made.
  await page.waitForTimeout(1500);
  const say = async (user: string, text: string) => {
    const ts = `${(Date.now() / 1000).toFixed(6)}`;
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", authorizations: [{ user_id: "UBOT" }], event: { type: "app_mention", channel: "C1", user, ts, text } });
    const at = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", SLACK_SIGNING).update(`v0:${at}:${body}`).digest("hex")}`;
    expect((await teams.open("/slack/events", { method: "POST", headers: { "x-slack-request-timestamp": at, "x-slack-signature": signature }, body })).status).toBe(200);
    return ts;
  };
  const ts = await say("UMERT", "<@UBOT> Total is wrong when I add a coupon. It takes 10% off twice.");
  await expect(page.getByTestId("sidebar-needs-you")).toHaveAttribute("data-count", "1", { timeout: UI_MS });
  expect(teams.slackPosts).toEqual([]);
  await page.getByTestId("sidebar-needs-you").click();
  const waiting = page.getByTestId("needs-you-arrival");
  await expect(waiting).toContainText("Mert wants to start a thread");
  await screenshot(page, "automations", "ask-first");
  await waiting.getByTestId("needs-you-arrival-start").click();
  await expect.poll(() => teams.slackPosts, { timeout: 20_000 }).toMatchObject([{ channel: "C1", thread_ts: ts, text: "The coupon was taken off in two places. It now comes off once, and I added a test." }]);
  await page.keyboard.press("Escape");

  await row(page, "Fix what people report").getByTestId("scheduled-row-open").click();
  await expect(dialog.getByTestId("scheduled-history-from")).toContainText("Mert, “Total is wrong");
  await screenshot(page, "automations", "runs");
  await dialog.getByTestId("scheduled-history-open-chat").click();
  await expect(page.getByTestId("thread-source")).toContainText("Mert in #bugs");
  await expect(page.getByTestId("answered-in-slack")).toHaveText("Answered Mert in Slack", { timeout: UI_MS });
  await expect(page.getByTestId("message-user")).toBeHidden();
  await screenshot(page, "automations", "thread-slack");

  // Removed in Slack: its row says so.
  teams.sqlite.exec("DELETE FROM slack_workspaces");
  await page.getByRole("button", { name: /^Automations/ }).first().click();
  await expect(row(page, "Fix what people report")).toContainText("Slack signed you out", { timeout: UI_MS });
  await expect(row(page, "Fix what people report").getByTestId("scheduled-row-fix")).toHaveText("Connect again");
  await screenshot(page, "automations", "problems");
});

test("webhook-first-call-then-a-run-then-its-address-ends", async () => {
  test.setTimeout(120_000);
  const { page, teams } = await signedIn();
  const dialog = await newAutomation(page, "Read the crash report");
  await dialog.getByTestId("event-webhook").click();
  const url = (await dialog.getByTestId("event-webhook-url").textContent({ timeout: UI_MS }))!;
  expect(url).toMatch(/^https:\/\/hooks\.example\.test\/w\//);
  await dialog.getByRole("button", { name: "Show" }).click();
  const secret = (await dialog.getByTestId("event-webhook-secret").textContent())!;
  await screenshot(page, "automations", "webhook");
  const post = async (key: string, body: object) => (await teams.open(new URL(url).pathname, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).status;
  expect(await post("wrong", { title: "no" })).toBe(401);
  expect(await post(secret, { title: "Test call", project: "atlas-web", users: 14 })).toBeLessThan(300);
  await expect(dialog.getByTestId("event-first-call")).toContainText("Test call", { timeout: UI_MS });
  await screenshot(page, "automations", "webhook-received");
  await page.waitForTimeout(1100);
  await dialog.getByTestId("scheduled-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });

  await page.waitForTimeout(1500);
  expect(await post(secret, { title: "TypeError in total()", project: "atlas-web", users: 14 })).toBeLessThan(300);
  await expect(page.getByTestId("sidebar-recent")).toContainText("TypeError in total()", { timeout: 20_000 });
  await expect(page.getByTestId("sidebar-recent")).not.toContainText("Test call");
  await row(page, "Read the crash report").getByTestId("scheduled-row-open").click();
  await expect(dialog.getByTestId("scheduled-history-row")).toHaveCount(1);
  await dialog.getByTestId("scheduled-delete").click();
  await screenshot(page, "automations", "delete");
  await page.getByTestId("scheduled-delete-confirm").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("scheduled-row")).toHaveCount(0);
  await expect.poll(() => post(secret, {})).toBe(401);
  await page.getByTestId("sidebar-recent").getByText("TypeError in total()").first().click();
  await expect(page.getByTestId("thread-source")).toContainText("TypeError in total()", { timeout: UI_MS });
  await screenshot(page, "automations", "thread-webhook");
});

test("new-issue-asks-and-a-lost-repository-shows", async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  dirs.push(dir);
  const [bin, data] = [join(dir, "gh"), join(dir, "issues.json")];
  const issue = (number: number, title: string) => ({ number, title, url: `https://github.com/acme/atlas-web/issues/${number}`, body: "The page just reloads.", login: "lena-k", role: "COLLABORATOR", at: new Date().toISOString() });
  const issues = (list: object[] | null) => writeFileSync(data, JSON.stringify(list));
  issues([issue(317, "An old one")]);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
const list = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(data)}, "utf8"));
if (list === null) { process.stderr.write("gh: Not Found (HTTP 404)"); process.exit(1); }
if (args.startsWith("repo view")) process.stdout.write("acme/atlas-web\\n");
else if (args.includes("/labels")) process.stdout.write("bug\\nidea\\n");
else if (args.startsWith("api user")) process.stdout.write("ada\\n");
else if (args.includes("/issues?")) process.stdout.write(JSON.stringify(list));
else process.stdout.write("[]");
`,
  );
  chmodSync(bin, 0o755);
  const clock = join(dir, "clock");
  writeFileSync(clock, "0");
  const a = await setupP10(tr, { ...TICK, AFTERMATH_TEST_GH_BIN: bin, AFTERMATH_TEST_SCHEDULER_CLOCK_FILE: clock });
  const { page } = a;
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const dialog = await newAutomation(page, "Look into failed checks");
  await dialog.getByTestId("event-pull-request").click();
  await expect(dialog.getByTestId("event-repo")).toHaveText("acme/atlas-web", { timeout: UI_MS });
  await screenshot(page, "automations", "pull-request");
  await dialog.getByTestId("scheduled-title").fill("Answer new issues");
  await dialog.getByTestId("event-issue").click();
  await dialog.getByTestId("event-label").click();
  await page.getByRole("option", { name: "bug" }).click();
  await screenshot(page, "automations", "issue");
  await dialog.getByTestId("scheduled-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(row(page, "Answer new issues")).toContainText("New issue in atlas-web with the label bug");

  await page.waitForTimeout(2000);
  await expect(page.getByTestId("sidebar-needs-you")).toHaveAttribute("data-count", "0");
  issues([issue(318, "Can't sign in on Safari"), issue(317, "An old one")]);
  await expect(page.getByTestId("sidebar-needs-you")).toHaveAttribute("data-count", "1", { timeout: UI_MS });
  await page.getByTestId("sidebar-needs-you").click();
  await expect(page.getByTestId("needs-you-arrival")).toContainText("lena-k opened an issue");
  await page.getByTestId("needs-you-arrival-start").click();
  await page.keyboard.press("Escape");
  await page.getByTestId("sidebar-recent").getByText("Can't sign in on Safari").first().click({ timeout: UI_MS });
  await expect(page.getByTestId("thread-source")).toContainText("lena-k opened issue #318", { timeout: UI_MS });
  await screenshot(page, "automations", "thread-issue");
  await expect(page.getByText("It now comes off once").first()).toBeVisible({ timeout: UI_MS });

  // The Mac slept for 20 minutes: what came meanwhile waits, the owner's own too.
  issues([{ ...issue(319, "Mine"), login: "ada" }, issue(318, "Can't sign in on Safari"), issue(317, "An old one")]);
  writeFileSync(clock, String(20 * 60_000));
  await page.getByRole("button", { name: /^Automations/ }).first().click();
  const late = page.getByTestId("automations-late");
  await expect(late).toContainText("1 came in while your Mac slept", { timeout: UI_MS });
  await expect(late).toContainText("1 new issue");
  await screenshot(page, "automations", "mac-slept");
  await late.getByTestId("automations-late-dismiss").click();
  await expect(late).toHaveCount(0, { timeout: UI_MS });
  issues(null);
  await expect(row(page, "Answer new issues")).toContainText("Aftermath can’t see acme/atlas-web any more", { timeout: UI_MS });
});
