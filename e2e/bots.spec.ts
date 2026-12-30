// Bots, on the real built app: GitHub is a stand-in `gh`, the agent is scripted.
//
// How this can fail (written before the test):
// - the job, the name or the look is asked for but its answer does not go on to the next step;
// - without GitHub the set-up stops with no way on, or a try changes something there;
// - an issue that comes in starts nothing, shows as the owner's message, or its list is raw text;
// - what the bot wants to remember is kept without a yes;
// - a hand-over shows in one conversation only;
// - a bot's conversation also stands among the threads, or its automation in Automations;
// - what is changed in the panel is lost, an off bot still works, a deleted one stays.
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { disposeTracker, newTracker, p11, setupP10, setWindowSize, UI_MS, WIDE_WINDOW } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/bots");
const dirs: string[] = [];
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
test.afterAll(() => writeReport());

interface State {
  readonly auth: boolean;
  readonly issues: ReadonlyArray<readonly [number, string]>;
}
/** `gh` as the app calls it: signed out until `auth`, and every change written down. */
const standInGh = () => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  dirs.push(dir);
  const [bin, data, log] = [join(dir, "gh"), join(dir, "state.json"), join(dir, "changes.log")];
  const set = (s: State) => writeFileSync(data, JSON.stringify(s));
  appendFileSync(log, "");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const args = argv.join(" ");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, "utf8"));
if (!s.auth) { process.stderr.write("To get started with GitHub CLI, please run:  gh auth login"); process.exit(4); }
const url = (n) => "https://github.com/acme/atlas-web/issues/" + n;
if (args.startsWith("repo view")) process.stdout.write("acme/atlas-web\\n");
else if (args.includes("/labels")) process.stdout.write("bug\\nidea\\n");
else if (args.startsWith("api user")) process.stdout.write("ada\\n");
else if (args.includes("/issues?")) process.stdout.write(JSON.stringify(s.issues.map(([number, title]) => ({ number, title, url: url(number), body: "It happens every time.", login: "lena-k", role: "NONE", at: new Date().toISOString() }))));
else if (args.startsWith("issue list")) process.stdout.write(JSON.stringify(s.issues.map(([number, title]) => ({ number, title, body: "It happens every time." }))));
else if (args.startsWith("issue view")) { const i = s.issues.find(([n]) => n === Number(argv[2])); process.stdout.write(JSON.stringify({ number: i[0], title: i[1], body: "", state: "OPEN", author: { login: "lena-k" }, labels: [], comments: [] })); }
else if (/^issue (edit|close|comment)/.test(args)) fs.appendFileSync(${JSON.stringify(log)}, args + "\\n");
else process.stdout.write("[]");
`,
  );
  chmodSync(bin, 0o755);
  return { bin, set, changes: () => readFileSync(log, "utf8").trim() };
};
const OLD: State["issues"] = [
  [484, "Cart crashes when empty"],
  [483, "Dark mode on the receipt"],
  [482, "Crash on an empty cart"],
];
const start = async (state: State) => {
  const gh = standInGh();
  gh.set(state);
  const a = await setupP10(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_SCHEDULER_TICK_MS: "500", AFTERMATH_TEST_GH_BIN: gh.bin });
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  return { page: a.page, gh };
};
const line = (page: Page, name: string) => page.getByTestId("bot-row").filter({ hasText: name }).getByTestId("bot-row-line");

test("a-bot-is-made-in-its-conversation-and-works", async () => {
  test.setTimeout(150_000);
  const { page, gh } = await start({ auth: false, issues: OLD });
  await page.getByTestId("sidebar-list-bots").click();
  await expect(page.getByTestId("sidebar-bots")).toContainText("No bots yet");
  await page.getByTestId("new-bot-open").click();
  await expect(page.getByTestId("new-bot")).toContainText("Give a bot one job");
  await expect(page.getByTestId("new-bot-send")).toBeDisabled();
  await screenshot(page, "bots", "new");
  await page.getByTestId("new-bot-job").fill("Sort new issues. Label them, close the ones we already have, and tell me what matters.");
  await page.getByTestId("new-bot-job").press("Enter");

  await expect(page.getByTestId("bot-plan")).toContainText("A new issue comes in", { timeout: UI_MS });
  await expect(page.getByTestId("bot-plan")).toContainText("Before it changes code");
  await expect(page.getByTestId("bot-header")).toContainText("New bot");
  await expect(line(page, "New bot")).toHaveText("Needs a name");
  await screenshot(page, "bots", "meet");
  await page.getByTestId("bot-name-custom").click();
  await page.getByTestId("bot-name-own").fill("Otto");
  await screenshot(page, "bots", "custom");
  await page.getByTestId("bot-name-save").click();
  await expect(page.getByTestId("bot-look")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("bot-shape-moon").click();
  await page.getByTestId("bot-hue-296").click();
  await expect(page.getByTestId("bot-header").getByTestId("bot-avatar")).toHaveAttribute("data-shape", "moon", { timeout: UI_MS });
  await screenshot(page, "bots", "look");
  await page.getByTestId("bot-look-keep").click();

  await expect(page.getByTestId("bot-connect")).toBeVisible({ timeout: UI_MS });
  await expect(line(page, "Otto")).toHaveText("Needs GitHub");
  await screenshot(page, "bots", "connect");
  gh.set({ auth: true, issues: OLD });
  // Signed in meanwhile: it goes on by itself.
  await expect(page.getByTestId("bot-item")).toHaveCount(3, { timeout: 30_000 });
  await expect(page.getByTestId("bot-start")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("bot-header-edit")).toHaveCount(0);
  await screenshot(page, "bots", "try");
  expect(gh.changes()).toBe("");
  await page.getByTestId("bot-start").click();
  await expect(page.getByTestId("bot-setup").last()).toContainText("There are 3 open issues already", { timeout: UI_MS });
  await screenshot(page, "bots", "hello");
  await page.getByTestId("bot-backlog-leave").click();
  await expect(page.getByTestId("bot-backlog-leave")).toHaveCount(0, { timeout: UI_MS });

  // A second one, which starts at a time.
  await page.getByTestId("new-bot-open").click();
  await page.getByTestId("new-bot-job").fill("Every Friday at 16:00, write what changed.");
  await page.getByTestId("new-bot-send").click();
  await expect(page.getByTestId("bot-plan").last()).toContainText("Fridays at 16:00", { timeout: UI_MS });
  await page.locator('[data-testid="composer-input"]:visible').fill("Sherlock");
  await page.locator('[data-testid="composer-input"]:visible').press("Enter");
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });
  await page.getByTestId("bot-start").click({ timeout: UI_MS });
  await expect(line(page, "Sherlock")).not.toHaveText("Waiting for your yes", { timeout: UI_MS });

  // An issue comes in.
  await page.waitForTimeout(1_500);
  gh.set({ auth: true, issues: [[491, "Paid twice for one order"], ...OLD] });
  await page.getByTestId("bot-row").filter({ hasText: "Otto" }).click();
  const cause = page.locator('[data-testid="bot-cause"][data-kind="issue"]:visible');
  await expect(cause).toContainText("#491 Paid twice for one order", { timeout: 30_000 });
  await expect(page.getByTestId("bot-remember")).toContainText("Payment bugs come first.", { timeout: UI_MS });
  await expect(page.getByText("A second click pays again.").first()).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-testid="bot-handed"]:visible')).toContainText("Handed to Sherlock: Paid twice, for the notes", { timeout: UI_MS });
  await expect(page.locator('[data-testid="bot-fix"]:visible')).toHaveText("Fix the bug");
  await expect(line(page, "Otto")).toHaveText("Wants to remember something");
  await screenshot(page, "bots", "issue");
  expect(gh.changes()).toBe("issue edit 491 --add-label bug");
  await page.getByTestId("bot-remember-yes").click();
  await expect(page.getByTestId("bot-remember")).toHaveCount(0, { timeout: UI_MS });
  await expect(line(page, "Otto")).toHaveText("Sorted #491 as a bug");

  await page.locator('[data-testid="bot-handed"]:visible').click();
  await expect(page.locator('[data-testid="bot-cause"][data-kind="bot"]:visible')).toContainText("From Otto", { timeout: UI_MS });
  await screenshot(page, "bots", "handed");

  // Not among the threads, nor in Automations.
  await page.getByTestId("sidebar-list-threads").click();
  await expect(page.getByTestId("sidebar-recent")).not.toContainText(/Otto|Sherlock|Sort new issues/);
  await page.getByRole("button", { name: /^Automations/ }).first().click();
  await expect(page.getByTestId("scheduled-panel")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("scheduled-row")).toHaveCount(0);
  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("bot-row").filter({ hasText: "Otto" }).click();

  // Its panel.
  await page.locator('[data-testid="bot-header-edit"]:visible').click();
  const panel = page.locator('[data-testid="bot-edit"]:visible');
  await expect(panel).toContainText("1 thing");
  await screenshot(page, "bots", "edit");
  await panel.getByTestId("bot-edit-name").fill("Milo");
  await panel.getByTestId("bot-edit-name").press("Enter");
  await expect(line(page, "Milo")).toBeVisible({ timeout: UI_MS });
  await panel.getByTestId("bot-edit-personality").click();
  await expect(panel.getByRole("textbox", { name: "Personality" })).toHaveValue(/Cares about crashes first/);
  await screenshot(page, "bots", "personality");
  await panel.getByTestId("bot-edit-back").click();
  await panel.getByTestId("bot-edit-starts").click();
  await panel.getByTestId("bot-start-add-time").click();
  await panel.getByTestId("bot-start-time").fill("every monday at 9:00");
  await panel.getByTestId("bot-start-save").click();
  await expect(panel.getByTestId("bot-start-row")).toHaveCount(2, { timeout: UI_MS });
  await screenshot(page, "bots", "starts");
  await panel.getByTestId("bot-edit-back").click();
  await panel.getByTestId("bot-edit-asks").click();
  await panel.getByTestId("bot-asks-issues").click();
  await page.getByRole("option", { name: "Asks", exact: true }).click();
  await expect(panel.getByTestId("bot-asks-issues")).toHaveText("Asks", { timeout: UI_MS });
  await screenshot(page, "bots", "asks");
  await panel.getByTestId("bot-edit-back").click();
  await panel.getByTestId("bot-edit-remembers").click();
  await panel.getByTestId("bot-memory-add").fill("Write short answers.");
  await panel.getByTestId("bot-memory-add").press("Enter");
  await expect(panel.getByTestId("bot-memory")).toHaveCount(2, { timeout: UI_MS });
  await screenshot(page, "bots", "remembers");
  await panel.getByTestId("bot-edit-back").click();
  await panel.getByTestId("bot-edit-used").click();
  await expect(panel.getByTestId("bot-usage-runs")).toHaveText(/^[1-9]/, { timeout: UI_MS });
  await screenshot(page, "bots", "usage");
  await panel.getByTestId("bot-edit-back").click();
  await panel.getByTestId("bot-edit-look").click();
  await screenshot(page, "bots", "edit-look");
  await panel.getByTestId("bot-edit-back").click();

  // It asks now before it labels.
  gh.set({ auth: true, issues: [[492, "The total is wrong"], [491, "Paid twice for one order"], ...OLD] });
  await expect(line(page, "Milo")).toHaveText("Needs your answer", { timeout: 30_000 });
  await expect(page.locator('[data-testid="chat-panel"]:visible')).toContainText("Label #491?");
  await screenshot(page, "bots", "asks-you");
  await page.keyboard.press("Escape");
  await page.locator('[data-testid="approval-deny"]:visible').click();
  await expect(line(page, "Milo")).not.toHaveText("Needs your answer", { timeout: UI_MS });
  expect(gh.changes().split("\n")).toHaveLength(1);

  // Off, then gone.
  if ((await panel.count()) === 0) await page.locator('[data-testid="bot-header-edit"]:visible').click();
  await panel.getByTestId("bot-edit-on").click();
  await expect(line(page, "Milo")).toHaveText("Off", { timeout: UI_MS });
  gh.set({ auth: true, issues: [[493, "While it is off"], ...OLD] });
  await page.waitForTimeout(2_500);
  await expect(page.locator('[data-testid="bot-cause"]:visible').filter({ hasText: "#493" })).toHaveCount(0);
  await screenshot(page, "bots", "off");
  await panel.getByTestId("bot-edit-delete").click();
  await page.getByTestId("bot-delete-confirm").click();
  await expect(page.getByTestId("bot-row")).toHaveCount(1, { timeout: UI_MS });
});
