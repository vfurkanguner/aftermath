// A bot and its owner's keys, on the real built app: the service is a loopback stand-in, the agent is scripted.
//
// How this can fail (written before the test):
// - a key it needs is asked for with no way to give it, or it does not go on once it has it;
// - the key itself shows anywhere: in the conversation, the panel, Settings or the database;
// - a change is made with it before the owner's yes, or the card hides what is really sent;
// - switched off or removed, the bot still has it; "Not now" leaves the card.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { standInGh } from "./helpers/bot-gh";
import { disposeTracker, newTracker, p11, setupP10, setWindowSize, UI_MS, WIDE_WINDOW } from "./helpers/phase11";
import { openSettings } from "./helpers/phase9";
import { target } from "./helpers/target";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/bots-keys");
const SECRET = "sk_live_51Nx0Qe2eOnly4kQ2";
const dirs: string[] = [];
let service: Server | null = null;
test.skip(target() === "packaged", "the packaged app ignores test switches: the key would go to the real service");
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
  service?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
test.afterAll(() => writeReport());

/** Every file under `dir` that has `text` in it. */
const filesWith = (dir: string, text: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return filesWith(path, text);
    return e.isFile() && readFileSync(path).includes(text) ? [path] : [];
  });

test("a-bot-uses-a-key-it-never-sees", async () => {
  test.setTimeout(150_000);
  const asked: string[] = [];
  service = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      asked.push([req.method, req.url, req.headers.authorization, body].join(" ").trim());
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ order: 1182, sent: req.headers.authorization }));
    });
  });
  await new Promise<void>((done) => service!.listen(0, "127.0.0.1", done));
  const gh = standInGh(dirs);
  gh.set({ auth: true, issues: [] });
  const { page, app, h } = await setupP10(tr, {
    AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES,
    AFTERMATH_TEST_GH_BIN: gh.bin,
    AFTERMATH_TEST_KEY_ORIGIN: `http://127.0.0.1:${(service.address() as AddressInfo).port}`,
  });
  await setWindowSize(app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const composer = page.locator('[data-testid="composer-input"]:visible');
  const say = async (words: string) => {
    await composer.fill(words);
    await composer.press("Enter");
  };
  const line = page.getByTestId("bot-row-line");

  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("new-bot-open").click();
  await expect(page.getByTestId("bot-beginning")).toBeVisible({ timeout: UI_MS });
  await say("Otto");
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });
  await expect(page.getByTestId("bot-beginning")).toContainText("What should I do for you?", { timeout: UI_MS });
  await say("Every weekday at 9:00, look at payments that came in twice.");
  await page.getByTestId("bot-start").click({ timeout: UI_MS });
  await expect(page.getByTestId("bot-header-edit")).toBeVisible({ timeout: UI_MS });

  // It needs one.
  await say("Check if order 1182 was paid twice");
  const needs = page.getByTestId("bot-needs-key");
  await expect(needs).toContainText("I need a Stripe key", { timeout: UI_MS });
  await expect(needs).toContainText("To see if the payment went through. Only for api.stripe.com.");
  await expect(line).toHaveText("Needs a Stripe key", { timeout: UI_MS });
  await screenshot(page, "bots", "needs-key");
  await page.getByTestId("bot-needs-key-secret").fill(SECRET);
  await page.getByTestId("bot-needs-key-save").click();
  await expect(needs).toHaveCount(0, { timeout: UI_MS });
  await expect(page.locator('[data-testid="bot-cause"][data-kind="key"]:visible')).toContainText("The Stripe key is here", { timeout: UI_MS });

  // It reads by itself, and asks before it changes something.
  const ask = page.getByTestId("bot-key-ask");
  await expect(ask).toContainText("Refund $24.00 for order 1182?", { timeout: UI_MS });
  await expect(page.getByTestId("bot-key-request")).toHaveText("POST /v1/refunds");
  await page.getByText("What is sent").click();
  await expect(page.getByTestId("bot-key-body")).toHaveText("charge=ch_2&amount=2400");
  expect(asked).toEqual([`GET /v1/charges?limit=2 Bearer ${SECRET}`]);
  await screenshot(page, "bots", "key-ask");
  await page.getByTestId("bot-key-yes").click();
  await expect(line).toHaveText("Refunded order 1182", { timeout: UI_MS });
  expect(asked.at(-1)).toBe(`POST /v1/refunds Bearer ${SECRET} charge=ch_2&amount=2400`);
  await expect(page.getByTestId("bot-keys-used").last()).toHaveText("Used Stripe");
  await screenshot(page, "bots", "used-key");

  // Not now.
  await say("Look at the last error");
  await expect(needs).toContainText("I need a Sentry key", { timeout: UI_MS });
  await page.getByTestId("bot-needs-key-later").click();
  await expect(needs).toHaveCount(0, { timeout: UI_MS });

  // What it can use.
  await page.locator('[data-testid="bot-header-edit"]:visible').click();
  const panel = page.locator('[data-testid="bot-edit"]:visible');
  await expect(panel.getByTestId("bot-edit-can")).toContainText("GitHub and 1 key");
  await panel.getByTestId("bot-edit-can").click();
  await panel.getByTestId("bot-use-add-key").click();
  await page.getByTestId("add-key-name").fill("Sentry");
  await expect(page.getByTestId("add-key-host")).toHaveValue("sentry.io");
  await page.getByTestId("add-key-secret").fill("sntrys_e2e_only");
  await screenshot(page, "bots", "add-key");
  await page.getByTestId("add-key-save").click();
  await expect(panel.getByTestId("bot-use-key")).toHaveCount(2, { timeout: UI_MS });
  await panel.getByRole("switch", { name: "Sentry" }).click();
  await expect(panel.getByRole("switch", { name: "Sentry" })).not.toBeChecked({ timeout: UI_MS });
  await expect(panel.getByRole("switch", { name: "Stripe" })).toBeChecked();
  await screenshot(page, "bots", "can-use");
  await panel.getByTestId("bot-edit-back").click();
  await panel.getByTestId("bot-edit-asks").click();
  await expect(panel.getByTestId("bot-asks-keys")).toHaveText("Asks");

  // Settings has them all.
  await openSettings(page, "keys");
  await expect(page.getByTestId("key-row")).toHaveCount(2, { timeout: UI_MS });
  await expect(page.getByTestId("key-row").filter({ hasText: "Sentry" })).toContainText("Never");
  await screenshot(page, "bots", "settings-keys");
  await page.getByTestId("key-row").filter({ hasText: "Stripe" }).getByTestId("key-more").click();
  await page.getByTestId("key-remove").click();
  await page.getByTestId("key-remove-ask-confirm").click();
  await expect(page.getByTestId("key-row")).toHaveCount(1, { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();

  expect(await page.content()).not.toContain(SECRET);
  // The place the keys are kept is among what is looked through.
  expect(filesWith(h.root, "api.stripe.com")).not.toEqual([]);
  expect(filesWith(h.root, SECRET)).toEqual([]);
});
