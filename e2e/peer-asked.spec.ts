import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { workspace } from "./helpers/board";
import { rpcValue } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, setWindowSize, UI_MS, WINDOW_WIDE } from "./helpers/phase13";

/*
 * One chat asks about another (`peer_ask`): the asked chat gets a quiet note of it, and nothing else
 * about it changes. The answering agent is the fixture `This.json` (the consult prompt's first word).
 */

const FIXTURES = join(import.meta.dirname, "fixtures/agent/peer-asked");
const SHOTS = join(import.meta.dirname, "artifacts", "peer-asked");
const TURN_MS = 30_000;

const tracker = newP13Tracker();
test.afterEach(() => disposeP13(tracker));

const threadOf = async (page: Page, id: string) => (await workspace(page)).projects.flatMap((p) => p.threads).find((t) => t.id === id)!;
const send = (page: Page, threadId: string, text: string) => rpcValue(page, "SendMessage", { threadId, text });
const idle = (page: Page, id: string) => expect.poll(async () => (await threadOf(page, id)).status, { timeout: TURN_MS }).toBe("idle");

test("peer-asked-leaves-a-note-in-the-asked-chat", async () => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  const e = await setupP13(tracker, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }));
  const { page, projectId } = e;
  await setWindowSize(e, WINDOW_WIDE);
  const create = async (title: string, agent: string) =>
    ((await rpcValue(page, "CreateThread", { projectId, agent, model: "default", permissionMode: "auto", title })) as { id: string }).id;
  const target = await create("Fix the login flow", "codex");
  const asker = await create("Release notes", "claude");
  await send(page, target, "chat about the login form");
  await idle(page, target);
  const before = await threadOf(page, target);

  await send(page, asker, `ask ${target}`);
  await idle(page, asker);
  const after = await threadOf(page, target);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(after.status).toBe("idle");

  const open = (id: string) => page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`).first().click();
  await open(target);
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${target}"]`);
  const notes = panel.getByTestId("peer-asked");
  await expect(notes).toHaveCount(1, { timeout: UI_MS });
  await expect(notes).toContainText("Asked by");
  await expect(notes.getByTestId("peer-asked-from")).toHaveText("Release notes");
  await expect(panel.getByTestId("consult-exchange")).toHaveCount(0);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: join(SHOTS, "closed.png") });

  // The whole line opens it.
  await notes.getByTestId("peer-asked-toggle").click();
  await expect(notes.getByTestId("consult-exchange")).toContainText("Is the login work finished");
  await expect(notes.getByTestId("consult-exchange").locator("li")).toHaveCount(2);
  await page.mouse.move(5, 5);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "open.png") });
  await notes.getByTestId("peer-asked-toggle").click();
  await expect(panel.getByTestId("consult-exchange")).toHaveCount(0);

  // Asked while a turn runs: the reply stays one piece and the turn goes on.
  await send(page, target, "slow please");
  await expect(panel.getByTestId("message-assistant").last()).toContainText("Adding the rate", { timeout: TURN_MS });
  await send(page, asker, `ask ${target}`);
  await expect(notes).toHaveCount(2, { timeout: TURN_MS });
  expect((await threadOf(page, target)).status).toBe("running");
  await page.screenshot({ path: join(SHOTS, "running.png") });
  await idle(page, target);
  await expect(panel.getByTestId("message-assistant").last()).toContainText("counted in the session store, with a clear message once the limit is reached and a test that covers both sides of it, so nothing slips through when the clock turns over.");

  // Many: the last three stay in view.
  for (let i = 0; i < 3; i++) {
    await idle(page, asker);
    await send(page, asker, `ask ${target}`);
    await expect.poll(async () => (await threadOf(page, asker)).status).not.toBe("idle").catch(() => undefined);
    await idle(page, asker);
  }
  const last = panel.getByTestId("peer-asked-notes").last();
  await expect(last.getByTestId("peer-asked-earlier")).toHaveText("1 earlier question", { timeout: UI_MS });
  await expect(last.getByTestId("peer-asked")).toHaveCount(3);
  await page.screenshot({ path: join(SHOTS, "many.png") });

  // Its chat's name opens that chat.
  await last.getByTestId("peer-asked-from").last().click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${asker}"]`)).toBeVisible({ timeout: UI_MS });

  // The asking chat is gone: its name stays, and opens nothing.
  await rpcValue(page, "DeleteThread", { threadId: asker });
  await open(target);
  await expect(last.locator('span[data-testid="peer-asked-from"]').last()).toHaveText("Release notes", { timeout: UI_MS });
  await expect(last.locator('button[data-testid="peer-asked-from"]')).toHaveCount(0);
});
