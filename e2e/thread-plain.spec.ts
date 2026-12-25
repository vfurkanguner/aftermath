// What a finished turn offers, on the real built app with the scripted agent: its changes (Review
// changes, Undo), the checks line, Try again, Fork from here, and editing a sent message.
//
// How this can fail (written before the code):
// - Undo leaves a file as the agent left it, takes the owner's own work with it, or runs although a
//   file changed since;
// - an edited message leaves the turns it replaces on screen (or brings them back after a relaunch),
//   or the agent is still handed them;
// - "Undo the changes made since" sends the message with the files still changed;
// - a fork changes the original, or loses its turns;
// - find counts words nobody can see, or stops at the wrong place;
// - a quoted reply reaches the agent without the words it answers, or keeps its quote afterwards;
// - the thread's fullness is shown when nothing said it, or "Sum up now" loses the messages.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, relaunchP13, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { rpcCard } from "./helpers/board";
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

test("thread-plain-model-picker", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const threadId = await newThread(e, "Release checklist");
  await turn(e, threadId, "What is left before we can release?");
  const panel = await openThreadById(e.page, threadId);
  await panel.getByTestId("agent-picker").click();
  const menu = e.page.getByTestId("agent-model-menu");
  await expect(menu.getByTestId("model-option").first()).toHaveAttribute("aria-selected", "true", { timeout: UI_MS });
  await screenshot(e.page, "thread-plain-model-picker", "open");
  await menu.locator('[data-testid="agent-option"][data-agent="codex"]').hover();
  await expect(menu.locator('[data-testid="model-menu"][data-agent="codex"]')).toBeVisible();
  await e.page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await panel.getByTestId("chat-details-toggle").click();
  await expect(panel.getByTestId("chat-details")).toBeVisible();
  await screenshot(e.page, "thread-plain-model-picker", "details");
});

const LONG = "It is now rounded once, on the whole cart.";
/** A thread whose last turn left its context 72% full (the Claude adapter's own mapping). */
const longThread = async () => {
  const e = await setupP13(tr, launchEnv());
  const threadId = await newThread(e, "Checkout refactor");
  await turn(e, threadId, "long-talk why are totals off by a cent when tax is rounded?");
  const panel = await openThreadById(e.page, threadId);
  await expect(panel.getByTestId("message-assistant")).toContainText(LONG, { timeout: UI_MS });
  return { e, threadId, panel };
};

test("thread-plain-find", async () => {
  test.setTimeout(TURN_MS * 3);
  const { e, panel } = await longThread();
  await panel.getByTestId("composer-input").click();
  await e.page.keyboard.press("Meta+f");
  const find = panel.getByTestId("thread-find");
  await expect(find.getByTestId("thread-find-input")).toBeFocused();
  await e.page.keyboard.type("rounded");
  await expect(find.getByTestId("thread-find-count")).toHaveText("1 of 3");
  await e.page.keyboard.press("Enter");
  await expect(find.getByTestId("thread-find-count")).toHaveText("2 of 3");
  const marks = () =>
    e.page.evaluate(() => ["thread-find", "thread-find-current"].map((n) => [...(CSS.highlights.get(n) ?? [])].map((r) => String(r))));
  await expect.poll(marks).toEqual([["rounded", "rounded"], ["rounded"]]);
  await screenshot(e.page, "thread-plain-find", "find");
  await e.page.keyboard.press("Shift+Enter");
  await e.page.keyboard.press("Shift+Enter");
  await expect(find.getByTestId("thread-find-count")).toHaveText("3 of 3");
  await e.page.keyboard.type(" zzz");
  await expect(find.getByTestId("thread-find-count")).toHaveText("No matches");
  await e.page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);
  await expect.poll(marks).toEqual([[], []]);
  await expect(panel.getByTestId("composer-input")).toBeFocused();
});

test("thread-plain-quote", async () => {
  test.setTimeout(TURN_MS * 3);
  const { e, threadId, panel } = await longThread();
  const words = "three small roundings could add up to a cent";
  await panel.getByTestId("message-assistant").evaluate((root, wanted) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const at = node.data.indexOf(wanted);
      if (at === -1) continue;
      window.getSelection()!.setBaseAndExtent(node, at, node, at + wanted.length);
      return;
    }
    throw new Error("the words are not there");
  }, words);
  const menu = panel.getByTestId("quote-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "thread-plain-quote", "menu");
  await menu.getByTestId("quote-reply").click();
  await expect(menu).toHaveCount(0);
  await expect(panel.getByTestId("composer-quote")).toHaveText(words);
  await expect(panel.getByTestId("composer-input")).toBeFocused();
  await e.page.keyboard.type("Is this only for carts with three items?");
  await screenshot(e.page, "thread-plain-quote", "composer");
  await e.page.keyboard.press("Enter");
  await expect(panel.getByTestId("composer-quote")).toHaveCount(0);
  await expect(panel.getByTestId("message-quote")).toHaveText(words, { timeout: UI_MS });
  await expect(bubbles(panel).last()).toHaveText("Is this only for carts with three items?");
  const sent = storedEvents(e.dataDir, threadId).map((x) => x.body).findLast((b) => b.type === "user-message");
  expect(sent).toMatchObject({ text: `> ${words}\n\nIs this only for carts with three items?` });
  await screenshot(e.page, "thread-plain-quote", "sent");
});

test("thread-plain-room", async () => {
  test.setTimeout(TURN_MS * 4);
  const { e, threadId, panel } = await longThread();
  const ring = panel.getByTestId("thread-room");
  await expect(ring).toHaveAccessibleName("Room in this thread: 72% full", { timeout: UI_MS });
  await ring.click();
  const room = e.page.getByTestId("thread-room-panel");
  await expect(room).toContainText("72% full");
  await screenshot(e.page, "thread-plain-room", "room");
  await room.getByTestId("thread-room-sum-up").click();
  await expect(panel.getByTestId("thread-summed-up")).toBeVisible({ timeout: UI_MS });
  await expect(ring).toHaveCount(0);
  // Every message is still there, and the next turn's agent is handed them.
  await expect(panel.getByTestId("message-assistant")).toContainText(LONG);
  await turn(e, threadId, "and now?");
  // The echo agent repeats what it was handed: the turns so far, then the new message.
  const handed = panel.getByTestId("message-assistant").last();
  await expect(handed).toContainText(LONG, { timeout: UI_MS });
  await expect(handed).toContainText("and now?");
  await screenshot(e.page, "thread-plain-room", "summed-up");
});

test("thread-plain-sources", async () => {
  const e = await setupP13(tr, launchEnv());
  const id = await newThread(e, "Sources");
  await turn(e, id, "web-sources");
  await openThreadById(e.page, id);
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${id}"]`);
  await expect(panel.getByTestId("turn-source")).toHaveCount(2, { timeout: UI_MS });
  // Each link to a source carries its card's number; one that was only a number is just that number.
  await expect(panel.getByTestId("source-number")).toHaveText(["1", "2"]);
  await expect(panel.getByTestId("source-number").first()).toHaveAttribute("href", "https://shopguide.example/tax");
  await expect(panel.getByText("ask for tax on every line")).toBeVisible();
  await screenshot(e.page, "thread-plain-sources", "numbers");
});

test("thread-plain-mention-files-threads-and-cards", async () => {
  const e = await setupP13(tr, launchEnv());
  writeFileSync(join(e.repo, "server.ts"), "export const port = 1;\n");
  execFileSync("git", ["add", "server.ts"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "server"], { cwd: e.repo });
  await newThread(e, "Change the server port");
  await rpcCard(e.page, e.projectId, "Serve images from the server edge", { column: "backlog" });
  const id = await newThread(e, "Mention");
  await openThreadById(e.page, id);
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${id}"]`);
  const input = panel.getByTestId("composer-input");
  const options = panel.getByTestId("mention-option");
  await input.click();
  await e.page.keyboard.type("echo check @serve");
  await expect(panel.locator('[data-testid="mention-option"][data-kind="file"]').filter({ hasText: "server.ts" })).toBeVisible({ timeout: UI_MS });
  await expect(panel.locator('[data-testid="mention-option"][data-kind="thread"]')).toContainText("Change the server port");
  await expect(panel.locator('[data-testid="mention-option"][data-kind="card"]')).toContainText("Serve images from the server edge");
  await screenshot(e.page, "thread-plain-mention-files-threads-and-cards", "menu");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await e.page.keyboard.press("Enter");
  await expect(input).toHaveValue("echo check `server.ts` ");
  await e.page.keyboard.type("and @port");
  await panel.locator('[data-testid="mention-option"][data-kind="thread"]').click();
  await expect(input).toHaveValue("echo check `server.ts` and the thread “Change the server port” ");
});
