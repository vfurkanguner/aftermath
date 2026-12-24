// What a finished turn offers, on the real built app with the scripted agent: its changes (Review
// changes, Undo), the checks line, Try again, Fork from here, and editing a sent message.
//
// How this can fail (written before the code):
// - Undo leaves a file as the agent left it, takes the owner's own work with it, or runs although a
//   file changed since;
// - an edited message leaves the turns it replaces on screen (or brings them back after a relaunch),
//   or the agent is still handed them;
// - "Undo the changes made since" sends the message with the files still changed;
// - a fork changes the original, or loses its turns.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, relaunchP13, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { createReporter } from "./helpers/report";
import { openSteps } from "./helpers/steps";

const { screenshot, record, writeReport } = createReporter("thread-plain");
const tr = newP13Tracker();
const TURN_MS = 30_000;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");
const launchEnv = () => e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES });

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** A committed README for the turns to change. */
const withReadme = (e: P13Env): void => {
  writeFileSync(join(e.repo, "README.md"), "# atlas\n");
  execFileSync("git", ["add", "README.md"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "readme"], { cwd: e.repo });
};

const newThread = async (e: P13Env, title: string): Promise<string> =>
  (await rpcValue<{ id: string }>(e.page, "CreateThread", { projectId: e.projectId, agent: "claude", model: "default", permissionMode: "auto", title })).id;

/** One finished turn. */
const turn = async (e: P13Env, threadId: string, text: string): Promise<string> => {
  const turnId = await sendRpc(e.page, threadId, text);
  expect((await waitTurnEnd(e.dataDir, threadId, turnId, TURN_MS)).type).toBe("turn-completed");
  return turnId;
};
const file = (e: P13Env, path: string): string => readFileSync(join(e.repo, path), "utf8");
const bubbles = (panel: Locator) => panel.getByTestId("message-user-text");

test("thread-plain-changes-and-undo", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setupP13(tr, launchEnv());
  withReadme(e);
  const readme = file(e, "README.md");
  writeFileSync(join(e.repo, "mine.txt"), "mine\n");
  const threadId = await newThread(e, "Cart totals");
  const turnId = await turn(e, threadId, "fix-totals are off by a cent");
  const panel = await openThreadById(e.page, threadId);
  const actions = panel.getByTestId("turn-actions");
  await expect(actions.getByTestId("turn-review")).toHaveAttribute("title", /^2 files changed/, { timeout: UI_MS });
  await expect(actions.getByTestId("turn-checks")).toHaveText("All 48 checks pass");
  await screenshot(e.page, "thread-plain-changes-and-undo", "done");
  await openSteps(panel);
  await expect(panel.getByTestId("turn-steps")).toContainText("Ran the cart checks");
  await screenshot(e.page, "thread-plain-changes-and-undo", "steps");

  // A file changed since: nothing goes back, and it says which.
  writeFileSync(join(e.repo, "README.md"), "# the owner's\n");
  await actions.getByTestId("turn-undo").click();
  await expect(e.page.getByText("Nothing was undone: README.md changed since.").first()).toBeVisible({ timeout: UI_MS });
  expect(existsSync(join(e.repo, "src/totals.ts"))).toBe(true);
  writeFileSync(join(e.repo, "README.md"), "# totals are right\n");

  await actions.getByTestId("turn-undo").click();
  await expect(actions.getByTestId("turn-undone")).toHaveText("Undone. 2 files are back as before.", { timeout: UI_MS });
  await screenshot(e.page, "thread-plain-changes-and-undo", "undone");
  expect(file(e, "README.md")).toBe(readme);
  expect(existsSync(join(e.repo, "src/totals.ts"))).toBe(false);
  expect(file(e, "mine.txt")).toBe("mine\n");
  expect(storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "turn-undone")).toHaveLength(1);
  expect(turnId).not.toBe("");
});

test("thread-plain-review-opens-changes", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const threadId = await newThread(e, "Cart totals");
  await turn(e, threadId, "fix-totals are off by a cent");
  const panel = await openThreadById(e.page, threadId);
  await panel.getByTestId("turn-review").click();
  await expect(e.page.getByText("Changes vs HEAD").first()).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "thread-plain-review-opens-changes", "review");
});

test("thread-plain-edit-message", async () => {
  test.setTimeout(TURN_MS * 6);
  let e = await setupP13(tr, launchEnv());
  withReadme(e);
  const readme = file(e, "README.md");
  const threadId = await newThread(e, "Cart totals");
  await turn(e, threadId, "kept question");
  await turn(e, threadId, "fix-totals are off by a cent");
  await turn(e, threadId, "more-totals please");
  let panel = await openThreadById(e.page, threadId);
  await expect(bubbles(panel)).toHaveCount(3, { timeout: UI_MS });
  const edited = panel.getByTestId("message-user").nth(1);
  await edited.hover();
  await panel.getByTestId("message-user-edit").nth(1).click();
  const editor = panel.getByTestId("message-editor");
  await expect(editor.getByTestId("message-editor-text")).toBeFocused();
  await expect(editor.getByTestId("message-editor-undo")).toBeChecked();
  await screenshot(e.page, "thread-plain-edit-message", "editing");
  // Esc leaves the message as it was.
  await e.page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(bubbles(panel)).toHaveCount(3);

  await edited.hover();
  await panel.getByTestId("message-user-edit").nth(1).click();
  await editor.getByTestId("message-editor-text").fill("find out why, change nothing");
  await editor.getByTestId("message-editor-send").click();
  await expect(bubbles(panel)).toHaveText(["kept question", "find out why, change nothing"], { timeout: TURN_MS });
  expect(file(e, "README.md")).toBe(readme);
  expect(existsSync(join(e.repo, "src/totals.ts"))).toBe(false);
  await expect(panel.getByTestId("agent-switched")).toHaveCount(0);
  await screenshot(e.page, "thread-plain-edit-message", "sent");

  // After a relaunch the thread replays the same way.
  await expect.poll(() => storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "turn-completed").length, { timeout: TURN_MS }).toBe(4);
  e = await relaunchP13(tr, e);
  panel = await openThreadById(e.page, threadId);
  await expect(bubbles(panel)).toHaveText(["kept question", "find out why, change nothing"], { timeout: UI_MS });
});

test("thread-plain-try-again-and-fork", async () => {
  test.setTimeout(TURN_MS * 5);
  const e = await setupP13(tr, launchEnv());
  const threadId = await newThread(e, "Cart totals");
  await turn(e, threadId, "first question");
  await turn(e, threadId, "second question");
  const panel = await openThreadById(e.page, threadId);
  await expect(bubbles(panel)).toHaveCount(2, { timeout: UI_MS });
  // Only the last answer can be tried again.
  await expect(panel.getByTestId("message-again")).toHaveCount(1);
  await panel.getByTestId("message-again").click();
  await expect.poll(() => storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "turn-completed").length, { timeout: TURN_MS }).toBe(3);
  await expect(bubbles(panel)).toHaveText(["first question", "second question"]);

  await panel.getByTestId("message-fork").first().click();
  await expect(e.page.getByText("Cart totals (copy)").first()).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "thread-plain-try-again-and-fork", "fork");
  await expect(e.page.getByTestId("message-user-text").filter({ visible: true })).toHaveText(["first question"]);
});
