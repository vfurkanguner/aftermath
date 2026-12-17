// AFT-571: a background job an agent started (a background Bash command) is shown in the chat
// while it runs, and when the session that owns it ends (here: the owner stops the turn) the chat
// says plainly that it was cut, and why. On the real built app, the scripted agent standing in for
// Claude (its `backgroundBash` step: the call, its launch result and the adapter's job signal; a
// stopped turn ends its session, as the Claude adapter's does).
//
// How this can fail (written before the code):
// - the job is not recorded, so no "running in background" row shows above the composer;
// - the session ends and nothing is said: no notice in the chat, the job still shown as running;
// - the line names no command or no reason, or the job is stored as failed instead of cut.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rpcValue, sendRpc, storedEvents } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("chat-background-jobs");
const tr = newP13Tracker();
const TURN_MS = 30_000;
const AGENT_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");
const launchEnv = () => e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: AGENT_FIXTURES_DIR });
/** e2e/fixtures/agent/background-build.json: a background `pnpm run build:all`, then the turn hangs. */
const PROMPT = "background-build please";
const COMMAND = "pnpm run build:all";
const CUT_LINE = `Background job '${COMMAND}' was cut when the turn was stopped.`;

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const notices = (e: P13Env, threadId: string): string[] =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "notice")
    .map((ev) => (ev.body as { text: string }).text);

test("chat-background-job-cut-notice", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const thread = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "background build",
  });
  const panel = await openThreadById(e.page, thread.id);
  await sendRpc(e.page, thread.id, PROMPT);

  // While it runs, the chat shows it above the composer.
  const row = panel.getByTestId("background-job");
  await expect(row).toHaveCount(1, { timeout: TURN_MS });
  await expect(row).toContainText("Running in background");
  await expect(row).toContainText(COMMAND);
  await screenshot(e.page, "chat-background-job-cut-notice", "running");

  // The owner stops the turn: its session ends, and the build with it.
  await panel.getByTestId("composer-stop").click();
  await expect.poll(() => notices(e, thread.id), { timeout: TURN_MS }).toContain(CUT_LINE);
  await expect(panel.locator('[role="log"]').getByText(CUT_LINE)).toBeVisible({ timeout: UI_MS });
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "chat-background-job-cut-notice", "cut");
});
