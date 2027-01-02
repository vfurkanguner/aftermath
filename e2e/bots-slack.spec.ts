// A bot that someone writes to in Slack, on the real built app: the account's server is the real auth
// Worker's routes with a stand-in Slack (`helpers/fake-teams.ts`), and the agent is scripted.
//
// How this can fail (written before the test):
// - its answer reaches Slack before the owner's yes, or the card does not show the whole answer;
// - what it says to its owner goes to Slack too;
// - after a no something is sent anyway;
// - with "Write to people" on "Just does it" the owner is still asked.
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { standInGh } from "./helpers/bot-gh";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { SLACK_SIGNING } from "./helpers/fake-teams";
import { streamValues } from "./helpers/board";
import { rpcValue } from "./helpers/phase9";
import { disposeTracker, newTracker, p11, setupP10, setWindowSize, UI_MS, WIDE_WINDOW } from "./helpers/phase11";
import type { Instance } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/bots-slack");
const ANSWER = "The coupon comes off once again since this morning.\nReload the cart and the total is right.";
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
});
test.afterAll(() => writeReport());

test("a-bot-answers-in-slack-after-the-yes", async () => {
  test.setTimeout(150_000);
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const gh = standInGh(dirs);
  gh.set({ auth: true, issues: [] });
  const a = await setupP10(tr, { ...accountEnv(issuer), AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_SCHEDULER_TICK_MS: "500", AFTERMATH_TEST_GH_BIN: gh.bin });
  const { page } = a;
  await signInAccount({ issuer, browser }, a as unknown as Instance, "owner");
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const teams = issuer.teams!;
  const { url } = (await (await teams.api(FAKE_ACCOUNTS.owner.sub, "/hooks/slack/connect", "POST", {})).json()) as { url: string };
  const state = new URL(url).searchParams.get("state")!;
  await teams.open(`/slack/callback?${new URLSearchParams({ code: "c", state })}`);
  await teams.open("/slack/callback", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: "c", state }).toString() });

  // A bot that waits for #bugs.
  const composer = page.locator('[data-testid="composer-input"]:visible');
  const say = async (words: string) => {
    await composer.fill(words);
    await composer.press("Enter");
  };
  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("new-bot-open").click();
  await expect(page.getByTestId("bot-beginning")).toBeVisible({ timeout: UI_MS });
  await say("Otto");
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });
  await say("Answer what people ask about the shop.");
  await page.getByTestId("bot-start").click({ timeout: 20_000 });
  const line = page.getByTestId("bot-row-line");
  await expect(line).toBeVisible();
  const bot = async () => ((await streamValues(page, "WatchBots", {}, { until: (v) => v.length > 0, ms: 10_000 })) as { id: string; on: boolean; asks: object }[][]).at(-1)![0]!;
  await expect.poll(async () => (await bot()).on, { timeout: UI_MS }).toBe(true);
  const { id: botId, asks } = await bot();
  await rpcValue(page, "AddBotStart", { botId, timezone: "UTC", start: { event: { kind: "slack", channelId: "C1", channelName: "bugs", every: false, who: "everyone", askFirst: false } } });

  await page.waitForTimeout(1500);
  const write = async (text: string) => {
    const ts = `${(Date.now() / 1000).toFixed(6)}`;
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", authorizations: [{ user_id: "UBOT" }], event: { type: "app_mention", channel: "C1", user: "UMERT", ts, text } });
    const at = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", SLACK_SIGNING).update(`v0:${at}:${body}`).digest("hex")}`;
    expect((await teams.open("/slack/events", { method: "POST", headers: { "x-slack-request-timestamp": at, "x-slack-signature": signature }, body })).status).toBe(200);
    return ts;
  };

  // The owner reads it first.
  const card = page.locator('[data-testid="approval-card"]:visible').filter({ hasText: "Send this answer in Slack?" });
  const ts = await write("<@UBOT> The total is wrong with a coupon.");
  await expect(card.getByTestId("approval-line")).toHaveText(ANSWER, { timeout: 20_000 });
  await screenshot(page, "bots", "slack-asks");
  expect(teams.slackPosts).toEqual([]);
  await card.getByTestId("approval-approve").click();
  await expect.poll(() => teams.slackPosts, { timeout: UI_MS }).toMatchObject([{ channel: "C1", thread_ts: ts, text: ANSWER }]);
  await expect(page.getByText("That is all there was to it.")).toHaveCount(1, { timeout: UI_MS });
  await screenshot(page, "bots", "slack-answered");

  // A no: nothing goes.
  await write("<@UBOT> And with two coupons?");
  await card.getByTestId("approval-deny").click({ timeout: 20_000 });
  await expect(page.getByText("That is all there was to it.")).toHaveCount(2, { timeout: UI_MS });
  await page.waitForTimeout(1500);
  expect(teams.slackPosts).toHaveLength(1);

  // It may write to people: nobody is asked.
  await rpcValue(page, "UpdateBot", { botId, asks: { ...asks, people: false } });
  await write("<@UBOT> Thanks! And gift cards?");
  await expect.poll(() => teams.slackPosts.length, { timeout: 20_000 }).toBe(2);
  await expect(page.getByText("That is all there was to it.")).toHaveCount(3, { timeout: UI_MS });
  await page.waitForTimeout(1500);
  expect(teams.slackPosts).toHaveLength(2);
  await expect(card).toHaveCount(0);
});
