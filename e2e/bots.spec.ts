// Bots, on the real built app: GitHub is a stand-in `gh`, the agent is scripted.
//
// How this can fail (written before the test):
// - a new bot does not ask for its name first, or the name or the look does not go on to the next step;
// - it takes up a job, a start or GitHub that the owner never spoke of, or starts before the yes;
// - its question gets no answer, because the talk does not go on;
// - without GitHub the set-up stops with no way on, or a try changes something there;
// - an issue that comes in starts nothing, shows as the owner's message, or its list is raw text;
// - what the bot wants to remember is kept without a yes;
// - a hand-over shows in one conversation only;
// - a bot's conversation also stands among the threads, or its automation in Automations;
// - what is changed in the panel is lost, an off bot still works, a deleted one stays.
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { OLD, standInGh, type State } from "./helpers/bot-gh";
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

const start = async (state: State) => {
  const gh = standInGh(dirs);
  gh.set(state);
  const a = await setupP10(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_SCHEDULER_TICK_MS: "500", AFTERMATH_TEST_GH_BIN: gh.bin });
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  return { page: a.page, gh };
};
const say = async (page: Page, words: string) => {
  await page.locator('[data-testid="composer-input"]:visible').fill(words);
  await page.locator('[data-testid="composer-input"]:visible').press("Enter");
};
const line = (page: Page, name: string) => page.getByTestId("bot-row").filter({ hasText: name }).getByTestId("bot-row-line");

test("a-bot-is-made-in-its-conversation-and-works", async () => {
  test.setTimeout(150_000);
  const { page, gh } = await start({ auth: false, issues: OLD });
  await page.getByTestId("sidebar-list-bots").click();
  await expect(page.getByTestId("sidebar-bots")).toContainText("No bots yet");
  await page.getByTestId("new-bot-open").click();
  await expect(page.getByTestId("bot-beginning")).toContainText("Hi! I am your new bot. What will you call me?", { timeout: UI_MS });
  await expect(page.getByTestId("bot-header")).toContainText("New bot");
  await expect(line(page, "New bot")).toHaveText("Needs a name");
  // Once more: still that one.
  await page.getByTestId("new-bot-open").click();
  await expect(page.getByTestId("bot-row")).toHaveCount(1);
  await screenshot(page, "bots", "new");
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

  // It waits for its job, and has none until they agree on one.
  await expect(page.getByTestId("bot-beginning")).toContainText("What should I do for you?", { timeout: UI_MS });
  await expect(page.getByTestId("bot-example")).toHaveCount(4);
  await expect(line(page, "Otto")).toHaveText("Needs a job");
  await screenshot(page, "bots", "job");
  await say(page, "Look after our users");
  await expect(page.locator('[data-testid="chat-panel"]:visible')).toContainText("What should make me look", { timeout: UI_MS });
  await expect(line(page, "Otto")).toHaveText("Needs a job", { timeout: UI_MS });
  await expect(page.getByTestId("bot-plan")).toHaveCount(0);
  await expect(page.getByTestId("bot-connect")).toHaveCount(0);
  await expect(page.getByTestId("bot-example")).toHaveCount(0);
  await screenshot(page, "bots", "asks-back");
  await say(page, "Sort new issues, please");
  await expect(page.getByTestId("bot-plan")).toContainText("A new issue comes in", { timeout: UI_MS });
  await expect(page.getByTestId("bot-plan")).toContainText("Before it changes code");
  await expect(page.getByTestId("bot-plan")).toContainText("Label them, close repeats, and tell what matters.");

  await expect(page.getByTestId("bot-connect")).toBeVisible({ timeout: UI_MS });
  await expect(line(page, "Otto")).toHaveText("Needs GitHub");
  await screenshot(page, "bots", "connect");
  gh.set({ auth: true, issues: OLD });
  // Signed in meanwhile: it goes on by itself, up to the owner's yes.
  await expect(page.getByTestId("bot-start")).toBeVisible({ timeout: 30_000 });
  await expect(line(page, "Otto")).toHaveText("Waiting for your yes");
  await screenshot(page, "bots", "right");
  await page.getByTestId("bot-try").click();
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
  await expect(page.locator('[data-testid="bot-beginning"][data-step="name"]:visible')).toBeVisible({ timeout: UI_MS });
  await say(page, "Sherlock");
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });
  await page.getByTestId("bot-example").filter({ hasText: "Release notes" }).click({ timeout: UI_MS });
  await expect(page.locator('[data-testid="bot-plan"]:visible')).toContainText("Fridays at 16:00", { timeout: UI_MS });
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

// How this can fail: an edited, stopped or repeated message leaves the talk, and the bot works before the yes;
// a stopped answer leaves no way on; a job that is settled is lost with the message that settled it.
test("a-bot-only-talks-until-the-yes", async () => {
  test.setTimeout(150_000);
  const { page, gh } = await start({ auth: true, issues: OLD });
  const chat = page.locator('[data-testid="chat-panel"]:visible');
  await page.getByTestId("sidebar-list-bots").click();
  await page.getByTestId("new-bot-open").click();
  await say(page, "Otto");
  await page.getByTestId("bot-look-keep").click({ timeout: UI_MS });

  // Stopped while it answers: the same words once more, or others.
  await say(page, "Wait a moment");
  await page.locator('[data-testid="composer-stop"]:visible').click({ timeout: UI_MS });
  await expect(page.getByTestId("bot-problem")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("turn-retry")).toHaveCount(0);
  await screenshot(page, "bots", "stopped");
  await say(page, "Look after our users");
  await expect(chat).toContainText("What should make me look", { timeout: UI_MS });
  await expect(page.getByTestId("bot-problem")).toHaveCount(0);

  const edit = async (words: string) => {
    const last = page.locator('[data-testid="message-user"]:visible').last();
    await last.hover();
    await last.getByTestId("message-user-edit").click();
    await page.getByTestId("message-editor-text").fill(words);
    await page.getByTestId("message-editor-send").click();
  };
  // An edited message is still talk: its agent has nothing to close an issue with.
  await edit("Close the old ones");
  await expect(chat).toContainText("That is settled.", { timeout: UI_MS });
  await expect(page.getByTestId("bot-start")).toHaveCount(0);
  await expect(line(page, "Otto")).toHaveText("Needs a job", { timeout: UI_MS });
  expect(gh.changes()).toBe("");

  // The job settled, and its message taken back: the job stands, and is still shown over the yes.
  await say(page, "Sort new issues, please");
  await expect(page.getByTestId("bot-start")).toBeVisible({ timeout: UI_MS });
  await edit("Close the old ones");
  await expect(chat).toContainText("That is settled.", { timeout: UI_MS });
  await expect(page.getByTestId("bot-start")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("bot-plan")).toHaveCount(1);
  await expect(page.getByTestId("bot-plan")).toContainText("A new issue comes in");
  await screenshot(page, "bots", "edited");
  expect(gh.changes()).toBe("");
  await page.getByTestId("bot-start").click();
  await page.getByTestId("bot-backlog-leave").click({ timeout: UI_MS });

  // From the list: an unfinished one can only go, a working one opens its panel too.
  await page.getByTestId("new-bot-open").click();
  const fresh = page.getByTestId("bot-row").filter({ hasText: "New bot" });
  await fresh.click({ button: "right", timeout: UI_MS });
  await expect(page.getByTestId("bot-menu-edit")).toHaveCount(0);
  await screenshot(page, "bots", "menu");
  await page.getByTestId("bot-menu-delete").click();
  await expect(page.getByText("Delete this new bot?")).toBeVisible();
  await page.getByTestId("bot-delete-confirm").click();
  await expect(fresh).toHaveCount(0, { timeout: UI_MS });
  await expect(page.locator('[data-testid="bot-beginning"][data-step="name"]:visible')).toHaveCount(0);
  await page.getByTestId("bot-row").filter({ hasText: "Otto" }).click({ button: "right" });
  await page.getByTestId("bot-menu-edit").click();
  await expect(page.getByTestId("bot-edit")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("bot-edit-close").click();
  await expect(page.getByTestId("bot-edit")).toHaveCount(0);

  // On: now the same words close it.
  await say(page, "Close the old ones");
  await expect.poll(() => gh.changes(), { timeout: 15_000 }).toContain("issue close 483");
});
